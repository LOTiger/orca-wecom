import {test} from 'node:test'
import assert from 'node:assert/strict'
import {recovery} from './recovery.mjs'
import {multipart,splitMarkdown} from './multipart.mjs'
import {ask} from './worker.mjs'

function fixture(t){
  const storage=new Map()
  const orca={storage,log(){}}
  const x={storage,sent:[],calls:[],target:'person',session:'session',body:'final',status:'done'}
  x.call=async(_,action,...args)=>{
    x.calls.push(action)
    if(action==='send'){x.prompt=args[1];return {requestId:'request'}}
    if(action==='wait'){
      if(x.crash)throw Error('restart')
      return {status:x.status,requestId:'request',orcaSessionId:x.session,outcome:'success',turn:x.turn||'own'}
    }
    assert.equal(action,'read')
    return {orcaSessionId:'session',entries:[
      {role:'user',text:x.prompt},{role:'assistant',text:'progress'},
      {role:'assistant',text:x.body},...(x.later?[{role:'user',text:'later'},{role:'assistant',text:'unrelated'}]:[])
    ]}
  }
  x.make=(deliveryId='bot')=>{
    const send=multipart(orca,deliveryId,async(target,part)=>{
      if(x.failAt===x.sent.length)throw Error('offline')
      x.sent.push([target,part])
    })
    const r=recovery(orca,x.call,{deliveryId},async()=>x.target,send,()=>true)
    t.after(r.stop)
    return r
  }
  x.run=r=>r.run('session','person','msg',cb=>ask('session','question','sender',x.call,null,cb))
  x.interrupt=async()=>{
    const r=x.make()
    await r.start()
    x.crash=true
    await assert.rejects(x.run(r),{pendingReply:true})
    r.stop()
    x.crash=false
  }
  return x
}

test('任务处理中重启，原请求只执行一次，忽略进度和后来其他人的回答',async t=>{
  const x=fixture(t)
  await x.interrupt()
  assert.doesNotMatch(JSON.stringify([...x.storage.values()]),/question|person|sender/)
  x.later=true
  x.status='timed_out'
  const r=x.make()
  await r.start()
  assert.equal(x.sent.length,0)
  x.status='done'
  await Promise.all([r.poll(),r.poll()])
  await x.make().start()
  assert.deepEqual(x.sent,[['person','final']])
  assert.equal(x.calls.filter(c=>c==='send').length,1)
  assert.equal(x.storage.size,0)
})

test('接收者、会话、配对、请求内容、独立轮次和有效期必须匹配',async t=>{
  for(const reason of ['target','session','delivery','prompt','shared','expired']){
    const x=fixture(t)
    await x.interrupt()
    if(reason==='expired')for(const j of x.storage.values())j.until=0
    else if(reason==='shared')x.turn='shared'
    else if(reason!=='delivery')x[reason]='changed'
    await x.make(reason==='delivery'?'new':'bot').start()
    assert.deepEqual(x.sent,[],reason)
  }
})

test('单条已确认但待回复记录未清理，重启不重发',async t=>{
  const x=fixture(t)
  const r=x.make()
  await r.start()
  x.storage.delete=()=>{throw Error('interrupted cleanup')}
  await assert.rejects(x.run(r),{pendingReply:true})
  assert.equal(x.sent.length,1)
  r.stop()
  delete x.storage.delete
  await x.make().start()
  assert.deepEqual(x.sent,[['person','final']])
  assert.equal(x.storage.size,0)
})

test('长消息重启只续发剩余段落',async t=>{
  const x=fixture(t)
  const r=x.make()
  await r.start()
  x.body='长消息'.repeat(1800)
  x.failAt=1
  // Use the normal answer path with no later turn before the simulated disconnect.
  const run=()=>r.run('session','person','msg',async cb=>{
    x.prompt='unique'
    await cb('request',x.prompt)
    return x.body
  })
  await assert.rejects(run(),{pendingReply:true})
  r.stop()
  x.failAt=-1
  await x.make().start()
  assert.deepEqual(x.sent.map(v=>v[1]),splitMarkdown(x.body))
  assert.equal(x.storage.size,0)
})

