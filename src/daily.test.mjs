import test from 'node:test'
import assert from 'node:assert/strict'
import {cooperation,mentions,agenda} from './cooperation.mjs'
import {route} from './conversations.mjs'
import {reminderDelivery} from './reminders.mjs'
import {binding,dailyBindings} from './daily.mjs'
import {mkdtemp,writeFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

const opening=`📣 项目日会｜请两位分别汇报今天的变化和阻塞，缺少依据的写“待确认”。
@助手B 请汇报新增需求、对应方案和历史方案完成情况，附上群内可评审的链接或摘要。
同时请 issue-bot助手 补充研发和交付进度。
> @issue-bot助手 请逐项说明已提交方案的研发阶段、延期风险和预计上线日期，并说明项目整体进度。
两位独立回复即可，由助手甲汇总四行日报。`
const peers=['助手B','issue-bot助手']
const flush=()=>new Promise(r=>setImmediate(r))
async function setup(t,online=peers){
  const config={id:'wx',botId:'B',deliveryId:'pair',user:'owner',deliverySince:1}
  const job={id:'job',bot:{botId:'B',chat:{sessionId:'s'},resultsTo:'chat'},createdAt:Date.now(),name:'企微提醒 · 日会'}
  const run={id:'round',automationId:'job',chatSessionId:'s',createdAt:Date.now(),trigger:'scheduled',status:'completed',outputSnapshot:{content:opening}}
  const room=route(config.id,{chattype:'group',chatid:'group'})
  const key=binding(job,room)
  const dir=await mkdtemp(join(tmpdir(),'daily-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const path=join(dir,'rosters.json')
  await writeFile(path,JSON.stringify({[key]:{host:'助手甲',members:[...peers,peers[0]].map(name=>({name,topic:'汇报'+name}))}}))
  const lookup=await dailyBindings(path)
  assert.equal(lookup(job,room,'助手甲').members.length,2)
  assert.equal(lookup({...job,id:'other'},room,'助手甲'),undefined)
  assert.equal(lookup(job,{key:'wrong'},'助手甲'),undefined)
  assert.equal(lookup(job,room,'other'),undefined)
  const x={run,online,offset:0,asks:[],probes:[],prompts:[],summaries:[],opens:[],logs:[],late:{}}
  const storage=new Map([['chat-B-'+room.key,'s']])
  const orca={storage,secrets:new Map(),log:v=>x.logs.push(v)}
  x.remap=()=>storage.set('chat-B-'+room.key,'wrong')
  x.boot=async()=>{
    x.stop?.()
    const c=cooperation({orca,config,cfg:{name:'助手甲'},queues:new Map(),now:()=>Date.now()+x.offset,
      delivery:{targetFor:async()=> 'group'},activeSessions:async()=>new Set(['s']),alive:()=>true,
      ask:async(s,q)=>{x.prompts.push(q);return '需求\n链接\n研发\n风险'},
      send:async(g,text)=>{x.summaries.push([g,text]);if(x.ackLost)throw Error('unknown')},
      connect:()=>({online:()=>true,stop(){},discover:async()=>x.online,ask:async(name,g,id,q,cb,trail,moderated,round,history,progress,probe)=>{
        assert.equal(g,'group');assert.equal(moderated,true);assert.equal(trail,undefined)
        assert.match(q,/不再点名/);assert.ok(!q.includes('@'))
        ;(probe?x.probes:x.asks).push(name)
        if(x.hold===name){x.late[name]=cb;return 'accepted'}
        return {status:'done',speech:name+'实报'}
      }})})
    const d=reminderDelivery(orca,async(_,action)=>action==='list'?{automations:[job]}:{runs:[run,run]},
      {id:'B'},config,async(g,text)=>x.opens.push(text),
      (s,g,id,text,roster)=>c.scheduled(s,g,id,text,assert.fail,roster),j=>lookup(j,room,'助手甲'))
    x.stop=()=>{c.stop();d.stop()}
    x.poll=async()=>{await d.poll();await flush()}
    if(x.old)storage.set("delivered-pair",{round:Date.now()})
    await d.bind('s','group')
    await d.start();await flush()
  }
  t.after(()=>x.stop?.())
  return x
}
test('今日原文引用不是邀请，普通引用及引用内的隐式点名均不联动',()=>{
  assert.deepEqual(mentions(opening,[peers[1]]),[])
  assert.deepEqual(mentions('> @助手B 请发言',peers),[])
  assert.equal(agenda({question:'汇总\n> 同时请 issue-bot助手 补充',peer:'助手B'},peers,'助手甲'),undefined)
})
for(const online of [peers,[peers[0]],[peers[1]],[]]){
  test('独立邀请及四行收尾 '+online.length+' '+online.join(','),async t=>{
    const x=await setup(t,online)
    await x.boot()
    assert.deepEqual(x.asks,online)
    x.offset=61000
    await x.poll();await x.poll()
    await x.boot()
    assert.deepEqual(x.opens,[opening])
    assert.deepEqual(x.asks,online)
    assert.equal(x.summaries.length,1)
    const [g,body]=x.summaries[0]
    assert.equal(g,'group')
    assert.equal(body.split('\n').length,4)
    assert.equal(x.prompts.length,online.length?1:0)
    for(const name of peers){
      if(online.includes(name))assert.ok(x.prompts[0].includes(name+'实报'))
      else assert.ok(body.includes(name+'（缺席）'))
    }
    assert.ok(!x.logs.some(m=>m.includes('实报')))
  })
}
test('暂缺者上线补邀，已完成者重载后不再邀请且保留正文',async t=>{
  const x=await setup(t,[peers[1]])
  await x.boot()
  x.online=peers;x.offset=30000
  await x.boot();await x.poll();await x.poll()
  assert.deepEqual(x.asks,[peers[1],peers[0]])
  assert.equal(x.summaries.length,1)
  for(const name of peers)assert.ok(x.prompts[0].includes(name+'实报'))
})
test('首位迟迟不答不阻塞第二位，重启只查回执，超时后迟到不重发',async t=>{
  const x=await setup(t)
  x.hold=peers[0]
  await x.boot()
  assert.deepEqual(x.asks,peers)
  await x.boot()
  assert.deepEqual(x.probes,[peers[0]])
  x.offset=181000
  await x.poll()
  await x.late[peers[0]]({status:'done',speech:'迟到'})
  await x.poll()
  assert.equal(x.summaries.length,1)
  assert.match(x.summaries[0][1],/助手B（未回复）/)
  assert.deepEqual(x.asks,peers)
})
test('群绑定变更后不发汇总',async t=>{
  const x=await setup(t)
  await x.boot();x.remap();await x.poll()
  assert.equal(x.summaries.length,0)
})
test('不依赖开场文本，汇总回执不明也不重复发',async t=>{
  const x=await setup(t)
  x.run.outputSnapshot.content='项目会开始';x.ackLost=true
  await x.boot();await x.poll();await x.boot();await x.poll()
  assert.deepEqual(x.asks,peers)
  assert.equal(x.summaries.length,1)
})
test('升级前已确认的旧开场没有新轮次标记，不能补邀',async t=>{
  const x=await setup(t)
  x.old=true
  await x.boot()
  await x.poll()
  assert.deepEqual([x.opens,x.asks,x.summaries],[[],[],[]])
})
