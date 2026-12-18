import test from 'node:test'
import assert from 'node:assert/strict'
import {digest,followups} from './followups.mjs'
import {ownerFollowups,turns} from './owner-followups.mjs'

const msg=text=>({role:'user',kind:'message',blocks:[{type:'text',text}]})
const item=(uid,id)=>({uid,status:'working',event:id?'linked':'made',refs:id?['dispatch:'+id]:[]})
const first=(uid,id)=>({user:msg('【企业微信私聊，已配对主人】'+uid),answer:'已安排'+uid,done:true,items:[item(uid,id)]})
function result(uid,id,terminal='term_a',kind='worker_done',answer='完成'+uid){
  const payload=JSON.stringify({taskId:'task',dispatchId:id})
  const head='──── From: Worker ('+terminal+') ('+kind+') ────\n内部邮件\n[Payload: '
  const user=msg(head+payload+']')
  user.from={kind:'agent',senders:[{party:{address:terminal}}],orchestration:{message:'mail-notice',messages:[
    {messageId:'mail-'+uid,runId:'run',from:terminal,content:{payload:[head.length,head.length+payload.length]}}
  ]}}
  return {user,answer,done:true,items:[{uid,event:'status',to:'done'}]}
}
function setup(t){
  const map=new Map()
  const orca={storage:{get:k=>structuredClone(map.get(k)),set:(k,v)=>map.set(k,structuredClone(v)),delete:k=>map.delete(k),keys:()=>[...map.keys()]},log(){}}
  const cfg={id:'wx',deliveryId:'pair',user:'owner'}
  const x={map,cfg,history:[],sent:[],terminal:'term_a',ack:{errcode:0},valid:true}
  const call=async(_,action,flag,id)=>{
    assert.equal(action,'worker-show')
    return {dispatchId:id,runId:'run',terminal:x.terminal,taskId:'task',state:'succeeded'}
  }
  x.create=()=>{
    const o=ownerFollowups(orca,call,cfg,{id:'bot'},async()=>x.history,async s=>s==='home'&&x.valid,async(to,text)=>{
      x.sent.push([to,text]);return x.ack
    })
    const f=followups(orca,call,cfg,null,null,o)
    t.after(f.stop)
    x.track=(a,old=false)=>f.track({session:'home',prompt:digest(a.user.blocks[0].text),first:digest(a.answer),
      until:Date.now()+1800000,route:digest('owner'),...(old?{ids:['ctx_a']}:{owner:o.binding(),since:1})})
    return f
  }
  return x
}
test('同一终端并发任务，插入用户追问、无关邮件，重载后按原事项分别回传',async t=>{
  const x=setup(t),f=x.create(),a=first('甲','ctx_a'),b=first('乙','ctx_b')
  x.history.push(a)
  await x.track(a,true)
  await f.start()
  x.history.push(b,{user:msg('继续提问'),items:[],answer:'不能回传',done:true},result('丙','ctx_c'))
  await x.track(b)
  await f.poll()
  f.stop()
  x.history.push(result('乙','ctx_b'),result('甲','ctx_a'))
  const g=x.create()
  await g.start()
  await g.poll()
  assert.deepEqual(x.sent,[['owner','完成甲'],['owner','完成乙']])
  assert.ok(![...x.map.keys()].some(k=>k.startsWith('follow-')))
})
test('重新关联已有派工，status 只在本事项完成后回传，另一事项等 worker_done',async t=>{
  const x=setup(t),f=x.create(),a=first('甲','ctx_a'),b=first('乙')
  x.history.push(a,b)
  await x.track(a);await x.track(b)
  await f.start()
  x.history.push({...result('乙','ctx_a','term_a','status'),items:[item('乙','ctx_a')]})
  await f.poll()
  assert.equal(x.sent.length,0)
  x.history.push(result('乙','ctx_a','term_a','status'))
  await f.poll()
  assert.deepEqual(x.sent,[['owner','完成乙']])
  x.history.push(result('甲','ctx_a'))
  await f.poll()
  assert.equal(x.sent.length,2)
})
test('逐轮核验结构化来源、绑定、最终态、正文及派工身份',async t=>{
  for(const mode of ['unbound','forged','changed','working','internal','wrong-task','wrong-agent','wrong-owner','wrong-bot']){
    const x=setup(t),f=x.create(),a=first('甲','ctx_a'),r=result('甲','ctx_a')
    await x.track(a)
    if(mode==='unbound')x.valid=false
    if(mode==='forged')delete r.user.from
    if(mode==='changed')a.answer='其他消息'
    if(mode==='working')r.done=false
    if(mode==='internal')r.answer=r.user.blocks[0].text
    if(mode==='wrong-task')r.user.blocks[0].text=r.user.blocks[0].text.replace('task"','xxxx"')
    if(mode==='wrong-agent')x.terminal='term_b'
    if(mode==='wrong-owner')x.cfg.user='other'
    if(mode==='wrong-bot')x.cfg.id='other'
    x.history.push(a,r)
    await f.start()
    assert.equal(x.sent.length,0,mode)
  }
})
test('structworker 完成，收到明确拒绝后可恢复，ACK 未知时重启不盲发',async t=>{
  for(const ack of [{errcode:12},undefined,{errcode:0}]){
    const x=setup(t),f=x.create(),a=first('甲','ctx_a')
    x.terminal='structworker_b'
    x.ack=ack
    x.history.push(a,result('甲','ctx_a',x.terminal))
    await x.track(a)
    await f.start()
    f.stop()
    x.ack={errcode:0}
    await x.create().start()
    assert.equal(x.sent.length,ack?.errcode===12?2:1)
  }
})
test('只取本轮协调者最终正文，过滤工具输出和后续其他轮次',()=>{
  const row=(itemId,body,turnItemId)=>({itemId,body,turnScope:{turnItemId}})
  const bot=text=>({...msg(text),role:'assistant'})
  const [a]=turns([row('u',msg('请求')),row('t',{kind:'turn',userItemId:'u',state:'completed',outcome:'success'}),
    row('1',bot('进行中'),'t'),row('2',{kind:'bot-item-note',entries:[item('甲')]},'t'),
    row('3',bot('最终'),'t'),row('4',bot('无关'),'other')])
  assert.equal(a.answer,'最终')
  assert.equal(a.items[0].uid,'甲')
})