import {EventEmitter} from 'node:events'
import {manage,deactivate} from './worker.mjs'
test('真实插件入口：断线补发一次，无标记也回传当轮成品，普通聊天不发附件',async t=>{
  const config={botId:'bot',bot:'test',id:'wecom',user:'owner',session:'home',deliveryId:'example'}
  const orca={secrets:new Map([['connection',JSON.stringify({version:2,accounts:[config]})],['relay-address','off']]),
    storage:new Map(),panels:{handle(){},post(){}},host:{call:async()=>{}},log(){}}
  let client,prompt,sends=0,broken=true
  const {writeFile,rm}=await import('node:fs/promises')
  const {join}=await import('node:path')
  const {homedir}=await import('node:os')
  const media=[],dirs=new Set()
  let deliverImage=false
  const received=[]
  class Client extends EventEmitter{
    apiClient={httpClient:{defaults:{}}}
    constructor(){super();client=this}
    connect(){this.isConnected=true;this.emit('authenticated')}
    disconnect(){this.isConnected=false;this.emit('disconnected')}
    async downloadFile(){return {buffer:Buffer.from('89504e470d0a1a0001','hex')}}
    async uploadMedia(bytes,{type}){assert.equal(type,'image');assert.equal(bytes.length,8);return {media_id:'test-image'}}
    async sendMediaMessage(...args){media.push(args)}
    async replyStream(frame,id,text,done){if(done)received.push(['stream',text])}
    async sendMessage(target,body){received.push([target,body.markdown.content])}
  }
  const deps={readQuestions:async()=>({items:[]}),clean:async()=>{},senderName:async()=> 'Owner',resolveBot:async()=>({id:'bot',name:'test'}),
    cli:async(type,action,...args)=>{
      if(type==='automations')return {automations:[]}
      if(action==='chats')return {chats:[{id:'home',home:true,homeOf:'owner'}]}
      if(action==='worker-list')return {workers:[]}
      if(action==='send'){
        sends++;prompt=args[1]
        const dir=prompt.match(/写入 (.+?) ，答复末尾/)?.[1]
        assert.ok(dir?.startsWith(join(homedir(),'Library/Caches/orca-wecom/exports/')))
        assert.ok(!dirs.has(dir))
        dirs.add(dir)
        t.after(()=>rm(dir,{recursive:true,force:true}))
        if(deliverImage)await writeFile(join(dir,'成品.png'),Buffer.from('89504e470d0a1a0a','hex'))
        return {requestId:'original'}
      }
      if(action==='wait'){
        if(broken){deactivate();throw Error('worker stopped')}
        return {requestId:'original',orcaSessionId:'home',status:'done',outcome:'success',turn:'own'}
      }
      if(action==='read')return {orcaSessionId:'home',entries:[{role:'user',text:prompt},{role:'assistant',text:'completed'}]}
      throw Error('unexpected call')
    }}
  t.after(deactivate)
  await manage(orca,Client,deps)
  const frame={body:{chattype:'single',msgid:'m',msgtype:'text',text:{content:'create once'},from:{userid:'owner'}}}
  await client.listeners('message')[0](frame)
  assert.equal(received.length,0)
  broken=false
  await manage(orca,Client,deps)
  for(let i=0;i<100&&!received.length;i++)await new Promise(resolve=>setTimeout(resolve,10))
  await client.listeners('message')[0](frame)
  assert.equal(sends,1)
  assert.deepEqual(received,[['owner','completed']])
  assert.ok(![...orca.storage.keys()].some(k=>k.startsWith('reply-')))
  await client.listeners('message')[0]({body:{...frame.body,msgid:'new'}})
  assert.deepEqual(received[1],['stream','completed'])
  assert.deepEqual(media,[])
  deliverImage=true
  for(const content of ['给我换个头像','来个表情包','设计个 Logo 看看','发张图','重做']){
    const quote=content==='重做'?{msgtype:'image',image:{url:'https://example.invalid/test.png'}}:undefined
    await client.listeners('message')[0]({body:{...frame.body,msgid:content,text:{content},quote}})
    assert.deepEqual(received.at(-1),['stream','completed'])
    if(quote){
      const path=prompt.match(/\S*\/orca-wecom\/\d{13}-[a-f0-9-]{36}\.png/)?.[0]
      assert.ok(path)
      await rm(path.slice(path.indexOf(homedir())),{force:true})
    }
  }
  assert.equal(dirs.size,7)
  assert.deepEqual(media,Array(5).fill(['owner','image','test-image']))
})

test('相同群消息可分别恢复，正文不注入内部编号或回复警告',async()=>{
  const history=[]
  const prompts=[]
  const call=async(_,action,...args)=>{
    if(action==='send'){
      history.push({role:'user',text:args[1]},{role:'assistant',text:'答复'+prompts.length})
      return {requestId:'internal-'+history.length}
    }
    if(action==='wait')return {status:'done',turn:'own',outcome:'success'}
    return {entries:history}
  }
  for(let i=0;i<2;i++){
    await ask('s','进展如何？','群聊，发送者 张三',call,null,async(id,prompt)=>{
      assert.match(id,/^internal-/)
      assert.match(prompt,/^【企业微信群聊，发送者 张三 · \d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d{3})?】\n进展如何？$/)
      prompts.push(prompt)
    })
  }
  const {answerFor}=await import('./recovery.mjs')
  const {digest}=await import('./followups.mjs')
  assert.deepEqual(prompts.map(p=>answerFor(history,digest(p))),['答复0','答复1'])
})

test('催办与定时恢复并发，只发原任务的答复一次',async t=>{
  const x=fixture(t),r=x.make()
  await r.start()
  x.crash=true
  const failed=await x.run(r).catch(e=>e)
  x.crash=false
  x.status='timed_out'
  assert.equal(await failed.recheck(),'recovering')
  x.status='done'
  await Promise.all([r.poll(),failed.recheck()])
  assert.equal(await failed.recheck(),'done')
  assert.deepEqual(x.sent,[['person','final']])
  assert.equal(x.calls.filter(c=>c==='send').length,1)
})

