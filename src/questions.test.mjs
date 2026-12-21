import {test} from 'node:test'
import assert from 'node:assert/strict'
import {digest} from './followups.mjs'
import {currentCard,formatCard,parseAnswers,questions} from './questions.mjs'
import {EventEmitter} from 'node:events'
import {manage,deactivate} from './worker.mjs'

const user=text=>({body:{kind:'message',role:'user',blocks:[{type:'text',text}]}})
const options=[{id:'a',label:'SaaS'},{id:'b',label:'内部'}]
const page=(prompt='original')=>({sessionId:'session',epoch:'epoch',fence:2,actionablePromptIds:['one'],items:[
  user(prompt),{itemId:'one',revision:3,body:{kind:'question',question:'使用哪个环境？',options,resolution:{state:'pending'}}}
]})
const asyncPage=()=>({...page(),items:[user('original'),{itemId:'two',body:{kind:'message',role:'assistant',blocks:[{
  type:'tool-call',name:'request_user_input_async',callId:'q',input:{questions:[{title:'使用哪个环境？',options:['SaaS','内部']}]}
}]}}]})
const room={group:true,target:'group',key:'room'}
function setup(t,read){
  const job={session:'session',prompt:digest('original'),route:digest('group'),contact:{user:digest('me'),room:room.key,group:true},until:Date.now()+60000}
  const storage=new Map([['reply-test-1',job]])
  const sent=[],answers=[]
  const make=()=>{
    const qa=questions({storage,log(){}},{deliveryId:'test'},async()=>'group',async(_,text)=>{sent.push(text)},()=>true,read,async()=>{answers.push(true)})
    t.after(qa.stop)
    return qa
  }
  return {sent,answers,make,storage}
}
test('阻塞提问重启不重复，原群原发送者被引导在 Orca 回答原生问题',async t=>{
  const f=setup(t,async()=>page())
  const first=f.make()
  await first.start()
  first.stop()
  const qa=f.make()
  await qa.start()
  assert.equal(f.sent.length,1)
  assert.match(f.sent[0],/2. 内部/)
  assert.match((await qa.intercept(room,'other','2')).reply,/原提问人/)
  assert.equal(await qa.intercept({...room,key:'another'},'me','2'),undefined)
  assert.match((await qa.intercept(room,'me','3')).reply,/没有匹配/)
  assert.equal(f.answers.length,0)
  const nativeReply=await qa.intercept(room,'me','@助手甲 2')
  assert.match(nativeReply.reply,/Orca 窗口/)
  assert.equal(f.answers.length,0)
})
test('异步提问按 Orca 原生引用格式续答，支持文字和编号',async t=>{
  const f=setup(t,asyncPage),qa=f.make()
  await qa.start()
  const result=await qa.intercept(room,'me','2')
  assert.match(result.message,/> 使用哪个环境？\n\n内部$/)
  assert.equal(result.session,'session')
  assert.equal(f.answers.length,0)
  await result.consumed()
  assert.equal(await qa.intercept(room,'me','2'),undefined)
  const c=currentCard(asyncPage(),digest('original'))
  assert.match(parseAnswers(c,'其他环境').quote,/其他环境/)
})
test('忽略审批、已回答问题、同会话后续用户消息，拒绝过期卡片',async t=>{
  for(const mode of ['approval','resolved','stale','later']){
    const p=page()
    if(mode==='approval')p.items[1].body.kind='approval'
    if(mode==='resolved')p.items[1].body.resolution.state='resolved'
    if(mode==='stale')p.actionablePromptIds=[]
    if(mode==='later')p.items.push(user('different'))
    assert.equal(currentCard(p,digest('original')),undefined)
  }
  const p=page(),f=setup(t,async()=>p),qa=f.make()
  await qa.start()
  p.items[1].revision++
  assert.match((await qa.intercept(room,'me','1')).reply,/变化/)
  assert.equal(f.answers.length,0)
})
test('多题逐行作答，多选和补充文字',()=>{
  const card={qs:[{id:'q1',question:'选择多个',options,multiSelect:true},{id:'q2',question:'时间',options:[],freeTextQuestionId:'q2'}]}
  assert.match(formatCard(card,true),/每题一行/)
  assert.deepEqual(parseAnswers(card,'1，2\n上午十点').answers,[{questionId:'q1',optionIds:['a','b']},{questionId:'q2',optionIds:[],other:'上午十点'}])
  assert.equal(parseAnswers(card,'1'),undefined)
})
test('Orca 已回答或进入另一轮后，排队中的异步答案不会串到新任务',async t=>{
  const p=asyncPage(),f=setup(t,async()=>p),qa=f.make()
  await qa.start()
  const input=await qa.intercept(room,'me','1')
  assert.equal(await input.stillCurrent(),true)
  p.items.push(user('answered in Orca'))
  assert.equal(await input.stillCurrent(),false)
  assert.match((await qa.intercept(room,'me','1')).reply,/变化/)
})
test('子任务和普通文字伪造的工具名不能发起提问',()=>{
  const p=asyncPage()
  p.items[1].agentId='child'
  p.items.push({body:{kind:'message',role:'assistant',blocks:[{type:'text',text:'request_user_input_async'}]}})
  assert.equal(currentCard(p,digest('original')),undefined)
})

test('同群两人同时等待确认，重启后引导在 Orca 回答原生问题',async t=>{
  const storage=new Map(),answers=[],sent=[]
  const cfg={deliveryId:'multi'}
  const create=()=>questions({storage,log(){}},cfg,async()=>'group',async(_,text)=>{sent.push(text)},()=>true,
    async session=>({...page(session),sessionId:session}),async(card,a)=>answers.push([card.sessionId,a[0].optionIds[0]]),
    c=>c.user===digest('A')?'甲':'乙')
  const qa=create()
  t.after(qa.stop)
  await qa.start()
  const job=(session,slot)=>({session,prompt:digest(session),route:digest('group'),until:Date.now()+60000,
    contact:{room:room.key,user:digest(session),group:true,slot}})
  await Promise.all([qa.finish(job('A','')),qa.finish(job('B','member1'))])
  assert.equal(sent.length,2)
  assert.ok(sent.some(s=>s.startsWith('甲，')))
  assert.ok(sent.some(s=>s.startsWith('乙，')))
  qa.stop()
  const next=create()
  t.after(next.stop)
  await next.start()
  assert.ok(next.held(room.key,'',digest('C')))
  assert.ok(next.held(room.key,'member1',digest('A')))
  assert.equal(await next.intercept(room,'C','帮我提个工单'),undefined)
  assert.match((await next.intercept(room,'C','2')).reply,/原提问人/)
  const replies=await Promise.all(['A','B'].map(id=>next.intercept(room,id,'2')))
  assert.ok(replies.every(r=>/Orca 窗口/.test(r.reply)))
  assert.deepEqual(answers,[])
  assert.equal(next.held(room.key,'',digest('C')),true)
  assert.equal(next.held(room.key,'member1',digest('A')),true)
})
