import test from 'node:test'
import assert from 'node:assert/strict'
import {reminderDelivery,schedulingHint} from './reminders.mjs'

function setup(t) {
  const by = Date.now()-1000
  const job = {id:'a',name:'企微提醒 · 喝水',createdAt:by-5000,prompt:'喝水',once:{by},
    bot:{botId:'bot',chat:{sessionId:'home'},resultsTo:'chat'}}
  const run = {id:'r',automationId:'a',chatSessionId:'home',trigger:'scheduled',
    createdAt:by,status:'completed',outputSnapshot:{content:'喝水'}}
  const data = {jobs:[job],runs:[run],entries:[],sent:[]}
  const orca = {storage:new Map(),secrets:new Map(),log(){}}
  async function cli(_,action) {
    if (action==='list') return {automations:data.jobs}
    if (action==='runs') return {runs:data.runs.slice()}
    if (action==='read') return {entries:data.entries,state:'done'}
    throw Error(action)
  }
  data.create = () => {
    const d = reminderDelivery(orca,cli,{id:'bot'},{deliveryId:'pair',deliverySince:by-9000},
      (target,text)=>data.sent.push([target,text]))
    t.after(d.stop)
    return d
  }
  return data
}

test('普通聊天不加说明，提醒沿用原会话',()=>{
  assert.equal(schedulingHint('你好','abc'),'')
  assert.match(schedulingHint('三分钟后提醒我喝水','abc'),/--runs-in chat:abc/)
})
test('主人私聊送达一次，恢复连接后不重复',async t=>{
  const x=setup(t), d=x.create()
  await d.bind('home','owner')
  await d.start()
  await d.poll()
  d.stop()
  await x.create().start()
  assert.deepEqual(x.sent,[['owner','喝水']])
})
test('群聊周期任务仅回原群，过滤其他任务及手动运行',async t=>{
  const x=setup(t), d=x.create()
  await d.bind('home','owner')
  await d.bind('chat','group')
  const j=x.jobs[0]
  delete j.once
  j.bot.chat.sessionId='chat'
  const r=x.runs[0]
  x.runs.push({...r,id:'manual',chatSessionId:'chat',trigger:'manual'})
  await d.start()
  assert.deepEqual(x.sent,[])
  x.runs.push({...r,id:'second',chatSessionId:'chat'})
  j.name='其他任务'
  await d.poll()
  assert.deepEqual(x.sent,[])
  j.name='企微提醒 · 每天'
  await d.poll()
  await d.poll()
  assert.deepEqual(x.sent,[['group','喝水']])
})
test('一次性记录消失时核对原提示和时间，跳过后续对话',async t=>{
  const x=setup(t), d=x.create()
  await d.bind('home','owner')
  x.runs=[]
  await d.start()
  d.stop()
  const by=new Date(x.jobs.pop().once.by).toISOString()
  const suffix='\n\n[Orca: it is '+by+', the time you were asked to act at. This is the only run.]'
  x.entries=[{role:'user',text:'别的任务'+suffix},{role:'assistant',text:'无关内容'}]
  const next=x.create()
  await next.start()
  assert.deepEqual(x.sent,[])
  x.entries.unshift({role:'user',text:'喝水'+suffix},{role:'assistant',text:'喝水'})
  await next.poll()
  assert.deepEqual(x.sent,[['owner','喝水']])
})
