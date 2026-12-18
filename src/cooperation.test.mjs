import {test} from 'node:test'
import assert from 'node:assert/strict'
import {cooperation,mentions,discussion} from './cooperation.mjs'
import {route} from './conversations.mjs'
import {parseAddress} from './relay.mjs'
function fixture(results=['accepted']){
  const room=route('bot',{chattype:'group',chatid:'one'})
  const storage=new Map([['chat-B-'+room.key,'s']])
  const events=[]
  let incoming
  const c=cooperation({
    retryDelays:[1,1],config:{botId:'B',id:'bot',deliveryId:'d',user:'owner'},cfg:{name:'B'},queues:new Map(),
    delivery:{targetFor:async s=>s==='s'?'one':null},alive:()=>true,orca:{storage},
    ask:async(s,q)=>{events.push([s,q]);return 'answer'},
    send:async(g,text)=>events.push([g,text]),
    connect:(_,receive)=>{incoming=receive;return {online:()=>true,join(){},discover:async()=>["issue-bot助手"],ask:async(...args)=>{events.push(args.slice(0,4));const result=results.shift()||'busy';if(result.speech){await args[4](result);return 'accepted'}return result},stop(){}}}
  })
  return {room,c,events,storage,receive:(group='one')=>incoming({group,question:'q',ref:'r',peer:'助手甲'},x=>events.push(x)),
    cmd:(user='owner')=>c.command({room,user,session:'s',msgid:'m',input:'@助手甲 /转交 issue-bot助手 查需求'})}
}
test('只向本机器人已绑定的同一群会话投递一次',async()=>{
  const f=fixture()
  assert.equal(await f.receive('other'),'denied')
  assert.deepEqual(f.events,[])
  assert.equal(await f.receive(),'done')
  assert.equal(await f.receive(),'duplicate')
  assert.deepEqual(f.events,['accepted',['s','q'],['one','answer']])
  f.c.stop()
  assert.equal(await f.receive(),'denied')
})
test('普通成员可明确转交，同服不同群不可调用',async()=>{
  const f=fixture()
  assert.match(await f.c.command({room:f.room,user:'other',input:'/转交 助手B 查需求'}),/未转交/)
  assert.deepEqual(f.events,[])
  assert.match(await f.cmd("other"),/已转交/)
  assert.deepEqual(f.events,[['issue-bot助手','one','m','查需求']])
})
test('中转地址只允许加密连接，私有片段不进入网络路径',()=>{
  const endpoint='wss://example.org/relay'
  assert.equal(parseAddress(endpoint+'#'+'a'.repeat(64)).url,endpoint)
  assert.throws(()=>parseAddress(endpoint))
  assert.throws(()=>parseAddress('ws://example.org/#'+'a'.repeat(64)))
})
test('同群机器人可在句中点名，忽略示例、引用和代码',()=>{
  const names=['issue-bot助手']
  const expected={peer:names[0],question:'最近有哪些更新？'}
  for(const s of ['@issue-bot助手 最近有哪些更新？','我来问一下。@Issue-BOT助手，最近有哪些更新？'])assert.deepEqual(mentions(s,names),[expected])
  for(const s of ['@陌生人 请查','> @issue-bot助手 请查','示例。@issue-bot助手 你好','他说 @issue-bot助手 请查','`@issue-bot助手 请查`'])assert.deepEqual(mentions(s,names),[])
})
test('普通成员发起日会，公开答复后只转交一次',async()=>{
  const {room,c,events}=fixture()
  const ctx={room,user:'other',msgid:'msg',session:'s',sendNotice:assert.fail}
  assert.ok(await c.plan({...ctx,user:'owner'}))
  assert.equal(await c.plan({...ctx,room:{group:false}}),undefined)
  const plan=await c.plan(ctx)
  assert.match(plan.hint,/issue-bot助手/)
  assert.doesNotMatch(plan.hint,/日会|第一位|汇报|汇总|主持/)
  assert.deepEqual(events,[])
  await plan.afterSend('日会开始。\n@issue-bot助手 最近有哪些更新？')
  await plan.afterSend('日会开始。\n@issue-bot助手 最近有哪些更新？')
  assert.deepEqual(events,[['issue-bot助手','one','msg','最近有哪些更新？']])
})

