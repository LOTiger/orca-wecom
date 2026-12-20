import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm,writeFile} from 'node:fs/promises'
import {setTimeout as pause} from 'node:timers/promises'
import {localSource,argumentsFor} from './ses-local.mjs'
import {query} from './ses-client.mjs'
import {sesNotices} from './ses-notices.mjs'
import {repo,snapshot,closureSummary} from './ses-cnb.mjs'

const args=['--repo',repo,'--title','test','--body','test','--labels','status/backlog','-v']
test('新建入口限制仓库和操作，禁用替换请求体或传入本机路径',()=>{
  for(const extra of [['--data','{}'],['--repo','other'],['--body-file','path'],['--number','42'],['--token','anything']])
    assert.throws(()=>argumentsFor([...args,...extra]))
  assert.deepEqual(argumentsFor(args),['issues','create-issue','--repo',repo,'-v','--title=test','--body=test','--labels=status/backlog'])
})
test('真实本地套接字，模拟建单，分离群提单人，关单优先于遗留标签，升级不补发，完成只通知一次',async t=>{
  const dir=await mkdtemp('/tmp/ses-orca-')
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const bot={id:'bot',name:'工单助手'}
  const config={bot:bot.name,botId:bot.id,id:'wx',deliveryId:'d',user:'owner'}
  const sent=[],secrets=new Map()
  let writes=0,rev=10
  const closed=new Set([4])
  const statuses=new Map()
  const data=id=>({number:String(id),state:'open',labels:[{name:'status/'+statuses.get(id)}],updated_at:new Date(100000+rev*1000).toISOString()})
  await writeFile(dir+'/bot','other')
  assert.equal(await localSource(config,()=>{},{dir}),undefined)
  await writeFile(dir+'/bot',bot.id)
  const source=await localSource(config,()=>{},{dir,
    write:async()=>{statuses.set(++writes,'backlog');return {status:201,data:data(writes)}},
    read:async id=>snapshot(id,{status:200,data:{...data(id),
      ...(closed.has(id)?{state:'closed',state_reason:'completed'}:{})}},true)})
  const n=sesNotices(secrets,config,source)
  t.after(()=>n.stop())
  const start=async()=>{
    n.start(bot,async(user,text,group,current,direct)=>{sent.push([direct?group.chatid:user,text]);return {errcode:0}})
    for(let i=0;i<100;i++){
      if(source.prepare('查进度','s'))assert.fail()
      const probe=source.prepare('提单','s')
      if(probe){probe.close();return}
      await pause(5)
    }
    assert.fail('not ready')
  }
  await start()
  const check=()=>query(dir,{action:'check'})
  for(let i=1;i<=4;i++){
    const session='s'+i,request='req'+i
    const ticket=source.prepare('帮我提个工单',session)
    const confirm=n.inbound({chattype:i===2?'single':'group',chatid:'room',from:{userid:'user'+i},msgid:'m'+i,aibotid:'wx'},session,request,Date.now())
    ticket.bind(request)
    const msg={action:'create',id:ticket.hint.match(/ create ([\da-f-]+)/)[1],args,user:'wrong',issue:500}
    assert.deepEqual(await query(dir,msg),{issue:i,tracking:true})
    assert.deepEqual(await query(dir,msg),{ok:false})
    assert.equal((await check()).tracked,i-1)
    assert.equal(await confirm({requestId:request,orcaSessionId:session,turn:'own',status:'done',outcome:'success'}),true)
  }
  assert.equal(writes,4)
  const [key]=secrets.keys()
  const rows=JSON.parse(secrets.get(key))
  delete rows[4].completionSince
  secrets.set(key,JSON.stringify(rows))
  statuses.set(4,'in-review')
  n.stop()
  await start()
  rev++
  statuses.set(1,'in-progress');statuses.set(2,'done');statuses.set(3,'cancelled')
  await pause(5)
  await Promise.all([check(),check()])
  assert.equal((await check()).tracked,3)
  assert.equal(sent.length,1)
  closed.add(1);closed.add(2);closed.add(3)
  rev++
  statuses.set(1,'in-review')
  await pause(5)
  await check()
  assert.equal((await check()).tracked,0)
  assert.equal(sent.length,4)
  assert.deepEqual(sent.filter(([id])=>id==='user1'),[['user1','示例工单 #1 已开始处理。']])
  assert.deepEqual(sent.filter(([id])=>id==='room').sort(),[['room','反馈人待确认，你提交的示例工单 [#1](https://example.invalid/issues/example/project/-/issues/1) 已关单，该工单已完成关闭流程。'],['room','反馈人待确认，你提交的示例工单 [#3](https://example.invalid/issues/example/project/-/issues/3) 已关单，该工单已完成关闭流程。']])
  assert.deepEqual(sent.filter(([id])=>id==='user2'),[['user2','反馈人待确认，你提交的示例工单 [#2](https://example.invalid/issues/example/project/-/issues/2) 已关单，该工单已完成关闭流程。']])
})

