import {WebSocketServer} from 'ws'
import {fork} from 'node:child_process'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {mkdtemp,rm,realpath} from 'node:fs/promises'
import {generateKeyPairSync,randomUUID,sign} from 'node:crypto'
import {once} from 'node:events'
import {setTimeout as delay} from 'node:timers/promises'
import assert from 'node:assert/strict'
import {repo} from '../src/ses-cnb.mjs'
import {producer} from '../src/ses-producer.mjs'


const server=new WebSocketServer({host:'127.0.0.1',port:0})
await once(server,'listening')
const root=await realpath(await mkdtemp(join(tmpdir(),'ses-loop-')))
const nonce=randomUUID(),cnb=generateKeyPairSync('ed25519'),release=generateKeyPairSync('ed25519')
const scope={tenant:'test-tenant',botId:'test-bot',wecom:'test-wecom',pairing:'test-pair'}
const pem=k=>k.publicKey.export({format:'pem',type:'spki'})
let child,socket,drop=false,streams=0,auth=0,callbacks=0,acks=0,triggers=0
const packets=[]
const frames=[]
let streamFinished
server.on('connection',ws=>{
  socket=ws
  ws.on('message',bytes=>{
    const {cmd,headers,body}=JSON.parse(bytes)
    if(cmd==='aibot_subscribe'){
      assert.ok(body.bot_id===scope.wecom && body.secret===nonce)
      auth++
    }else if(cmd==='aibot_send_msg'){
      assert.equal(body.msgtype,'markdown')
      packets.push([body.chatid,body.markdown.content])
      if(drop)return
      if(scope.byStatus){
        assert.equal(body.chat_type,body.chatid==='test-room'?2:1)
        if(body.chat_type===1&&body.markdown.content.includes('已开始处理')){
          ws.send(JSON.stringify({headers,errcode:846607,errmsg:'simulated rejection'}))
          return
        }
      }
      acks++
    }else{
      assert.equal(cmd,'aibot_respond_msg')
      assert.doesNotMatch(body.stream.content,/test-asker|test-owner|已开始处理|正式上线/)
      frames.push(body.stream)
      streams++
      if(body.stream.finish)streamFinished?.()
    }
    ws.send(JSON.stringify({headers,errcode:0}))
  })
})
async function exchange(msg){
  const answer=once(child,'message',{signal:AbortSignal.timeout(10000)})
  child.send(msg)
  return (await answer)[0]
}
async function stop(){
  if(!child||child.exitCode!==null)return
  const done=once(child,'exit',{signal:AbortSignal.timeout(3000)})
  child.send({stop:true})
  assert.equal((await done)[0],0)
}
async function boot(evict=false,follow=false){
  await stop()
  child=fork(new URL('./host.mjs',import.meta.url),[],{cwd:root,env:{HOME:root,TMPDIR:root},execArgv:[]})
  assert.ok((await exchange({evict,follow,scope,port:server.address().port,nonce,cnb:pem(cnb),release:pem(release)})).ready)
}
async function inbound(owner=false){
  const response=once(child,'message',{signal:AbortSignal.timeout(5000)})
  const body={aibotid:scope.wecom,msgid:randomUUID(),msgtype:'text',...(owner?
    {chattype:'single',from:{userid:'test-owner'},text:{content:'【测试】提单并试发一次开发中通知'}}:
    {chattype:'group',chatid:'test-room',from:{userid:'test-asker'},text:{content:'反馈人 test-other'},
      quote:{text:{content:'test-owner'}}})}
  const finished=new Promise(resolve=>{streamFinished=resolve})
  socket.send(JSON.stringify({cmd:'aibot_msg_callback',headers:{req_id:randomUUID()},body}))
  callbacks++
  const turn=(await response)[0].turn
  const controller=new AbortController()
  try{
    await Promise.race([finished,delay(5000,null,{signal:controller.signal}).then(()=>assert.fail('Missing stream finish'))])
  }finally{controller.abort();streamFinished=undefined}
  return turn
}
let last,lock
async function trigger(event){
  triggers++
  last=event
  const result=await exchange({event})
  lock=result.lock
  return result.ok
}
const audit=(turn,issue)=>({...turn,issue,repo,at:Date.now(),operation:'issues.create-issue',
  receiptId:randomUUID(),result:'created'})
