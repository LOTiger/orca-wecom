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
    connect:(_,receive)=>{incoming=receive;return {online:()=>true,join(){},discover:async()=>["工单助手"],ask:async(...args)=>{events.push(args.slice(0,4));const result=results.shift()||'busy';if(result.speech){await args[4](result);return 'accepted'}return result},stop(){}}}
  })
  return {room,c,events,storage,receive:(group='one')=>incoming({group,question:'q',ref:'r',peer:'助手甲'},x=>events.push(x)),
    cmd:(user='owner')=>c.command({room,user,session:'s',msgid:'m',input:'@助手甲 /转交 工单助手 查需求'})}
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
  assert.deepEqual(f.events,[['工单助手','one','m','查需求']])
})
test('中转地址只允许加密连接，私有片段不进入网络路径',()=>{
  const endpoint='wss://example.org/relay'
  assert.equal(parseAddress(endpoint+'#'+'a'.repeat(64)).url,endpoint)
  assert.throws(()=>parseAddress(endpoint))
  assert.throws(()=>parseAddress('ws://example.org/#'+'a'.repeat(64)))
})
test('同群机器人可在句中点名，忽略示例、引用和代码',()=>{
  const names=['工单助手']
  const expected={peer:names[0],question:'最近有哪些更新？'}
  for(const s of ['@工单助手 最近有哪些更新？','我来问一下。@工单助手，最近有哪些更新？'])assert.deepEqual(mentions(s,names),[expected])
  for(const s of ['@陌生人 请查','> @工单助手 请查','示例。@工单助手 你好','他说 @工单助手 请查','`@工单助手 请查`'])assert.deepEqual(mentions(s,names),[])
})
test('普通成员发起日会，公开答复后只转交一次',async()=>{
  const {room,c,events}=fixture()
  const ctx={room,user:'other',msgid:'msg',session:'s',sendNotice:assert.fail}
  assert.ok(await c.plan({...ctx,user:'owner'}))
  assert.equal(await c.plan({...ctx,room:{group:false}}),undefined)
  const plan=await c.plan(ctx)
  assert.match(plan.hint,/工单助手/)
  assert.doesNotMatch(plan.hint,/日会|第一位|汇报|汇总|主持/)
  assert.deepEqual(events,[])
  await plan.afterSend('日会开始。\n@工单助手 最近有哪些更新？')
  await plan.afterSend('日会开始。\n@工单助手 最近有哪些更新？')
  assert.deepEqual(events,[['工单助手','one','msg','最近有哪些更新？']])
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
  await Promise.all([1,2].map(()=>plan.afterSend('@工单助手 请汇报')))
  assert.equal(events.length,3)
  assert.equal(new Set(events.map(x=>x[2])).size,3)
  assert.equal(c.pending(),false)
})
test('持续忙碌仅提示一次，回执不明及离线不重试',async()=>{
  for(const status of ['busy','unknown','offline','denied']){
    const {c,events,room}=fixture([status])
    const notices=[]
    const plan=await c.plan({room,session:'s',msgid:'m',sendNotice:x=>notices.push(x)})
    await plan.afterSend('@工单助手 请汇报')
    assert.equal(events.length,status==='busy'?3:1)
    assert.equal(notices.length,1)
    if(status==='busy')assert.match(notices[0],/超时/)
  }
})
test('定时点名不处理私聊、其他会话和引用示例，重试前重查群绑定',async()=>{
  const {c,events,storage,room}=fixture(['busy','accepted'])
  for(const [session,target,text] of [['s','private','@工单助手 请汇报'],['other','one','@工单助手 请汇报'],['s','one','示例\n@工单助手 请汇报']]){
    await c.scheduled(session,target,'m',text,assert.fail)
  }
  assert.equal(events.length,0)
  const plan=await c.plan({room,session:'s',msgid:'m',sendNotice:()=>{}})
  const result=plan.afterSend('@工单助手 请汇报')
  for(let i=0;i<30&&!events.length;i++)await Promise.resolve()
  storage.clear()
  await result
  assert.equal(events.length,1)
})

