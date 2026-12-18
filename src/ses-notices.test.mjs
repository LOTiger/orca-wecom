import {snapshot,readSnapshot} from './ses-cnb.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {generateKeyPairSync,sign} from 'node:crypto'
import {EventEmitter} from 'node:events'
import {sesNotices} from './ses-notices.mjs'
import {manage,deactivate,ask} from './worker.mjs'
import {route} from './conversations.mjs'

const bot={id:'ses',name:'issue-bot助手'}
const config={botId:bot.id,bot:bot.name,id:'wx',deliveryId:'pair',user:'owner',deliverySince:1}
const body={aibotid:'wx',chattype:'group',chatid:'room',msgid:'msg',from:{userid:'alice'},
  msgtype:'text',text:{content:'反馈人 bob，处理人 tom，已创建 #42'},quote:{text:{content:'来自 carol'}}}
const create={kind:'issue.created',operation:'issues.create-issue',receiptId:'receipt',request:'req',session:'chat',creatorBotId:'ses',result:'created'}
const snap=(revision,status='in-progress')=>({kind:'issue.snapshot',revision,status:'status/'+status})
const release={kind:'production.released',environment:'production',result:'success',releaseId:'rel',linkedIssue:42}
function fixture(){
  const cnb=generateKeyPairSync('ed25519'),prod=generateKeyPairSync('ed25519')
  const scope={botId:'ses',wecom:'wx',pairing:'pair',tenant:'corp'}
  const sent=[],secrets=new Map()
  let receive,at=Date.now()-10000
  const source={...scope,cnbKey:cnb.publicKey,releaseKey:prod.publicKey,subscribe(fn){receive=fn;return ()=>{receive=null}}}
  function envelope(event,issuer=event.kind===release.kind?prod:cnb){
    const payload=JSON.stringify({...scope,v:1,repo:'example/project',issue:42,at:++at,...event})
    return {payload,signature:sign(null,Buffer.from(payload),issuer.privateKey).toString('base64')}
  }
  function start(send=(...args)=>sent.push(args)){
    const n=sesNotices(secrets,config,source)
    n.start(bot,send)
    void n.inbound(body,'chat','req',at)({...complete,orcaSessionId:'chat'})
    return n
  }
  return {source,secrets,sent,start,envelope,emit:(...args)=>receive(envelope(...args)),raw:e=>receive(e),cnb}
}
test('拒绝伪造、错租户、错请求、过期、非新建及错误发布签名',async()=>{
  const x=fixture()
  assert.equal(sesNotices(x.secrets,{...config,id:'other'},x.source),undefined)
  x.start()
  const fake=x.envelope(create)
  assert.equal(await x.raw({...fake,payload:fake.payload+' '}),false)
  for(const change of [{tenant:'other'},{repo:'fork'},{creatorBotId:'other'},{request:'other'},{session:'other'},
    {pairing:'old'},{wecom:'other'},{botId:'other'},{result:'updated'},{at:1},{issue:'42'}])
    assert.equal(await x.emit({...create,...change}),false)
  assert.equal(await x.emit(create),true)
  assert.equal(await x.emit(release),false)
  await x.emit(snap(1))
  for(const kind of ['closed','merged','built'])assert.equal(await x.emit({...release,kind}),false)
  await x.emit(snap(2,'done'))
  assert.equal(await x.emit(release,x.cnb),false)
  for(const change of [{environment:'test'},{linkedIssue:43},{result:'failed'}])
    assert.equal(await x.emit({...release,...change}),false)
  assert.deepEqual(x.sent,[])
})
test('重启、旧快照、并发重放与发送失败均不重发',async()=>{
  const x=fixture()
  const n=x.start((target)=>{x.sent.push(target);throw Error('offline')})
  const first=x.envelope(create)
  await x.raw(first)
  await x.emit(snap(2,'todo'))
  await x.emit(snap(1))
  assert.deepEqual(x.sent,[])
  await Promise.all([x.emit(snap(3)),x.emit(snap(3))])
  n.stop()
  const next=x.start()
  assert.equal(await x.raw(first),false)
  assert.equal(await x.emit({...create,issue:99}),false)
  await x.emit(snap(4,'blocked'))
  await x.emit(snap(5))
  await Promise.all([x.emit(release),x.emit(release)])
  assert.deepEqual(x.sent,['alice',['alice','项目 工单 #42 已正式上线。']])
  assert.doesNotMatch([...x.secrets.values()].join(),/alice|bob|room|carol|req/)
  await next.clear()
  assert.equal(x.secrets.size,0)
})
test('模拟企微群聊 → Orca 请求 → 验签回执 → 只私发原提问人',async t=>{
  const x=fixture()
  let ws,prompt
  const replies=[]
  class Client extends EventEmitter{
    apiClient={httpClient:{defaults:{}}}
    connect(){ws=this;this.isConnected=true;this.emit('authenticated')}
    disconnect(){this.isConnected=false;this.emit('disconnected')}
    async replyStream(_,id,text){replies.push(text)}
    async sendMessage(target,data){x.sent.push([target,data.markdown.content])}
  }
  x.secrets.set('connection',JSON.stringify({version:2,accounts:[config]}))
  x.secrets.set('relay-address','off')
  const storage=new Map([['chat-ses-'+route('wx',body).key,'chat']])
  const orca={storage,secrets:x.secrets,log(){},panels:{handle(){},post(){}},host:{call:async()=>{}}}
  t.after(deactivate)
  await manage(orca,Client,{sesSource:x.source,clean:async()=>{},senderName:async()=>'',resolveBot:async()=>bot,
    cli:async(type,action,id,text)=>{
      if(type==='automations')return {automations:[]}
      if(action==='chats')return {chats:[{id:'chat'},{id:'home',home:true,homeOf:'owner',lastActivityAt:1}]}
      if(action==='worker-list')return {workers:[]}
      if(action==='send'){prompt=text;return {requestId:'req'}}
      if(action==='wait')return {...complete,orcaSessionId:'chat'}
      if(action==='read')return {entries:[{role:'user',text:prompt},{role:'assistant',text:'已创建 #42'}]}
      throw Error('unexpected')
    }})
  await ws.listeners('message')[0]({body})
  assert.ok(replies.includes('已创建 #42'))
  assert.equal(await x.emit(snap(1)),false)
  const count=replies.length
  const emit=e=>x.emit({...e,at:Date.now()})
  assert.ok(await emit(create))
  for(const event of [snap(1,'todo'),snap(2),release]){
    await new Promise(resolve=>setTimeout(resolve,5))
    assert.ok(await emit(event))
  }
  assert.deepEqual(x.sent,[['alice','项目 工单 #42 已开始处理。'],['alice','项目 工单 #42 已正式上线。']])
  assert.equal(replies.length,count)
})
test('同名错误连接、旧订阅、错企微来源与存储失败不得外发',async()=>{
  const x=fixture()
  const n=sesNotices(x.secrets,config,x.source)
  const send=(...args)=>x.sent.push(args)
  n.start({...bot,id:'wrong'},send)
  assert.throws(()=>x.emit(create))
  n.start(bot,send)
  n.inbound({...body,aibotid:'other'},'chat','req',Date.now()-12000)
  assert.equal(await x.emit(create),false)
  await n.inbound(body,'chat','req',Date.now()-12000)({...complete,orcaSessionId:'chat'})
  assert.ok(await x.emit(create))
  await x.emit(snap(1,'todo'))
  const old=x.emit(snap(2))
  n.stop()
  assert.equal(await old,false)
  n.start(bot,send)
  x.secrets.set=()=>{throw Error('full')}
  assert.equal(await x.emit(snap(3)),false)
  assert.deepEqual(x.sent,[])
})


