import {test} from 'node:test'
import assert from 'node:assert/strict'
import {digest,followups,initial} from './followups.mjs'
import {ask} from './worker.mjs'

const user=text=>({role:'user',text})
const bot=text=>({role:'assistant',text})
const mail=user('──── From: STRUCTWORKER_A1 (structworker_a1) (worker_done) ────\nSubject: 内部信息\n[Payload: {"taskId":"task_1","dispatchId":"ctx_123"}]')
function setup(t) {
  const job={session:'session',prompt:digest('问题'),first:digest('正在排查'),route:digest('private'),ids:['ctx_123'],until:Date.now()+60000}
  const x={job,entries:[user('问题'),bot('正在排查')],state:'done',sent:[],target:'private',task:'task_1'}
  const orca={storage:new Map(),log(){}}
  const call=async (_,action)=>action==='read'?x:{dispatch:{id:'ctx_123',taskId:x.task,assigneeHandle:'structworker_a1'}}
  x.create=()=>{
    const f=followups(orca,call,{deliveryId:'account'},async()=>x.target,async(target,text)=>x.sent.push([target,text]))
    t.after(f.stop)
    return f
  }
  return x
}

test('首次回答后后台任务另起一轮，只回传完结后的最终答复，重启不重复',async t=>{
  const x=setup(t), f=x.create()
  await f.track(x.job)
  await f.start()
  x.entries.push(mail,bot('正在汇总'))
  x.state='working'
  await f.poll()
  assert.equal(x.sent.length,0)
  f.stop()
  x.entries.push(bot('最终结论'))
  x.state='done'
  const next=x.create()
  await next.start()
  await next.poll()
  assert.deepEqual(x.sent,[['private','最终结论']])
  assert.equal(initial(x.entries,'问题'),'正在排查')
})

test('拒绝其他任务、其他接收者、插入的新问题和超时记录',async t=>{
  for(const reason of ['task','target','new','expired','id']) {
    const x=setup(t), f=x.create()
    x.entries.push(mail,bot('结论'))
    if(reason==='task') x.task='other'
    if(reason==='target') x.target='other'
    if(reason==='new') x.entries.push(user('新问题'),bot('无关答复'))
    if(reason==='expired') x.job.until=0
    if(reason==='id') x.job.ids=['ctx_other']
    await f.track(x.job)
    await f.start()
    assert.equal(x.sent.length,0,reason)
  }
})

test('只跟踪本次发送后新建的后台任务，普通答复不启动补发',async()=>{
  for(const launched of [true,false]) {
    let prompt,job
    const call=async(_,action,...args)=>{
      if(action==='worker-list')return {workers:[{dispatchId:'old'},...(prompt && launched?[{dispatchId:'ctx_123'}]:[])]}
      if(action==='send'){prompt=args[1];return {requestId:'id'}}
      if(action==='wait')return {status:'done',outcome:'success',turn:'own'}
      if(action==='read')return {entries:[user(prompt),bot('回答')]}
    }
    assert.equal(await ask('s','消息','私聊',call,j=>{job=j}),'回答')
    assert.deepEqual(job?.ids,launched?['ctx_123']:undefined)
  }
})