function production(issue,key=release){
  const payload=JSON.stringify({...scope,v:1,repo,issue,at:Date.now(),kind:'production.released',
    environment:'production',result:'success',releaseId:'test-release',linkedIssue:issue})
  return trigger({payload,signature:sign(null,Buffer.from(payload),key.privateKey).toString('base64')})
}
try{
  await boot()
  const port=producer(scope,cnb.privateKey,trigger)
  const turn=await inbound(),created=audit(turn,41)
  assert.equal(port.created(turn,{...created,result:'updated'}),false)
  assert.equal(port.created(turn,{...created,request:'wrong'}),false)
  assert.equal(await producer({...scope,tenant:'other'},cnb.privateKey,trigger).created(turn,created),false)
  assert.equal(await port.created(turn,created),true)
  assert.equal(await trigger(last),false)
  // Sanitized ticket-system label pairs observed in read-only integration. Synthetic clock and numbers.
  async function observe(issue,seconds,status){
    await delay(3)
    const done=status==='done'
    return port.observed(issue,{status:200,data:{number:String(issue),state:done?'closed':'open',
      state_reason:done?'completed':'open',updated_at:new Date(1700000000000+seconds*1000).toISOString(),
      labels:[{name:'status/'+status}]}})
  }
  assert.ok(await observe(41,1,'in-progress'))
  assert.equal(packets.length,0)
  const second=await inbound()
  assert.ok(await port.created(second,audit(second,42)))
  assert.ok(await observe(42,2,'backlog'))
  assert.equal(await observe(42,1,'in-progress'),false)
  assert.equal(await observe(42,2,'in-progress'),false)
  assert.equal(packets.length,0)
  assert.ok(await observe(42,3,'in-progress'))
  const progress=last
  assert.equal(await trigger(progress),false)
  assert.ok(await observe(42,4,'done'))
  assert.equal(await production(42,cnb),false)
  assert.deepEqual(packets,[['test-asker','示例工单 #42 已开始处理。']])
  await boot()
  assert.equal(await trigger(progress),false)
  assert.ok(await observe(42,5,'in-progress'))
  assert.equal(packets.length,1)
  assert.ok(await production(42))
  const deployed=last
  await boot()
  assert.equal(await trigger(deployed),false)
  assert.deepEqual(packets[1],['test-asker','示例工单 #42 已正式上线。'])
  scope.mode='owner-trial'
  await boot()
  const trial=producer(scope,cnb.privateKey,trigger)
  const group=await inbound()
  assert.equal(await trial.created(group,audit(group,43)),false)
  const owner=await inbound(true)
  drop=true
  assert.equal(await trial.created(owner,audit(owner,44)),false)
  assert.equal(lock,'unconfirmed')
  assert.equal(packets[2][0],'test-owner')
  assert.match(packets[2][1],/^【测试】.*#44.*模拟开发中/)
  drop=false
  await boot()
  const retry=await inbound(true)
  assert.equal(await trial.created(retry,audit(retry,45)),false)
  assert.equal(lock,'unconfirmed')
  assert.equal(packets.length,3)
  await stop()
  assert.deepEqual([auth,callbacks,triggers,streams,acks],[5,5,19,10,2])
  delete scope.mode
  scope.byStatus=true
  await boot()
  const ticket=await inbound()
  assert.ok(await port.created(ticket,audit(ticket,46)))
  await boot()
  assert.ok(await observe(46,6,'in-progress'))
  assert.equal(await trigger(last),false)
  assert.ok(await observe(46,7,'done'))
  assert.equal(packets.length,5)
  await delay(5)
  const local=producer(scope,cnb.privateKey,trigger,async issue=>({repo,issue,kind:'issue.snapshot',
    status:'closed',at:Date.now(),revision:1700000008000,summary:'「列表显示异常」已在测试分支完成修复，预计下个版本生效'}))
  assert.ok(await local.refresh(46))
  assert.deepEqual(packets.slice(3),[
    ['test-asker','示例工单 #46 已开始处理。'],
    ['test-room','示例工单 #46 已开始处理。'],
    ['test-room','反馈人待确认，你提交的示例工单 [#46](https://example.invalid/issues/example/project/-/issues/46) 已关单，「列表显示异常」已在测试分支完成修复，预计下个版本生效。']
  ])
  const before=packets.length
  await boot(true)
  await inbound()
  const [placeholder,final]=frames.slice(-2)
  assert.equal(placeholder.finish,false)
  assert.equal(final.id,placeholder.id)
  assert.equal(final.content,'模拟回复 #999')
  assert.equal(final.finish,true)
  assert.equal(packets.length,before)
  await boot(false,true)
  await inbound(true)
  for(let i=0;i<100&&packets.length===before;i++)await delay(100)
  assert.deepEqual(packets.slice(before),[['test-owner','模拟任务已完成']])
  await stop()
  console.log({auth,callbacks,triggers,streams,packets,acks,dropped:1,rejected:1})
}finally{
  if(child?.exitCode===null){child.kill('SIGKILL');await once(child,'exit')}
  for(const ws of server.clients)ws.terminate()
  server.close()
  await rm(root,{recursive:true,force:true})
}
