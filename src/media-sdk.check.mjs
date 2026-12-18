import {test} from 'node:test'
import assert from 'node:assert/strict'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {mkdtemp,realpath,writeFile,rm} from 'node:fs/promises'
import {allocate,mediaSender} from './outgoing.mjs'
import {WSClient} from './sdk.mjs'
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6eQAAAAASUVORK5CYII=','base64')
async function fixture(t){
  const root=await realpath(await mkdtemp(join(tmpdir(),'wecom-export-')))
  t.after(()=>rm(root,{recursive:true}))
  const {id,dir}=await allocate(root)
  await writeFile(join(dir,'示例.png'),png)
  await writeFile(join(dir,'报告.pdf'),'%PDF-1.7\n')
  return {root,id,dir}
}
test('企微图片和文件走 SDK 真实分片与发送封装，模拟传输层',async t=>{
  const {root,id}=await fixture(t)
  const frames=[]
  const ws=Object.create(WSClient.prototype)
  ws.logger={info(){},warn(){},debug(){},error(){}}
  ws.wsManager={sendReply:async(_,body,cmd)=>{
    frames.push({cmd,body})
    return {body:{upload_id:'upload',media_id:'fixture'}}
  }}
  const media=mediaSender(ws,()=>true,assert.fail,()=>{},root)
  await media('group',id,'示例.png')
  await media('group',id,'报告.pdf')
  const messages=frames.filter(f=>f.cmd==='aibot_send_msg').map(f=>f.body)
  assert.deepEqual(messages,[{chatid:'group',msgtype:'image',image:{media_id:'fixture'}},{chatid:'group',msgtype:'file',file:{media_id:'fixture'}}])
  assert.ok(frames.some(f=>Object.values(f.body).includes(png.toString('base64'))))
})
