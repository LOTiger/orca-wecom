import assert from 'node:assert/strict'
import test from 'node:test'
import {EventEmitter} from 'node:events'
import {manage,deactivate} from './worker.mjs'
import {route} from './conversations.mjs'
import {groupWork} from './group-work.mjs'

test('真实插件入口：同群三人并发，能看到公开发言和处理中问题，追问回原会话',{timeout:6000},async t=>{
  const account={botId:'bot',bot:'test',id:'wx',user:'owner',session:'home',deliveryId:'d'}
  const storage=new Map()
  const orca={storage,secrets:new Map([['connection',JSON.stringify({version:2,accounts:[account]})],['relay-address','off']]),
    panels:{handle(){},post(){}},host:{call:async()=>{}},log(){}}
  const chats=[{id:'home',home:true,homeOf:'owner'}],tasks=[],sent=[],progress=[]
  let ws
  class Client extends EventEmitter{
    apiClient={httpClient:{defaults:{}}}
    connect(){ws=this;this.isConnected=true;this.emit('authenticated')}
    disconnect(){this.isConnected=false;this.emit('disconnected')}
    async replyStream(frame,id,text,end){(end?sent:progress).push([frame.body.msgid,text])}
  }
  const slow=Promise.withResolvers(),started=Promise.withResolvers()
  t.after(()=>{slow.resolve();deactivate()})
  await manage(orca,Client,{clean:async()=>{},readQuestions:async()=>({items:[]}),senderName:async id=>'成员'+id,
    resolveBot:async()=>({id:'bot',name:'test',workspace:'w'}),cli:async(type,action,...args)=>{
      if(type==='automations')return {automations:[]}
      if(action==='chats')return {chats}
      if(action==='launch'){
        const id='session'+chats.length
        chats.push({id})
        return {outcome:{kind:'structured',sessionId:id},worktreeId:'w'}
      }
      if(action==='rename')return {}
      if(action==='worker-list')return {workers:[]}
      if(action==='send'){
        const [id,text]=args
        tasks.push({id,text,reply:text.endsWith('安卓正常')?'确认安卓正常 #42':'已回复'+tasks.length})
        if(text.endsWith('登录失败'))started.resolve()
        return {requestId:String(tasks.length)}
      }
      if(action==='wait'){
        if(args[0]==='1')await slow.promise
        return {status:'done',turn:'own',outcome:'success'}
      }
      if(action==='read')return {entries:tasks.filter(x=>x.id===args[0]).flatMap(x=>[{role:'user',text:x.text},{role:'assistant',text:x.reply}])}
      throw Error('unexpected command')
    }})
  const receive=(userid,msgid,content,chatid='group')=>ws.listeners('message')[0]({body:{chattype:chatid?'group':'single',chatid,msgid,
    msgtype:'text',from:{userid},text:{content}}})
  // Relay disabled: neither progress nor an ordinary model reply may escape.
  for(const [id,input] of ['你们私下商量一下，等我追问','/幕后 私下讨论完各自发言','大家私下商量一下'].entries()){
    await receive('甲','silent'+id,input)
  }
  assert.deepEqual([sent,progress,tasks],[[],[],[]])
  const first=receive('甲','1','登录失败')
  await started.promise
  const next=receive('甲','2','补充问题')
  await receive('乙','3','安卓正常')
  assert.match(tasks[1].text,/成员甲.*登录失败.*处理中/)
  assert.notEqual(tasks[1].id,tasks[0].id)
  await receive('丙','4','把他们俩的反馈汇总')
  assert.match(tasks[2].text,/登录失败/)
  assert.match(tasks[2].text,/确认安卓正常 #42/)
  await receive('乙','5','刚才的问题')
  assert.equal(tasks[3].id,tasks[1].id)
  await receive('乙','6','其他群','other')
  await receive('owner','7','私聊',null)
  for(const r of tasks.slice(4))assert.doesNotMatch(r.text,/安卓正常|登录失败|#42/)
  assert.deepEqual(sent.map(x=>x[0]),['3','4','5','6','7'])
  assert.deepEqual(progress.filter(x=>x[1].includes('上一条')).map(x=>x[0]),['2'])
  slow.resolve()
  await Promise.all([first,next])
  assert.deepEqual(sent.slice(-2).map(x=>x[0]),['1','2'])
  assert.equal(tasks[0].id,tasks.at(-1).id)
  assert.equal(storage.get('chat-bot-'+route('wx',{chattype:'group',chatid:'group'}).key),'session1')
})

test('仅同群相关追问带本地附件，跨设备只传脱敏文字，过期清空',()=>{
  let now=0
  const g=groupWork(new Map(),null,null,{},()=>now)
  const r={group:true,key:'one'}
  const body={chattype:'group',text:{content:'截图登录失败 token=abc'}}
  const first=g.begin(r,body,'甲')
  first.files.push('图片 /local/picture.png')
  g.finish(first,'处理结果 #110')
  assert.doesNotMatch(g.background(r,null,'你好'),/picture.png|abc/)
  assert.match(g.background(r,null,'刚才的截图'),/picture.png/)
  assert.doesNotMatch(g.clues(r,null,body,'刚才的截图').join(),/picture.png|abc/)
  assert.equal(g.background({...r,key:'other'},null,'截图'),'')
  now+=1800001
  assert.equal(g.background(r,null,'截图'),'')
})

test('首次并发只创建一个主会话，成员与机器人分支互不争用，闲置后复用',async()=>{
  const {channel}=await import('./conversations.mjs')
  const store=new Map(),chats=[],locks=new Map()
  const cli=async(_,action)=>{
    if(action==='chats')return {chats}
    if(action==='launch'){
      const id='s'+chats.length
      chats.push({id})
      return {outcome:{kind:'structured',sessionId:id},worktreeId:'w'}
    }
    assert.equal(action,'rename')
  }
  const bridge=channel({id:'B',workspace:'w'},store,cli)
  const room={key:'r',group:true}
  const parents=await Promise.all([1,2,3].map(()=>bridge.session(room,false,'成员')))
  assert.deepEqual(parents,['s0','s0','s0'])
  let now=0
  const work=groupWork(locks,bridge,store,{held:()=>false},()=>now)
  const a=await work.reserve(room,'s0','a')
  const b=await work.reserve(room,'s0','b')
  assert.notEqual(a.session,b.session)
  assert.notEqual(b.session,await bridge.parallel(room,'s0',1))
  b.release()
  const b2=await work.reserve(room,'s0','b')
  assert.equal(b.session,b2.session)
  b2.release()
  now+=1800001
  const c=await work.reserve(room,'s0','c')
  assert.equal(c.session,b.session)
  a.release();c.release()
  assert.equal(locks.size,0)
})