test('CNB 只接收单状态且终态与关闭原因一致，输出不含身份或正文',async()=>{
  const data={number:'42',state:'open',updated_at:'2025-12-17T18:13:42Z',author:'ignored',body:'ignored',
    labels:[{name:'status/in-progress'},{name:'reporter/ignored'}]}
  const parse=overrides=>snapshot(42,{status:200,data:{...data,...overrides}})
  assert.deepEqual(Object.keys(parse({})).sort(),['at','issue','kind','repo','revision','status'])
  for(const change of [{number:'43'},{labels:[]},{labels:[...data.labels,{name:'status/todo'}]},
    {state:'closed'},{updated_at:null},{labels:[{name:'status/done'}],state:'closed',state_reason:'not_planned'}])
    assert.equal(parse(change),null)
  assert.equal(snapshot(42,{status:403,data}),null)
  await assert.rejects(readSnapshot('42'),/Invalid issue/)
})

// Opt-in only. The CLI reads the specified samples. No host, SDK or delivery
// credentials are used. For offline runs retain only the observed status pairs.
const samples=process.env.SES_READONLY_SAMPLES
test('CNB 状态回放：首次开发中静默，真实标签变化仅通知一次，完成与关闭不等于上线',async()=>{
  const ids=samples?samples.split(',').map(Number):[1,2,3]
  assert.equal(ids.length,3)
  const expected=['status/in-progress','status/in-progress','status/done']
  for(const [index,id] of ids.entries()){
    const data={number:String(id),labels:[{name:expected[index]}],state:index===2?'closed':'open',
      state_reason:index===2?'completed':'open',updated_at:'2025-12-17T18:13:42Z'}
    const observed=samples?await readSnapshot(id):snapshot(id,{status:200,data})
    assert.equal(observed?.status,expected[index])
    const x=fixture()
    x.start()
    assert.ok(await x.emit({...create,issue:id}))
    if(index>0){
      // Replay the removed label as the earlier baseline. No historical
      // activity is ever submitted to a live subscription.
      let previous=index===1?'status/backlog':'status/in-progress'
      if(samples){
        const {execFileSync}=await import('node:child_process')
        let response
        try{
          response=JSON.parse(execFileSync('/opt/homebrew/bin/cnb',['issues','list-issue-activities',
            '--repo',observed.repo,'--number',String(id),'--page-size','30','-v'],{timeout:15000,stdio:['ignore','pipe','ignore']}))
        }catch{throw Error('CNB history unavailable')}
        assert.equal(response.status,200)
        assert.equal(response.total,response.data.length)
        assert.ok(response.data.some(a=>a.type==='opened'))
        if(index===2)assert.ok(response.data.some(a=>a.type==='closed'))
        const changes=response.data.filter(a=>a.type==='label'&&a.payload.add_label?.some(l=>l.label_name===observed.status))
        assert.equal(changes.length,1)
        const removed=changes[0].payload.remove_label.filter(l=>l.label_name.startsWith('status/'))
        assert.equal(removed.length,1)
        assert.ok(removed[0].label_name===previous)
        previous=removed[0].label_name
      }
      assert.ok(await x.emit({...snap(observed.revision-1),status:previous,issue:id}))
    }
    assert.ok(await x.emit(observed))
    assert.equal(await x.emit(observed),false)
    assert.equal(x.sent.length,index===1?1:0)
    if(index===2){
      const event={...release,issue:id,linkedIssue:id}
      assert.equal(await x.emit({...event,at:Date.now()},x.cnb),false)
      assert.equal(x.sent.length,0)
      await new Promise(resolve=>setTimeout(resolve,5))
      assert.ok(await x.emit({...event,at:Date.now()}))
      assert.deepEqual(x.sent,[['alice','项目 工单 #'+id+' 已正式上线。']])
    }
  }
})

