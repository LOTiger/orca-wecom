import {test} from 'node:test'
import assert from 'node:assert/strict'
import {start} from './fixture.mjs'
import {relay} from '../src/relay.mjs'
import {setTimeout as delay} from 'node:timers/promises'

for(const mode of ['幕后','自然讨论','公开讨论','普通接力','定时主持','旧版发言人','手动主持','追问','同时点名'])test(mode+'日会闭环', {timeout:8000},async t=>{
  const scheduled=mode==='定时主持'||mode==='旧版发言人'
  const managed=scheduled||mode==='手动主持'
  const questions=[]
  const address=await start(t)
  const {cooperation,discussion}=await import('../src/cooperation.mjs')
  const {route}=await import('../src/conversations.mjs')
  const replies=[],logs=[],bots=[],records=[]
  const group='meeting'
  const room=route('bot',{chattype:'group',chatid:group})
  const occupied=new Map()
  if(scheduled)occupied.set(room.key,Promise.resolve())
  for(const [name,answer] of [['助手甲','会议总结。'],['助手乙','先合并重复需求。\n@助手丙 请补充并请助手甲总结'],['助手丙','按紧急程度分类。\n@助手甲 请总结']]){
    const storage=new Map([['chat-B-'+room.key,'s']])
    const c=cooperation({journal:{includes:()=>true,record:(id,r)=>records.push(r)},orca:{storage,log:x=>logs.push(x)},cfg:{name,address},
      config:{id:'bot',botId:'B',bot:name,user:'owner',deliveryId:'d'},
      retryDelays:[80,120],queues:name==='助手乙'?occupied:new Map(),delivery:{targetFor:async()=>group},alive:()=>true,
      connect:(cfg,receive,status)=>relay(cfg,async(data,ack)=>{
        if(mode==='旧版发言人'&&name==='助手乙')delete data.moderated
        return receive(data,ack)
      },status),
      ask:async(s,q)=>{
        questions.push([name,q])
        if(mode==='追问')return ['@助手甲 请补充需求','@助手乙 进度呢？','@助手甲 计划明天交付','@助手乙 进度呢？'][questions.length-1]
        if(mode==='同时点名'||mode==='公开讨论')return '收到'
        return managed?answer.split('\n')[0]:answer
      },send:async(g,text)=>replies.push([name,g,text]),notify:()=>{}})
    bots.push(c)
    t.after(()=>c.stop())
  }
  for(let i=0;i<80&&logs.filter(x=>x.includes('登记')).length<3;i++)await delay(40)
  await delay(150)
  if(mode==='公开讨论'){
    const input='@助手甲 让大家在群里分别发表意见'
    const plan=await bots[0].plan({room,session:'s',msgid:'public',intent:discussion(input,'助手甲'),sendNotice:assert.fail})
    await plan.afterSend('现在开始，请大家发言')
    for(let i=0;i<60&&replies.length<2;i++)await delay(20)
    assert.deepEqual(replies.map(r=>r[0]).sort(),['助手乙','助手丙'].sort())
    return
  }
  if(mode==='幕后'||mode==='自然讨论'){
    const summary=await bots[0].command({room,session:'s',msgid:'private',input:mode==='幕后'?'@助手甲 /幕后 需要核实哪些事项？':'@助手甲 组织大家讨论一下需要核实哪些事项？',sendNotice:assert.fail})
    assert.equal(summary,'会议总结。')
    assert.equal(replies.length,0)
    assert.equal(questions.at(-1)[0],'助手甲')
    assert.match(questions.at(-1)[1],/先合并重复需求/)
    assert.match(questions.at(-1)[1],/按紧急程度分类/)
    assert.equal(records.filter(x=>x.tag==='幕后发言 · 未发群').length,2)
    return
  }
  if(scheduled){
    const {reminderDelivery}=await import('../src/reminders.mjs')
    const orca={storage:new Map(),secrets:new Map(),log:x=>{
      logs.push(x)
    }}
    const job={id:'j',name:'企微提醒 · 日会',createdAt:Date.now(),bot:{botId:'B',chat:{sessionId:'s'},resultsTo:'chat'}}
    const run={automationId:'j',id:'r',chatSessionId:'s',trigger:'scheduled',status:'completed',createdAt:Date.now(),
      outputSnapshot:{content:'📢 **项目日会**\n\n今天汇总日报。\n\n@助手乙 请汇报，随后请 助手丙 补充，最后回传助手甲汇总。'}}
    const openings=[]
    const cli=async(_,action)=>action==='list'?{automations:[job]}:{runs:[run]}
    const delivery=reminderDelivery(orca,cli,{id:'B'},{deliveryId:'d',deliverySince:0},
      async(g,text)=>{openings.push([g,text])},(...args)=>bots[0].scheduled(...args,assert.fail))
    t.after(delivery.stop)
    await delivery.bind('s',group)
    const start=delivery.start()
    for(let i=0;i<80&&!logs.some(x=>x.endsWith('busy'));i++)await delay(5)
    for(let i=0;i<60&&!replies.length;i++)await delay(5)
    assert.equal(replies[0]?.[0],'助手丙','第一位忙碌时另一位应先完成')
    occupied.clear()
    await start
    await delivery.poll()
    assert.equal(openings.length,1)
    assert.ok(logs.some(x=>x.endsWith('busy')))
  }else{
    const plan=await bots[0].plan({room,user:'member',history:['群成员提问：线索 #425，评审 https://example.org/425','引用资料：请核实排期'],session:'s',msgid:'meeting-1',sendNotice:assert.fail})
    if(mode==='追问'||mode==='同时点名'){
      await plan.afterSend(mode==='追问'?'请问 @助手乙 有什么问题？':'@助手乙 看下需求，@助手丙 说下进度。')
      const expected=mode==='追问'?['助手乙','助手甲','助手乙','助手甲']:['助手乙','助手丙']
      for(let i=0;i<100&&replies.length<expected.length;i++)await delay(30)
      await delay(150)
      assert.deepEqual(replies.map(x=>x[0]),expected)
      assert.deepEqual(questions.map(x=>x[0]),expected)
      if(mode==='追问')assert.ok(logs.some(x=>x.endsWith('duplicate')))
      return
    }
    await plan.afterSend(managed?'@助手乙 日会开始，请汇报。随后请在最后单独一行点名 助手丙，请它补充开发进度，再点名助手甲汇总。':'@助手乙 日会开始，请发言并邀请下一位')
  }
  for(let i=0;i<80&&(managed?!logs.includes('日会主持汇总已送达'):logs.filter(x=>x.endsWith('done')).length<3);i++)await delay(40)
  if(!scheduled){
    assert.match(questions[1][1],/https:\/\/example.org\/425/)
    assert.match(questions[1][1],/引用资料：请核实排期/)
  }else assert.match(questions[1][1],/今天汇总日报/)
  if(!managed)assert.match(questions[1][1],/助手乙：先合并重复需求/)
  if(!managed)assert.match(questions[2][1],/助手乙：先合并重复需求/)
  if(managed){
    assert.equal(logs.filter(x=>x==='日会主持汇总已送达').length,1)
    assert.match(questions[2][1],/按紧急程度分类/)
    assert.match(questions[2][1],mode==='旧版发言人'?/未回传正文/:/先合并重复需求/)
    assert.deepEqual(logs.filter(x=>x.endsWith('accepted')).sort(),['同群点名 · 助手甲 → 助手乙 · accepted','同群点名 · 助手甲 → 助手丙 · accepted'].sort())
  }
  assert.equal(replies.length,3)
  assert.deepEqual(replies[2].slice(0,2),['助手甲',group])
  assert.deepEqual(replies.slice(0,2).map(x=>x.slice(0,2)).sort(),[['助手乙',group],['助手丙',group]].sort())
  assert.equal(logs.filter(x=>x.endsWith('done')).length,managed?2:3)
})