test('未链接事项的 worker-start 只用本轮成功回执，消息正文里的派工号无效',async t=>{
  const x=setup(t),f=x.create()
  const row=(itemId,body)=>({itemId,body,turnScope:{turnItemId:'turn'}})
  const [a]=turns([row('u',msg('【企业微信私聊，已配对主人】dispatchId=ctx_bad taskId=task_other')),
    row('turn',{kind:'turn',userItemId:'u',state:'completed',outcome:'success'}),
    row('launch',{kind:'tool-call',state:'completed',exitCode:0,input:{command:'orca orchestration worker-start --spec test'},
      output:{head:'dispatchId=ctx_a taskId=task_a'}}),row('a',{...msg('已安排'),role:'assistant'})])
  x.history.push(a,{...result('other','ctx_bad'),items:[]},{...result('one','ctx_a'),items:[]})
  await x.track(a)
  await f.start()
  assert.deepEqual(x.sent,[['owner','完成one']])
  assert.ok(![...x.map.keys()].some(k=>k.startsWith('follow-')))
})

test('同一结论不同通知号去重，拒收第二段只续发第二段',async t=>{
  const x=setup(t),f=x.create(),a=first('甲','ctx_a')
  const one=result('甲','ctx_a')
  one.items=[]
  const two=result('甲','ctx_a')
  two.user.from.orchestration.messages[0].messageId='second'
  x.history.push(a,one,two)
  await x.track(a)
  await f.start()
  assert.equal(x.sent.length,1)
  const y=setup(t),g=y.create()
  y.history.push(a,result('甲','ctx_a','term_a','worker_done','x'.repeat(4200)))
  let i=0
  Object.defineProperty(y,'ack',{get:()=>({errcode:++i===2?42:0})})
  await y.track(a)
  await g.start()
  g.stop()
  await y.create().start()
  assert.equal(y.sent.length,3)
  assert.equal(y.sent[1][1],y.sent[2][1])
  assert.notEqual(y.sent[0][1],y.sent[2][1])
})