const trialBody={aibotid:'wx',msgid:'trial-message',from:{userid:'owner'},chattype:'single',
  msgtype:'text',text:{content:'【测试】提单并试发一次开发中通知'}}
const audit={...create,session:'home',purpose:'owner-trial',operation:'issues.create-issue',receiptId:'native-create'}
const complete={requestId:'req',orcaSessionId:'home',status:'done',turn:'own',outcome:'success'}
function trialFixture(){
  const x=fixture()
  x.source.mode='owner-trial'
  const start=(home=async()=>true,send=async(...args)=>{x.sent.push(args);return {errcode:0}})=>{
    const notices=sesNotices(x.secrets,config,x.source)
    notices.start(bot,send,home)
    return notices
  }
  return {...x,start}
}
test('主人试发拒绝群、非本人、引用、错误 Home、非本人轮次和不完整建单审计',async()=>{
  const x=trialFixture()
  const n=x.start(async()=>false)
  const register=changes=>n.inbound({...trialBody,...changes},'home','req',Date.now()-15000)
  for(const change of [{chattype:'group',chatid:'room'},{from:{userid:'other'}},{quote:{}},
    {text:{content:'提单'}},{aibotid:'other'},{msgtype:'voice'}])assert.equal(register(change),undefined)
  assert.equal(await x.emit(audit),false)
  const confirm=register({})
  for(const change of [{session:'alien'},{request:'other'},{purpose:'ordinary'},{receiptId:''},
    {operation:'issues.update-issue'},{result:'updated'},{creatorBotId:'other'}])
    assert.equal(await x.emit({...audit,...change}),false)
  assert.equal(await x.emit(audit),true)
  assert.equal(await x.emit(release),false)
  for(const change of [{turn:'shared'},{status:'timed_out'},{outcome:'failed'},{requestId:'other'},
    {orcaSessionId:'elsewhere'},{}])assert.equal(await confirm({...complete,...change}),false)
  assert.deepEqual(x.sent,[])
  assert.equal(x.secrets.size,0)
})
test('主人试发先占位，超时、重启、重新配对和并发回执不重发',async()=>{
  const x=trialFixture()
  const n=x.start(undefined,async(...args)=>{x.sent.push(args);throw Error('timeout')})
  const confirm=n.inbound(trialBody,'home','req',Date.now()-15000)
  await x.emit(audit)
  await Promise.all([confirm(complete),confirm(complete)])
  assert.deepEqual([...x.secrets.values()],['unconfirmed'])
  n.stop()
  await n.clear()
  x.source.pairing='new-pair'
  const next=sesNotices(x.secrets,{...config,deliveryId:'new-pair'},x.source)
  next.start(bot,async(...args)=>x.sent.push(args),async()=>true)
  await next.inbound({...trialBody,msgid:'another'},'home','req2',Date.now()-15000)({...complete,requestId:'req2'})
  assert.equal(await x.emit({...audit,pairing:'new-pair',request:'req2',issue:44}),false)
  assert.equal(x.sent.length,1)
})
test('主人私聊试发经原生请求及签名建单回执，仅 SDK 主动发送一次并记录 ACK',async t=>{
  const x=trialFixture()
  let ws,prompt
  class Client extends EventEmitter{
    apiClient={httpClient:{defaults:{}}}
    connect(){ws=this;this.isConnected=true;this.emit('authenticated')}
    disconnect(){this.isConnected=false;this.emit('disconnected')}
    async replyStream(){}
    async sendMessage(target,data){x.sent.push([target,data]);return {errcode:0}}
  }
  x.secrets.set('connection',JSON.stringify({version:2,accounts:[config]}))
  x.secrets.set('relay-address','off')
  const orca={storage:new Map(),secrets:x.secrets,log(){},panels:{handle(){},post(){}},host:{call:async()=>{}}}
  t.after(deactivate)
  await manage(orca,Client,{sesSource:x.source,clean:async()=>{},senderName:async()=>'',resolveBot:async()=>bot,
    cli:async(type,action,id,text)=>{
      if(type==='automations')return {automations:[]}
      if(action==='chats')return {chats:[{id:'home',home:true,homeOf:'owner',lastActivityAt:1}]}
      if(action==='worker-list')return {workers:[]}
      if(action==='send'){prompt=text;return {requestId:'req'}}
      if(action==='wait')return complete
      if(action==='read')return {entries:[{role:'user',text:prompt},{role:'assistant',text:'已创建 #999'}]}
      throw Error('unexpected')
    }})
  await ws.listeners('message')[0]({body:trialBody})
  assert.equal(x.sent.length,0)
  const event={...audit,at:Date.now()}
  assert.deepEqual(await Promise.all([x.emit(event),x.emit(event)]),[true,false])
  assert.deepEqual(x.sent,[['owner',{msgtype:'markdown',markdown:{content:'【测试】项目 工单 #42 已开始处理。（模拟开发中通知，不代表实际进度）'}}]])
  assert.equal(x.secrets.get('ses-owner-progress-trial-v1'),'acknowledged')
  assert.equal(await x.emit({...release,at:Date.now()}),false)
})