test('旧版机器人用共同群名片补全名称，离线后从名单移除',async()=>{
  const {relay}=await import('./relay.mjs')
  const address='wss://example.org/#'+'1'.repeat(64)
  const sockets=[]
  class Socket{
    constructor(){sockets.push(this)}
    send(data){this.sent=JSON.parse(data)}
    emit(msg){return this.onmessage({data:JSON.stringify(msg)})}
    close(){this.onclose()}
  }
  let roster
  const a=relay({name:'本机',address,onRoster:r=>{roster=r}},assert.fail,()=>{},Socket)
  const b=relay({name:'远端',address},assert.fail,()=>{},Socket)
  try{
    const [client,peer]=sockets
    for(const s of sockets){await s.emit({nonce:'test'});await s.emit({ready:true})}
    const id=peer.sent.id
    await client.emit({roster:[{id,card:null}]})
    assert.deepEqual(roster,{names:[],unknown:1})
    b.join(['group'])
    const card=peer.sent.join[0].card
    for(const group of ['other','group']){
      const result=a.discover(group)
      await client.emit({request:client.sent.request,peers:[{id,card}]})
      await result
      assert.deepEqual(roster,group==='other'?{names:[],unknown:1}:{names:['远端'],unknown:0})
    }
    await client.emit({roster:[]})
    assert.deepEqual(roster,{names:[],unknown:0})
  }finally{a.stop();b.stop()}
})

test('忙碌后重试只到首次接受，并发调用不重复转交',async()=>{
  const {c,events,room}=fixture(['busy','busy','accepted'])
  const plan=await c.plan({room,session:'s',msgid:'m',sendNotice:assert.fail})
  await Promise.all([1,2].map(()=>plan.afterSend('@issue-bot助手 请汇报')))
  assert.equal(events.length,3)
  assert.equal(new Set(events.map(x=>x[2])).size,3)
  assert.equal(c.pending(),false)
})
test('持续忙碌仅提示一次，回执不明及离线不重试',async()=>{
  for(const status of ['busy','unknown','offline','denied']){
    const {c,events,room}=fixture([status])
    const notices=[]
    const plan=await c.plan({room,session:'s',msgid:'m',sendNotice:x=>notices.push(x)})
    await plan.afterSend('@issue-bot助手 请汇报')
    assert.equal(events.length,status==='busy'?3:1)
    assert.equal(notices.length,1)
    if(status==='busy')assert.match(notices[0],/超时/)
  }
})
test('定时点名不处理私聊、其他会话和引用示例，重试前重查群绑定',async()=>{
  const {c,events,storage,room}=fixture(['busy','accepted'])
  for(const [session,target,text] of [['s','private','@issue-bot助手 请汇报'],['other','one','@issue-bot助手 请汇报'],['s','one','示例\n@issue-bot助手 请汇报']]){
    await c.scheduled(session,target,'m',text,assert.fail)
  }
  assert.equal(events.length,0)
  const plan=await c.plan({room,session:'s',msgid:'m',sendNotice:()=>{}})
  const result=plan.afterSend('@issue-bot助手 请汇报')
  for(let i=0;i<30&&!events.length;i++)await Promise.resolve()
  storage.clear()
  await result
  assert.equal(events.length,1)
})

test('点名后的引号内可示范收尾格式，示例本身不转交',()=>{
  const peers=['issue-bot助手','助手甲']
  for(const quote of ['「@助手甲 请汇总本次日会」','“@助手甲 请汇总”','"@助手甲 请汇总"']){
    const question='请简报开发进度。最后另起一行写'+quote+'并附上你的简报要点。'
    assert.deepEqual(mentions('@issue-bot助手 '+question,peers),[{peer:peers[0],question}])
    assert.deepEqual(mentions(quote,peers),[])
  }
  assert.deepEqual(mentions('@issue-bot助手 请汇报 @助手甲 请总结',peers).map(a=>a.peer),peers)
})

test('正常聊天可跨行、全角点名，重复提及只唤起一次',()=>{
  const peers=['助手B','issue-bot助手']
  const text='这个进度，@助手B 你怎么看？\n也请＠issue-bot助手 补充一下。@助手B'
  assert.deepEqual(mentions(text,peers),peers.map(peer=>({peer,question:text})))
  assert.deepEqual(mentions('@助手B',peers),[{peer:'助手B',question:'请回应一下。'}])
  assert.deepEqual(mentions('联系 foo@助手B 或看「@助手B 你好」',peers),[])
})

