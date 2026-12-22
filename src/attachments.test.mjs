import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {existsSync} from 'node:fs'
import {readFile,unlink} from 'node:fs/promises'
import {prepare,limit} from './attachments.mjs'

const url='https://example.org/test'
const ffmpeg='/opt/homebrew/bin/ffmpeg'
const video={msgtype:'video',video:{url,aeskey:'example'}}
test('私聊视频、混合消息、引用视频和文件录屏按时间抽帧，不输出下载凭据',{skip:!existsSync(ffmpeg)},async t=>{
  const buffer=execFileSync(ffmpeg,['-v','error','-f','lavfi','-i','testsrc2=size=160x120:rate=5','-t','13','-c:v','mpeg4','-movflags','frag_keyframe+empty_moov','-f','mp4','pipe:1'])
  const ws={async downloadFile(address,key){
    assert.equal(address,url)
    assert.equal(key,'example')
    return {buffer}
  }}
  const text={msgtype:'text',text:{content:'哪里出错了'}}
  for(const body of [video,{...text,quote:video},{mixed:{msg_item:[text,video]}},{msgtype:'file',file:{url,aes_key:'example'}}]){
    const logs=[],files=[]
    const prompt=await prepare(body,ws,x=>logs.push(x),(kind,path)=>files.push([kind,path]))
    const paths=prompt.split('\n').filter(x=>x.includes('秒附近 ')).map(x=>x.split('秒附近 ')[1])
    t.after(()=>Promise.all([...paths,...files.map(x=>x[1])].map(f=>unlink(f))))
    assert.equal(files[0][0],'视频')
    assert.deepEqual(await readFile(files[0][1]),buffer)
    assert.equal(paths.length,6)
    assert.equal(new Set(paths).size,6)
    for(const path of paths)assert.equal((await readFile(path)).readUInt16BE(),0xffd8)
    assert.match(prompt,/13.0 秒/)
    if(body.quote||body.mixed)assert.match(prompt,/哪里出错了/)
    assert.doesNotMatch(prompt+logs.join(''),/example/)
  }
})
test('视频缺地址、下载失败、超限和损坏分开提示',async t=>{
  for(const [body,downloadFile,expected] of [
    [{msgtype:'video'},assert.fail,/以文件形式/],
    [video,async()=>{throw Error('bad')},/以文件形式/],
    [video,async()=>({buffer:{length:limit+1}}),/32 MiB/],
    [video,async()=>({buffer:Buffer.from('bad')}),/自动抽帧失败/]
  ]){
    const prompt=await prepare(body,{downloadFile},()=>{},(_,file)=>t.after(()=>unlink(file)))
    assert.match(prompt,expected)
    assert.doesNotMatch(prompt,/该消息内容未提供/)
  }
})