test('签名建单先到只在内存暂存，独立成功且会话与请求匹配才持久绑定',async()=>{
  const x=fixture()
  const n=sesNotices(x.secrets,config,x.source)
  n.start(bot,(...args)=>x.sent.push(args))
  const register=frame=>n.inbound(frame,'chat','req',Date.now()-15000)
  assert.equal(register({...body,aibotid:undefined}),undefined)
  const confirm=register(body)
  assert.ok(await x.emit(create))
  assert.equal(await x.emit(create),false)
  assert.equal(await x.emit(snap(1)),false)
  for(const change of [{turn:'shared'},{outcome:'failed'},{requestId:'other'},{orcaSessionId:'elsewhere'}]){
    assert.equal(await confirm({...complete,orcaSessionId:'chat',...change}),false)
    assert.equal(x.secrets.size,0)
  }
  assert.ok(await confirm({...complete,orcaSessionId:'chat'}))
  assert.ok(await x.emit(snap(1,'backlog')))
  assert.ok(await x.emit(snap(2)))
  assert.deepEqual(x.sent,[['alice','项目 工单 #42 已开始处理。']])
})

test('关闭、订阅异常和通知回调挂起均不影响正常回复及原始回执',{timeout:1500},async()=>{
  const x=fixture()
  assert.equal(sesNotices(x.secrets,config),undefined)
  for(const subscribe of [()=>{throw Error('offline')},async()=>{throw Error('offline')}]){
    const n=sesNotices(x.secrets,config,{...x.source,subscribe})
    n.start(bot,()=>assert.fail())
    assert.equal(n.inbound(body,'chat','req',Date.now()),undefined)
  }
  for(const completed of [undefined,()=>{throw Error('offline')},()=>new Promise(()=>{})]){
    let prompt,receipt
    const call=async(_,action,id,text)=>{
      if(action==='send'){prompt=text;return {requestId:'req'}}
      if(action==='wait')return {...complete,orcaSessionId:'chat'}
      if(action==='read')return {entries:[{role:'user',text:prompt},{role:'assistant',text:'原始回复'}]}
    }
    const reply=await ask('chat','提单','群聊',call,null,id=>{receipt=id},completed)
    assert.equal(receipt,'req')
    assert.equal(reply,'原始回复')
  }
  assert.equal(x.secrets.size,0)
})

