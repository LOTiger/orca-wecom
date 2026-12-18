import {test} from 'node:test'
import assert from 'node:assert/strict'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {mkdtemp,realpath,writeFile,link,symlink,rm} from 'node:fs/promises'
import {deliverables,allocate,readExport,mediaSender,parseOutgoing} from './outgoing.mjs'
import {multipart} from './multipart.mjs'
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6eQAAAAASUVORK5CYII=','base64')
async function fixture(t){
  const root=await realpath(await mkdtemp(join(tmpdir(),'wecom-export-')))
  t.after(()=>rm(root,{recursive:true}))
  const {id,dir}=await allocate(root)
  await writeFile(join(dir,'示例.png'),png)
  await writeFile(join(dir,'报告.pdf'),'%PDF-1.7\n')
  return {root,id,dir}
}
test('只读本次导出目录，拒绝链接、路径穿越、伪造格式和超限',async t=>{
  const {root,id,dir}=await fixture(t)
  const other=await allocate(root)
  await writeFile(join(other.dir,'另一个.png'),png)
  await symlink(join(other.dir,'另一个.png'),join(dir,'soft.png'))
  await link(join(other.dir,'另一个.png'),join(dir,'hard.png'))
  await writeFile(join(dir,'bad.jpg'),'text')
  await writeFile(join(dir,'large.txt'),Buffer.alloc(50*1024*1024+1))
  for(const name of ['../x','/etc/hosts','foo.env','soft.png','hard.png','bad.jpg','另一个.png','large.txt'])
    await assert.rejects(readExport(id,name,root))
  await writeFile(join(dir,'large.png'),Buffer.concat([png,Buffer.alloc(2*1024*1024)]))
  assert.equal((await readExport(id,'large.png',root)).type,'file')
})
test('只解析本轮成品，忽略代码和其他路径',async t=>{
  const {root,id,dir}=await fixture(t)
  const x=parseOutgoing('好了\n[[企微附件:示例.png]]\n![截图]('+dir+'/示例.png)\n[[企微附件:../x.txt]]\n~~~\n[[企微附件:例子.pdf]]\n~~~',id,root)
  assert.deepEqual(x.files,['示例.png'])
  assert.ok(!x.text.includes(dir))
  assert.deepEqual(parseOutgoing('![图](/tmp/other.png)',id,root).files,[])
})
test('图片上传失败降级为文件，断线后只续发未确认的附件',async t=>{
  const {root,id}=await fixture(t)
  const posted=[],storage=new Map(),orca={storage,log(){}}
  let online=true
  const ws={uploadMedia:async(_,m)=>{
    if(m.type==='image')throw Error('unsupported')
    return {media_id:m.filename}
  },sendMediaMessage:async(target,type,name)=>{
    if(name==='报告.pdf'&&posted.length===2&&online){online=false;throw Error('disconnect')}
    posted.push([target,type,name])
  }}
  const create=()=>multipart(orca,'bot',assert.fail,mediaSender(ws,()=>online,assert.fail,()=>{},root),root)
  const text='结果\n[[企微附件:示例.png]]\n[[企微附件:报告.pdf]]'
  const send=()=>create()('person',text,'reply-1',async s=>posted.push(s),id)
  await assert.rejects(send())
  online=true
  ws.sendMediaMessage=async(...args)=>posted.push(args)
  const clear=await send()
  assert.deepEqual(posted,['结果',['person','file','示例.png'],['person','file','报告.pdf']])
  await clear()
  assert.equal(storage.size,0)
})

test('本轮目录自动收集多种成品，指定文件优先，不跨目录或跟随链接',async t=>{
  const {root,id,dir}=await fixture(t)
  const more=['界面（最终）.svg','压缩包.zip','音乐.mp3','🎬 演示.mp4','数据.json','幻灯片.ppt']
  for(const name of more)await writeFile(join(dir,name),Buffer.from([1,2,3]))
  await writeFile(join(dir,'.private.txt'),'secret')
  await writeFile(join(dir,'~$缓存.xlsx'),'tmp')
  await writeFile(join(dir,'private.key'),'secret')
  const other=await allocate(root)
  await writeFile(join(other.dir,'上轮.pdf'),'%PDF-1.7')
  await symlink(join(other.dir,'上轮.pdf'),join(dir,'外部.pdf'))
  const files=await deliverables('已做好',id,root)
  assert.deepEqual(files,[...more,'示例.png','报告.pdf'].sort())
  assert.deepEqual(await deliverables('[[企微附件:示例.png]]',id,root),[])
  assert.deepEqual(await deliverables('[[企微附件:../越界.pdf]]',id,root),[])
  assert.deepEqual(parseOutgoing(files.map(f=>'[[企微附件:'+f+']]').join('\n'),id,root).files,files)
  const sent=[]
  const ws={uploadMedia:async(_,m)=>({media_id:m.filename}),sendMediaMessage:async(_,type,name)=>sent.push(name)}
  const send=multipart({storage:new Map()},'bot',assert.fail,mediaSender(ws,()=>true,assert.fail,()=>{},root),root)
  await send('room','做好了','reply-auto',async()=>{},id,files)
  assert.deepEqual(sent,files)
  await writeFile(join(dir,'大文件.zip'),Buffer.alloc(21*1024*1024))
  assert.equal((await readExport(id,'大文件.zip',root)).type,'file')
})