test('日常表达区分个人回答、公开发言、幕后汇总与强制指令',()=>{
  const cases={
    direct:['只给我结论','这个需求怎么样？','“让大家公开讨论”是什么意思？','明天提醒我组织大家讨论','  > 大家一起讨论一下'],
    solo:['别叫其他人，你自己回答','不用讨论了，直接说'],
    private:['你们商量一下，给我个结论','不要在群里聊，给我总结','组织大家讨论一下这个问题','大家怎么看这个需求','请组织一下开个日会','不要公开讨论，只发汇总','请私下讨论','帮我问问助手B'],
    public:['大家在群里聊聊','你们各自说说','让大家在群里分别发表意见','让大家公开讨论','让他们各自回答'],
    command:['/幕后 让大家公开讨论','/转交 助手B 进度','/协作']
  }
  for(const [mode,items] of Object.entries(cases))
    for(const input of items)assert.equal(discussion('@助手甲 '+input,'助手甲').mode,mode,input)
})
test('主持先报邀请进度，汇总保留缺席信息，未点名的伙伴不代答',async()=>{
  const {room,c,events}=fixture([{status:'done',speech:'先合并'}])
  const run=input=>c.command({room,session:'s',msgid:'m',input,progress:async text=>{events.push(text)}})
  const answer=await run('@B 请组织助手B和issue-bot助手讨论一下，如何解决工单增长？')
  assert.match(events[0],/先和issue-bot助手.*没联系上助手B/)
  assert.equal(events[1][0],'issue-bot助手')
  assert.match(answer,/没联系上助手B。\n\nanswer/)
  assert.match(await run('/幕后 组织助手B讨论进度'),/没联系上助手B/)
  assert.equal(events.length,3)
  c.stop()
})
test('进度发送失败也会继续，伙伴没回时不编造总结',async()=>{
  const {room,c,events}=fixture(['offline'])
  const answer=await c.command({room,session:'s',msgid:'m',input:'组织一下开会',progress:async()=>{throw Error()}})
  assert.match(answer,/未收到issue-bot助手的意见/)
  assert.equal(events.length,1)
  c.stop()
})

test('跨设备催办只查询原任务，丢回执、慢回复、中断和旧版均不重复派单',{timeout:3000},async t=>{
  const {relay}=await import('./relay.mjs')
  const address='wss://example.org/#'+'2'.repeat(64)
  for(const mode of ['慢回复','丢接单','丢完成','恢复','旧版']){
    const sockets=[]
    let calls=0,checks=0,release
    const gate=new Promise(resolve=>{release=resolve})
    class Socket{
      constructor(){sockets.push(this)}
      send(raw){
        const frame=JSON.parse(raw)
        if(frame.id){this.id=frame.id;return}
        if(this===sockets[0]&&++checks>1&&mode==='旧版')return
        if(this===sockets[1]){
          this.count=(this.count||0)+1
          if(mode==='丢接单'&&this.count===1||mode==='丢完成'&&this.count===2)return
        }
        queueMicrotask(()=>sockets.find(s=>s.id===frame.to).emit({...frame,from:this.id}))
      }
      emit(msg){return this.onmessage({data:JSON.stringify(msg)})}
      close(){this.onclose()}
    }
    const a=relay({name:'助手甲',address,checkAfter:10,checkTimeout:40},assert.fail,()=>{},Socket)
    const b=relay({name:'助手B',address},async(data,ack)=>{
      calls++
      ack('accepted')
      if(mode==='旧版')throw Error()
      if(mode==='恢复'){
        let retries=0
        throw Object.assign(Error(),{recheck:async()=>++retries===1?'recovering':'done'})
      }
      if(mode!=='丢完成')await gate
      return 'done'
    },()=>{},Socket)
    t.after(()=>{a.stop();b.stop()})
    for(const s of sockets){await s.emit({nonce:'test'});await s.emit({ready:true})}
    const events=[]
    let finish
    const done=new Promise(resolve=>{finish=resolve})
    const result=await a.ask('助手B','群','消息','进度如何',finish,undefined,false,undefined,[],x=>{
      events.push(x)
      if(x==='working')release()
    })
    assert.equal(result,'accepted',mode)
    assert.equal(await done,mode==='旧版'?'unknown':'done',mode)
    assert.equal(calls,1)
    assert.ok(events.includes('checking'))
    if(mode==='恢复')assert.ok(events.includes('recovering'))
    if(mode==='慢回复'||mode==='丢接单')assert.ok(events.includes('working'))
  }
})