test('独立发布公钥缺失或与建单公钥相同均禁用上线通知',async()=>{
  for(const same of [false,true]){
    const x=fixture()
    x.source.releaseKey=same?x.source.cnbKey:undefined
    x.start()
    assert.ok(await x.emit(create))
    assert.ok(await x.emit(snap(1,'done')))
    assert.equal(await x.emit(release,x.cnb),false)
    assert.equal(await x.emit(release),false)
    assert.deepEqual(x.sent,[])
  }
})

function ordinary(t){
  const now=Date.now()
  t.mock.timers.enable({apis:['Date'],now})
  const x=fixture()
  const n=sesNotices(x.secrets,config,x.source)
  const connect=()=>n.start(bot,(...args)=>x.sent.push(args))
  connect()
  const register=(request,user='alice')=>n.inbound({...body,from:{userid:user},msgid:'msg-'+request},'chat',request,now)
  const success=requestId=>({...complete,orcaSessionId:'chat',requestId})
  const issue=(request,number=42)=>({...create,at:now,request,issue:number,receiptId:'audit-'+request})
  async function progress(number=42){
    const before=x.sent.length
    for(const event of [snap(1,'backlog'),snap(2),snap(3)]){
      t.mock.timers.tick(1)
      const frame=x.envelope({...event,at:Date.now(),issue:number})
      assert.equal(await x.raw(frame),true)
      assert.equal(await x.raw(frame),false)
      assert.equal(x.sent.length,before+Number(event.revision>1))
    }
  }
  return {...x,n,register,success,issue,progress,connect}
}

