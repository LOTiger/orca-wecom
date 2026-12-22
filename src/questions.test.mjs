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

test('引用原卡片可续接，旧卡片的序号不能选中新题，排队时过期不再提交',async t=>{
  const p=asyncPage(),f=setup(t,async()=>p),qa=f.make()
  await qa.start()
  const quote={text:{content:'甲，请确认：\n'+f.sent[0].replaceAll('**','')}}
  const reply=()=>qa.intercept(room,'me','@机器人 1',quote)
  const input=await reply()
  assert.match(input.message,/SaaS$/)
  assert.equal(await input.stillCurrent(),true)
  p.items[1].body.blocks[0].input.questions[0].options.reverse()
  await qa.finish(f.storage.get('reply-test-1'),'')
  assert.match((await reply()).reply,/最新提问/)
  assert.equal(await input.stillCurrent(),false)
  await input.consumed()
  const valid=await qa.intercept(room,'me','1',{text:{content:f.sent.at(-1)}})
  assert.match(valid.message,/内部$/)
  const entry=[...f.storage.values()].find(x=>x.sent)
  entry.until=Date.now()-1
  assert.equal(await valid.stillCurrent(),false)
  assert.match((await reply()).reply,/最新提问/)
  assert.equal(qa.held(room.key,'','other'),false)
})

test('群内先发文字再引用回复 1，前条已回复时不重新派发',{timeout:9000},async t=>{
  const account={botId:'bot',bot:'test',id:'wx',user:'owner',session:'home',deliveryId:'d'}
  const storage=new Map()
  const orca={storage,secrets:new Map([['connection',JSON.stringify({version:2,accounts:[account]})],['relay-address','off']]),
    panels:{handle(){},post(){}},host:{call:async()=>{}},log(){}}
  const chats=[{id:'home',home:true,homeOf:'owner'}],tasks=[],sent=[]
  const slow=Promise.withResolvers(),started=Promise.withResolvers(),shown=Promise.withResolvers(),queued=Promise.withResolvers()
  let ws
  class Client extends EventEmitter{
    apiClient={httpClient:{defaults:{}}}
    connect(){ws=this;this.isConnected=true;this.emit('authenticated')}
    disconnect(){this.isConnected=false;this.emit('disconnected')}
    async replyStream(frame,id,text,end){
      if(end)sent.push([frame.body.msgid,text])
      else if(frame.body.msgid==='3')queued.resolve()
    }
    async sendMessage(target,body){shown.resolve(body.markdown.content)}
  }
  t.after(()=>{slow.resolve();deactivate()})
  await manage(orca,Client,{clean:async()=>{},senderName:async()=> '甲',
    readQuestions:async session=>{
      if(!tasks.length)return {items:[]}
      const p=asyncPage()
      p.sessionId=session
      p.items[0]=user(tasks[0].text)
      if(tasks.length>1)p.items.push(user(tasks[1].text))
      return p
    },
    resolveBot:async()=>({id:'bot',name:'test',workspace:'w'}),cli:async(type,action,...args)=>{
      if(type==='automations')return {automations:[]}
      if(action==='chats')return {chats}
      if(action==='launch'){
        chats.push({id:'session'})
        return {outcome:{kind:'structured',sessionId:'session'},worktreeId:'w'}
      }
      if(action==='rename')return {}
      if(action==='worker-list')return {workers:[]}
      if(action==='send'){
        tasks.push({text:args[1],reply:'回复'+tasks.length})
        started.resolve()
        return {requestId:String(tasks.length)}
      }
      if(action==='wait'){
        if(args[0]==='1')await slow.promise
        return {status:'done',turn:'own',outcome:'success'}
      }
      if(action==='read')return {entries:tasks.flatMap(x=>[{role:'user',text:x.text},{role:'assistant',text:x.reply}])}
      throw Error('unexpected command')
    }})
  const receive=(msgid,content,quote)=>ws.listeners('message')[0]({body:{chattype:'group',chatid:'group',msgid,
    msgtype:'text',from:{userid:'me'},text:{content},quote}})
  const first=receive('1','选择环境')
  await started.promise
  const second=receive('2','用 SaaS')
  const card=await shown.promise
  const third=receive('3','@test 1',{text:{content:card}})
  await queued.promise
  slow.resolve()
  await Promise.all([first,second,third])
  assert.equal(tasks.length,2)
  assert.deepEqual(sent.map(x=>x[0]),['1','2','3'])
  assert.match(sent.at(-1)[1],/上一条消息已有回复/)
})