test('点名后的引号内可示范收尾格式，示例本身不转交',()=>{
  const peers=['工单助手','助手甲']
  for(const quote of ['「@助手甲 请汇总本次日会」','“@助手甲 请汇总”','"@助手甲 请汇总"']){
    const question='请简报开发进度。最后另起一行写'+quote+'并附上你的简报要点。'
    assert.deepEqual(mentions('@工单助手 '+question,peers),[{peer:peers[0],question}])
    assert.deepEqual(mentions(quote,peers),[])
  }
  assert.deepEqual(mentions('@工单助手 请汇报 @助手甲 请总结',peers).map(a=>a.peer),peers)
})

test('正常聊天可跨行、全角点名，重复提及只唤起一次',()=>{
  const peers=['助手B','工单助手']
  const text='这个进度，@助手B 你怎么看？\n也请＠工单助手 补充一下。@助手B'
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
test('主持不发邀请进度，汇总保留缺席信息，未点名的伙伴不代答',async()=>{
  const {room,c,events}=fixture([{status:'done',speech:'先合并'}])
  const run=input=>c.command({room,session:'s',msgid:'m',input,progress:async text=>{events.push(text)}})
  const answer=await run('@B 请组织助手B和工单助手讨论一下，如何解决工单增长？')
  assert.equal(events[0][0],'工单助手')
  assert.match(answer,/answer\n\n暂时没联系上助手B。/)
  assert.match(await run('/幕后 组织助手B讨论进度'),/没联系上助手B/)
  assert.equal(events.length,2)
  c.stop()
})
test('伙伴没回时不编造总结',async()=>{
  const {room,c,events}=fixture(['offline'])
  const answer=await c.command({room,session:'s',msgid:'m',input:'组织一下开会',progress:async()=>{throw Error()}})
  assert.match(answer,/未收到工单助手的意见/)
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

function roundTrip(t,{answer='好嘞！',respond=async()=> 'done',privateTimeout,now}={}){
  const room=route('bot',{chattype:'group',chatid:'g'})
  const storage=new Map([['chat-B-'+room.key,'s']])
  const asks=[],sent=[],calls=[]
  let receive
  const c=cooperation({orca:{storage},privateTimeout,now,config:{botId:'B',id:'bot',deliveryId:'d',user:'owner'},
    cfg:{name:'乙'},queues:new Map(),delivery:{targetFor:()=>room.target},alive:()=>true,
    ask:async(s,q,hint)=>{asks.push({s,q,hint});return answer},
    send:async(g,text)=>sent.push([g,text]),
    connect:(_,fn)=>{
      receive=fn
      return {online:()=>true,stop(){},discover:async()=>['甲','丙','丁'],
        ask:async(...args)=>{calls.push(args);return respond(...args)}}
    }})
  t.after(()=>c.stop())
  const ctx={room,session:'s',msgid:'m',sendNotice:assert.fail}
  const incoming=(question,trail,extra={})=>receive({group:'g',ref:'m',question,peer:trail.at(-1),trail,...extra},()=>{})
  return {c,ctx,incoming,asks,sent,calls}
}

test('幕后并行只汇总确认正文，超时单列，按指定文风展开不截断',{timeout:2000},async t=>{
  const answer='老铁，先灰度。'+'详细依据。'.repeat(80)+'完整结尾'
  let finish
  const {c,ctx,asks,calls,sent}=roundTrip(t,{answer,respond:async(name,g,id,q,cb,trail,mode)=>{
    assert.equal(mode,'private')
    if(name==='甲'){finish=cb;return 'accepted'}
    if(name==='丙'){finish({status:'done',speech:'支持灰度'});return {status:'unknown',speech:'伪造内容'}}
    return 'done'
  }})
  const result=await c.command({...ctx,input:'/幕后 大家讨论，用东北话详细展开'})
  assert.deepEqual(calls.map(a=>a[0]),['甲','丙','丁'])
  assert.deepEqual(sent,[])
  assert.equal(asks.length,1)
  assert.match(asks[0].q,/东北话详细展开[\s\S]*甲：支持灰度/)
  assert.doesNotMatch(asks[0].q,/伪造内容/)
  assert.match(asks[0].hint,/优先按用户指定.*约200字.*结论先行.*按需分点.*不同意见.*详细时完整展开/)
  assert.equal(result,answer+'\n\n丙的意见送达待确认。丁已完成，未回传正文。')
})
test('接力可向新伙伴追问，明确请主持人收尾后停止，原群保留脱敏线索',async t=>{
  const {incoming,asks,calls,sent}=roundTrip(t,{answer:'新发现。@丁 请核对'})
  await incoming('请补充',['甲','丙'],{history:['原提问 /tmp/demo/file']})
  assert.match(asks[0].hint,/只补自己有依据的新观点/)
  assert.deepEqual(calls.map(a=>[a[0],a[1],a[5]]),[['丁','g',['甲','丙','乙']]])
  assert.match(calls[0][8][0],/原提问.*本机路径/)
  assert.deepEqual(sent,[['g','新发现。@丁 请核对']])
  await incoming('请收尾',['乙','甲'],{ref:'return'})
  assert.match(asks[1].hint,/自然收尾/)
  assert.equal(await incoming('请补充',['甲','丙'],{ref:'again',round:'m'}),'duplicate')
  assert.equal(calls.length,1)
})
test('明确各自发言只邀请指定对象，接话不再唤起同伴',async t=>{
  const {c,ctx,incoming,calls,sent}=roundTrip(t,{answer:'@甲 我补个冷笑话。'})
  const intent=discussion('请甲和丙各自发言','乙')
  const plan=await c.plan({...ctx,intent})
  await plan.afterSend('好呀 @丁')
  assert.deepEqual(calls.map(a=>a[0]),['甲','丙'])
  await incoming(intent.text,['甲'])
  assert.equal(calls.length,2)
  assert.equal(sent[0][1],'@甲 我补个冷笑话。')
})
test('普通闲聊不附加汇报要求，简短接话和双簧保留原话及互动',async t=>{
  const answer='包袱呢？落车上啦！@丙 你来接？'
  const {c,ctx,incoming,asks,calls,sent}=roundTrip(t,{answer})
  const intent=discussion('今天吃啥？','乙')
  assert.equal(intent.mode,'direct')
  const plan=await c.plan({...ctx,intent})
  assert.doesNotMatch(plan.hint,/汇报|200字|分点|总结/)
  await plan.afterSend('来碗面！')
  assert.equal(calls.length,0)
  await incoming('来段双簧，接我一句',['甲'])
  assert.match(asks[0].hint,/个性和幽默.*闲聊、简短接话、双簧.*不套汇报格式/)
  assert.doesNotMatch(asks[0].hint,/200字/)
  assert.equal(sent[0][1],answer)
  assert.equal(calls[0][0],'丙')
})
test('幕后发言不直接发群，接单后超时不冒充已回复',async t=>{
  const {c,ctx,incoming,sent,asks}=roundTrip(t,{respond:async(name,g,id,q,cb)=>{cb('unknown');return 'accepted'}})
  const reply=await incoming('提供新观点',['甲'],{trail:undefined,moderated:'private'})
  assert.equal(reply.speech,'好嘞！')
  assert.match(asks[0].hint,/不调用工具、不另行发送、不点名/)
  assert.deepEqual(sent,[])
  const result=await c.command({...ctx,input:'/幕后 甲怎么看'})
  assert.equal(result,'甲的意见送达待确认。暂时无法汇总。')
  assert.equal(asks.length,1)
})
test('并行主持区分完成未回传和超时，不推测正文',async t=>{
  const {c,ctx,asks,sent}=roundTrip(t,{respond:async name=>name==='甲'?'done':'unknown'})
  const plan=await c.plan(ctx)
  await plan.afterSend('@甲 请汇报，随后请丙补充，最后由我汇总。')
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(asks.length,1)
  assert.match(asks[0].q,/甲：已回复，未回传正文。\n丙：送达待确认。/)
  assert.match(asks[0].hint,/约200字.*不推测缺失内容/)
  assert.deepEqual(sent,[['g','好嘞！']])
})

test('私下协商仅识别当前指令，否定、示例、引用及普通聊天不启动',()=>{
  for(const text of ['你们私下商量一下','私底下聊聊这个风险','请甲和乙私下讨论','大家内部沟通一下'])assert.equal(discussion(text,'主持').output,'summary',text)
  for(const text of ['别私下讨论','不要让你们私下商量','不需要幕后讨论','不用私下聊了','取消私下讨论','“你们私下商量一下”是什么意思','> 你们私下商量一下','示例：请大家私下讨论','你好','刚才私下讨论的结果呢？','每天私下讨论','怎么让你们私下商量一下？'])assert.equal(discussion(text,'主持').output,undefined,text)
  assert.equal(discussion('你们私下商量一下，分别发言','主持').output,'individual')
  assert.equal(discussion('你们私下商量一下，不用分别发言','主持').output,'summary')
  assert.equal(discussion('/幕后 等我追问再各自发言','主持').output,'silent')
})

test('精确匹配名单，引用、同名前缀和陌生对象不扩大发送',async t=>{
  const {c,ctx,calls}=roundTrip(t)
  await c.command({...ctx,input:'请甲和未知私下商量一下，引用“丙”\n> @丁'})
  assert.deepEqual(calls.map(x=>x[0]),['甲'])
  await c.command({...ctx,input:'让甲助手私下商量一下'})
  assert.equal(calls.length,1)
  await c.command({...ctx,input:'请 @丙 私下商量一下'})
  assert.deepEqual(calls.map(x=>x[0]),['甲','丙'])
})

// Three independent plugin instances and encrypted frames. The fake hub only
// forwards presence cards and opaque packets, never calls a public network.
async function privateHub(t,{timeout=3000,legacy=false,unsafe=false}={}){
  const sockets=[],rooms=new Map(),bots=[],sent=[],turns=[],records=[],frames=[]
  const {relay}=await import('./relay.mjs')
  class Socket{
    constructor(){sockets.push(this)}
    send(raw){
      const f=JSON.parse(raw)
      if(f.id){this.id=f.id;return}
      if(f.join){
        for(const {room,card} of f.join){
          if(!rooms.has(room))rooms.set(room,new Map())
          rooms.get(room).set(this.id,{id:this.id,card})
        }
        return
      }
      if(f.find)return queueMicrotask(()=>this.emit({request:f.request,peers:[...rooms.get(f.find).values()]}))
      frames.push(raw)
      queueMicrotask(()=>sockets.find(s=>s.id===f.to).emit({...f,from:this.id}))
    }
    emit(msg){return this.onmessage({data:JSON.stringify(msg)})}
    close(){this.onclose()}
  }
  const room=route('bot',{chattype:'group',chatid:'g'})
  for(const name of ['主持','甲','乙']){
    const storage=new Map([['chat-B-'+room.key,'s']])
    const c=cooperation({config:{botId:'B',id:'bot',deliveryId:'d',user:'owner'},cfg:{name,address:'wss://example.org/#'+'4'.repeat(64)},
      orca:{storage,log(){}},queues:new Map(),alive:()=>true,delivery:{targetFor:()=>room.target},privateTimeout:timeout,
      journal:{includes:()=>true,record:(_,row)=>records.push(row)},parallel:async(r,s,k)=>k,
      connect:(cfg,receive)=>relay(cfg,(data,ack)=>{
        if(legacy&&name==='乙'){
          if(data.phase==='publish')return 'denied'
          delete data.phase
        }
        return receive(data,ack)
      },()=>{},Socket),
      ask:async(s,q,h,bg)=>{
        turns.push({name,s,q,h,bg})
        if(unsafe)return '内部留痕：禁止外传'
        if(name==='主持')return '先灰度，乙有不同意见。'
        if(q.startsWith('请只发表'))return name+'自己的结论'
        if(q.startsWith('请核对'))return name==='甲'?'无补充':'我有不同意见'
        return name+'建议先灰度。token=fake-value'
      },
      send:async(g,text)=>sent.push([name,g,text])})
    bots.push(c)
    t.after(()=>c.stop())
    const socket=sockets.at(-1)
    await socket.emit({nonce:'demo'})
    await socket.emit({ready:true})
    await c.command({input:'/协作',room,session:'s',msgid:'join'})
  }
  const ctx={room,session:'s',user:'u',msgid:'m',sendNotice:assert.fail,progress:assert.fail,history:['旧群聊记录'],background:'附件 /tmp/secret'}
  return {run:(input,extra={})=>bots[0].command({...ctx,input,...extra}),turns,sent,records,frames,
    recall:(user,text)=>bots[0].followup(room,user,text)}
}

test('跨设备两轮仅交互公开要点，主持汇总保留分歧，过程不发群',async t=>{
  const {run,turns,sent,records,frames}=await privateHub(t)
  assert.equal(await run('你们私下商量一下，是否灰度？密码：fake-value'),'先灰度，乙有不同意见。')
  assert.deepEqual(sent,[])
  assert.equal(turns.length,5)
  assert.equal(turns.filter(x=>x.q.startsWith('请核对')).length,2)
  assert.match(turns.at(-1).q,/我有不同意见/)
  for(const row of turns){assert.match(row.s,/^private-/);assert.equal(row.bg,undefined)}
  assert.doesNotMatch(JSON.stringify([turns,records]),/fake-value|旧群聊记录|\/tmp\/secret/)
  assert.doesNotMatch(JSON.stringify(records),/灰度|不同意见/)
  assert.doesNotMatch(frames.join(''),/灰度|fake-value|不同意见/)
})
test('跨设备分别发表由本人发回原群，重放不重复，旧端不降级公开',async t=>{
  for(const legacy of [false,true]){
    const {run,sent}=await privateHub(t,{legacy})
    const input='你们私下商量一下上线风险，然后各自发言'
    assert.equal(await run(input),null)
    assert.equal(await run(input),null)
    assert.deepEqual(sent.sort(),(legacy?['甲']:['甲','乙'].sort()).map(n=>[n,'g',n+'自己的结论']))
  }
})
test('静默仅同一人同一会话可一次追问，不复述底稿，不发进度',async t=>{
  const {run,recall,sent,turns}=await privateHub(t)
  assert.equal(await run('你们私下商量一下是否灰度，先别回复，等我问'),null)
  assert.equal(recall('v','结果呢？'),false)
  assert.equal(recall('u','结果呢？'),true)
  assert.equal(await run('结果呢？',{msgid:'next'}),'先灰度，乙有不同意见。')
  assert.equal(recall('u','结果呢？'),false)
  assert.equal(turns.length,5)
  assert.deepEqual(sent,[])
})
test('不可公开的草稿、伪造发布和未完成回执不产生群消息',async t=>{
  const {run,sent}=await privateHub(t,{unsafe:true})
  assert.equal(await run('你们私下商量一下，各自发言'),null)
  assert.deepEqual(sent,[])
  const f=roundTrip(t)
  assert.equal(await f.incoming('发这段',['甲'],{trail:undefined,moderated:'private',phase:'publish',round:'other',expires:Date.now()+1000}),'denied')
  assert.deepEqual(f.sent,[])
})
test('超时不冒充回复，不重邀，迟到的意见不再触发本人发言',{timeout:1000},async t=>{
  let late
  const f=roundTrip(t,{privateTimeout:15,respond:async(n,g,id,q,cb)=>{late=cb;return 'accepted'}})
  assert.equal(await f.c.command({...f.ctx,input:'请甲私下商量一下，分别发言'}),null)
  late({status:'done',speech:'迟到',staged:true})
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(f.calls.length,1)
  assert.deepEqual(f.sent,[])
})
test('静默结果不跨群且十分钟失效，其他人无法领取',async t=>{
  let clock=100
  const f=roundTrip(t,{now:()=>clock,respond:async()=>({status:'done',speech:'同意'})})
  await f.c.command({...f.ctx,user:'u',input:'请甲私下讨论，等我问'})
  assert.equal(f.c.followup(f.ctx.room,'u','结果呢'),true)
  assert.equal(f.c.followup({...f.ctx.room,key:'other'},'u','结果呢'),false)
  assert.equal(f.c.followup(f.ctx.room,'v','结果呢'),false)
  clock+=600001
  assert.equal(f.c.followup(f.ctx.room,'u','结果呢'),false)
})