test('仅明确拒绝私聊才转原群，超时、旧记录、会话改绑与断线均不转群',async()=>{
  const {issueSender}=await import('./worker.mjs')
  const rejected={headers:{req_id:'test'},errcode:846607}
  const group={session:'chat',chatid:'original'}
  for(const mode of ['ok','reject','resolve-error','timeout','unknown','missing-ack','busy','rate','single','changed','disconnected','group-error','all']){
    const calls=[]
    let connected=true
    const ws={async sendMessage(target,frame){
      calls.push([target,frame.chat_type,frame.markdown.content])
      if(frame.chat_type===2&&mode==='group-error')throw rejected
      if(mode==='ok'||frame.chat_type===2)return {errcode:0}
      if(mode==='resolve-error')return rejected
      if(mode==='timeout')throw Error('timeout')
      if(mode==='unknown')throw {errcode:846607}
      if(mode==='missing-ack')return
      if(mode==='busy')throw {...rejected,errcode:-1}
      if(mode==='rate')throw {...rejected,errcode:45009}
      throw rejected
    }}
    const send=issueSender(ws,()=>connected,async session=>{
      assert.equal(session,'chat')
      if(mode==='disconnected')connected=false
      return mode==='changed'?'other':'original'
    },()=>{})
    const user=mode==='all'?'all':'alice'
    const result=send(user,'工单 #1 已开始处理。',mode==='single'?undefined:group,()=>connected)
    if(['ok','reject','resolve-error'].includes(mode))assert.equal((await result).errcode,0)
    else await assert.rejects(result)
    const expected=[[user,1,'工单 #1 已开始处理。']]
    if(['reject','resolve-error','group-error'].includes(mode))expected.push(['original',2,'工单 #1 已开始处理。'])
    assert.deepEqual(calls,expected,mode)
  }
})

test('私聊被拒后原群只显示安全姓名或进度，不泄漏路由标识',async()=>{
  const {issueSender}=await import('./worker.mjs')
  const id='woTest_0123456789-secret'
  for(const name of ['成员甲','',id,'成员甲（'+id+'）','<@all>','woAnother_123456789','成员 abcdef12',null]){
    const messages=[]
    const ws={async sendMessage(target,frame){
      if(frame.chat_type===1)throw {headers:{req_id:'test'},errcode:846607}
      assert.equal(target,'room')
      messages.push(frame.markdown.content)
      return {errcode:0}
    }}
    const send=issueSender(ws,()=>true,async()=>'room',()=>{},async user=>{
      assert.equal(user,id)
      if(name===null)throw Error('offline')
      return name
    })
    const text='示例工单 #3771 已处理完成。'
    await send(id,text,{session:'s',chatid:'room'},()=>true)
    assert.deepEqual(messages,[(name==='成员甲'?'成员甲，你提交的 ':'')+text])
  }
})

test('外部工单已关闭时以关单为准，开放评审中不会误发',()=>{
  const parse=(state,labels,state_reason)=>snapshot(3834,{status:200,data:{
    number:'3834',state,state_reason,labels:labels.map(name=>({name})),updated_at:new Date().toISOString()
  }},true)?.status
  assert.equal(parse('open',['status/in-review']),'open')
  for(const labels of [[],['status/in-review'],['status/done'],['status/in-progress','status/backlog']]){
    assert.equal(parse('open',labels),'open')
    assert.equal(parse('closed',labels,'completed'),'closed')
    assert.equal(parse('closed',labels,'not_planned'),'closed')
  }
})

test('关单只投原群，改绑后仅私聊，群回执不明不重发',async()=>{
  const {issueSender}=await import('./worker.mjs')
  for(const mode of ['ok','changed','timeout']){
    const calls=[]
    const send=issueSender({async sendMessage(target,frame){
      calls.push([target,frame.markdown.content])
      if(mode==='timeout')throw Error('timeout')
      return {errcode:0}
    }},()=>true,async()=>mode==='changed'?'other':'room',()=>{},async()=>'成员甲')
    const result=send('alice','工单 #1 已关单。',{session:'s',chatid:'room'},()=>true,true)
    if(mode==='timeout')await assert.rejects(result)
    else await result
    assert.deepEqual(calls,[mode==='changed'?['alice','工单 #1 已关单。']:['room','成员甲，你提交的 工单 #1 已关单。']])
  }
})

test('关单解释区分合入测试分支、尚未合入、没有结论、隐藏单',()=>{
  const issue={title:'【项目协作】列表无法打开',state_reason:'completed',invisible:false}
  const summary=(body,extra)=>closureSummary({...issue,...extra},[{body}])
  assert.equal(summary('PR #123 已合入 `test`。'),'「列表无法打开」已在测试分支完成修复，预计下个版本生效')
  assert.match(summary('已修复，当前 test 尚未包含该修复。'),/尚未进入测试分支/)
  for(const text of ['计划合入 test','是否已合入 test？','尚未合入 test','待合并到 test','已合入 test，随后回滚','已关闭']){
    assert.doesNotMatch(summary(text),/下个版本|已在测试/)
  }
  assert.match(summary('已合入 test',{state_reason:'not_planned'}),/暂不安排/)
  assert.equal(summary('已合入 test',{invisible:true}),'')
  assert.doesNotMatch(summary('已合入 test，正文不外发',{title:'访问 https://example.com'}),/example|正文/)
  assert.match(summary('暂未复现'),/暂未复现|暂未说明/)
})