test('无标记批量交付中断后只续发未确认的原文件',async t=>{
  const {allocate}=await import('./outgoing.mjs')
  const {writeFile,rm}=await import('node:fs/promises')
  const {join}=await import('node:path')
  const {id,dir}=await allocate()
  t.after(()=>rm(dir,{recursive:true,force:true}))
  for(const name of ['a.txt','b.txt'])await writeFile(join(dir,name),name)
  const x=fixture(t),orca={storage:x.storage,log(){}},sent=[]
  let broken=true
  const make=()=>{
    const send=multipart(orca,'bot',async()=>{},async(_,exportId,name)=>{
      assert.equal(exportId,id)
      if(broken&&name==='b.txt')throw Error('disconnect')
      sent.push(name)
    })
    const r=recovery(orca,x.call,{deliveryId:'bot'},async()=>x.target,send,()=>true,null,assert.fail)
    t.after(r.stop)
    return r
  }
  const r=make()
  await r.start()
  await assert.rejects(r.run('session',x.target,'msg',cb=>ask('session','question','sender',x.call,null,cb),
    undefined,{exportId:id,autoFiles:true}),{pendingReply:true})
  r.stop()
  assert.deepEqual(sent,['a.txt'])
  await writeFile(join(dir,'0-late.txt'),'not for delivery')
  broken=false
  await make().start()
  assert.deepEqual(sent,['a.txt','b.txt'])
})

test('回执不明时重连不重发，也不重提单',async t=>{
  const x=fixture(t)
  const r=x.make()
  await r.start()
  let attempts=0
  await assert.rejects(r.run('session','person','msg',cb=>ask('session','question','sender',x.call,null,cb),
    async()=>{attempts++;throw Object.assign(Error('timeout'),{unconfirmed:true})}),{pendingReply:true})
  await r.poll()
  await x.make().start()
  assert.equal(attempts,1)
  assert.equal(x.calls.filter(c=>c==='send').length,1)
  assert.equal(x.sent.length,0)
  assert.equal([...x.storage.values()][0].unconfirmed,true)
})

import {route} from './conversations.mjs'
test('原群终态只允许身份和请求可验证的回收会话，重复回调不再提单',async t=>{
  const account={botId:'bot',bot:'test',id:'wx',user:'owner',session:'home',deliveryId:'d'}
  const room=route('wx',{chattype:'group',chatid:'original'})
  const key='chat-bot-'+room.key
  for(const mode of ['ended','changed','wrong-request','wrong-session','other-reason','nack','timeout']){
    const storage=new Map([[key,'session']])
    const orca={storage,secrets:new Map([['connection',JSON.stringify({version:2,accounts:[account]})],['relay-address','off']]),
      panels:{handle(){},post(){}},host:{call:async()=>{}},log(){}}
    let ws,prompt,sends=0
    const group={id:'session'},received=[]
    class Client extends EventEmitter{
      apiClient={httpClient:{defaults:{}}}
      connect(){ws=this;this.isConnected=true;this.emit('authenticated')}
      disconnect(){this.isConnected=false;this.emit('disconnected')}
      async replyStream(frame,id,text,end){
        if(end&&mode==='timeout')throw Error('timeout')
        if(end&&mode==='nack')throw {errcode:123}
        if(end)received.push(['stream',text])
        return {errcode:0}
      }
      async sendMessage(target,body){received.push([target,body.markdown.content]);return {errcode:0}}
    }
    t.after(deactivate)
    await manage(orca,Client,{clean:async()=>{},readQuestions:async()=>({items:[]}),senderName:async()=>'test',
      resolveBot:async()=>({id:'bot',name:'test'}),cli:async(type,action,...args)=>{
        if(type==='automations')return {automations:[]}
        if(action==='chats')return {chats:[{id:'home',home:true,homeOf:'owner'},group]}
        if(action==='worker-list')return {workers:[]}
        if(action==='send'){sends++;prompt=args[1];return {requestId:'req'}}
        if(action==='wait'){
          group.closed=true
          group.reason=mode==='other-reason'?'removed':'ended'
          if(mode==='changed')storage.set(key,'new-session')
          return {status:'done',outcome:'success',turn:'own',requestId:mode==='wrong-request'?'other':'req',orcaSessionId:'session'}
        }
        if(action==='read')return {orcaSessionId:mode==='wrong-session'?'other':'session',
          entries:[{role:'user',text:prompt},{role:'assistant',text:'issue created'}]}
        throw Error('unexpected')
      }})
    const frame={body:{chattype:'group',chatid:'original',msgid:'id',msgtype:'text',from:{userid:'member'},text:{content:'create'}}}
    const receive=ws.listeners('message')[0]
    await receive(frame)
    await receive(frame)
    assert.equal(sends,1,mode)
    assert.deepEqual(received,mode==='ended'?[['stream','issue created']]:mode==='nack'?[['original','issue created']]:[],mode)
    if(mode==='timeout')assert.ok([...storage.values()].some(v=>v?.unconfirmed))
    deactivate()
  }
})