test('128 条普通聊天完成后仍可接单，晚到回执只绑定原请求，缓存有界',async t=>{
  const x=ordinary(t)
  for(let i=0;i<128;i++){
    const id='chat-'+i
    assert.ok(await x.register(id,'u'+i)(x.success(id)))
  }
  const confirm=x.register('ticket')
  assert.equal(typeof confirm,'function')
  assert.equal(x.register('chat-127','other'),undefined)
  assert.ok(await confirm(x.success('ticket')))
  assert.equal(await x.emit(x.issue('chat-0',40)),false)
  assert.ok(await x.emit(x.issue('chat-127',41)))
  assert.ok(await x.emit(x.issue('ticket')))
  await x.progress(41)
  await x.progress()
  assert.deepEqual(x.sent,[['u127','项目 工单 #41 已开始处理。'],['alice','项目 工单 #42 已开始处理。']])
})

test('及时验签后等待 301 秒仍可绑定，重放、错会话和共享轮次不能绑定',async t=>{
  const x=ordinary(t)
  const confirm=x.register('ticket')
  const frame=x.envelope(x.issue('ticket'))
  assert.ok(await x.raw(frame))
  for(let i=0;i<130;i++){
    const id='unrelated-'+i
    assert.ok(await x.register(id,'other')(x.success(id)))
  }
  t.mock.timers.tick(301000)
  assert.equal(await x.raw(frame),false)
  const result=x.success('ticket')
  assert.equal(await confirm({...result,orcaSessionId:'wrong'}),false)
  assert.equal(await confirm({...result,turn:'shared'}),false)
  assert.equal(x.secrets.size,0)
  assert.equal(await confirm(result),true)
  assert.equal(await confirm(result),false)
  assert.equal(await x.raw(frame),false)
  await x.progress()
  assert.deepEqual(x.sent,[['alice','项目 工单 #42 已开始处理。']])
})

test('首次超五分钟、断线前暂存及请求超过十五分钟均不能绑定',async t=>{
  const x=ordinary(t)
  const early=x.register('early')
  assert.ok(await x.emit(x.issue('early')))
  await x.register('late')(x.success('late'))
  x.n.stop()
  x.connect()
  assert.equal(await early(x.success('early')),false)
  assert.equal(await x.emit(x.issue('late')),false)
  const expired=x.register('expired')
  assert.ok(await x.emit(x.issue('expired')))
  await x.register('stale')(x.success('stale'))
  t.mock.timers.tick(301000)
  assert.equal(await x.emit(x.issue('stale')),false)
  t.mock.timers.tick(600000)
  assert.equal(await expired(x.success('expired')),false)
  assert.equal(x.secrets.size,0)
  assert.deepEqual(x.sent,[])
})

test('四群并发提单，建单与完成回执乱序、快照重复时每单只私发原提问人',async t=>{
  const at=Date.now()
  t.mock.timers.enable({apis:['Date'],now:at})
  const x=fixture()
  const n=sesNotices(x.secrets,config,x.source)
  n.start(bot,(...args)=>x.sent.push(args))
  t.after(n.stop)
  const jobs=Array.from({length:48},(_,i)=>{
    const group='group'+(i%4), session='chat'+(i%4), request='req'+i
    const user='u'+i, issue=100+i
    const confirm=n.inbound({...body,chatid:group,msgid:'m'+i,from:{userid:user}},session,request,at)
    const audit=()=>x.emit({...create,issue,session,request,receiptId:'receipt'+i,at:Date.now()})
    const done=()=>confirm({...complete,orcaSessionId:session,requestId:request})
    return {user,issue,first:i%2?audit:done,last:i%2?done:audit}
  })
  await Promise.all(jobs.map(async j=>assert.ok(await j.first())))
  t.mock.timers.tick(301000)
  await Promise.all(jobs.reverse().map(async j=>assert.ok(await j.last())))
  for(const event of [snap(1,'todo'),snap(2),snap(3)]){
    t.mock.timers.tick(1)
    await Promise.all(jobs.map(async j=>{
      const frame=x.envelope({...event,issue:j.issue,at:Date.now()})
      assert.deepEqual(await Promise.all([x.raw(frame),x.raw(frame)]),[true,false])
    }))
  }
  assert.deepEqual(x.sent.sort(),jobs.map(j=>[j.user,'项目 工单 #'+j.issue+' 已开始处理。']).sort())
})
