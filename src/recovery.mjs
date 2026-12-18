import {deliverables} from './outgoing.mjs'
import {digest} from './followups.mjs'

// A reconnect may leave the previous worker's wait alive in the same process.
const running=new Set()
const day=86400000

export function answerFor(entries,hash){
  const matches=entries.filter(x=>x.role==='user' && digest(x.text||'')===hash)
  if(matches.length!==1)return
  const tail=entries.slice(entries.indexOf(matches[0])+1)
  const end=tail.findIndex(x=>x.role==='user')
  return (end<0?tail:tail.slice(0,end)).findLast(x=>x.role==='assistant')?.text
}

export function recovery(orca,call,config,targetFor,send,alive,questions,stage,afterAck){
  const prefix='reply-'+config.deliveryId+'-'
  const store=orca.storage
  const recovered=new Set()
  const blocked=new Map()
  function hold(key,reason){
    if(blocked.get(key)!==reason)orca.log('答复暂停 · '+key.slice(-8)+' · '+reason)
    blocked.set(key,reason)
  }
  let timer,polling=false,online=false
  const connected=()=>online && alive()
  async function finish(key,job,target,text,first){
    if(!connected()||!text||digest(target)!==job.route ||
       await targetFor(job.session,job)!==target || !connected()){
      hold(key,'原会话或路由不可用')
      throw Error('Reply route unavailable')
    }
    let files=[]
    if(job.contact?.autoFiles&&!job.generated){
      const names=await deliverables(text,job.contact.exportId).catch(()=>[])
      // Preserve the exact order for multipart recovery without persisting filenames.
      const byHash=new Map(names.map(name=>[digest(name),name]))
      job.fileOrder??=[...byHash.keys()]
      files=job.fileOrder.map(hash=>byHash.get(hash))
    }
    if(stage&&job.contact&&job.generated===undefined){
      try{job.generated=files.length?null:await stage(job,text)||null}
      catch{orca.log('无法读取本轮生成图片');job.generated=null}
      await store.set(key,job)
    }
    const outbound=job.generated?text+'\n[[企微附件:生成图片.png]]':text
    if(!connected() || (job.contact?.boundGroup && await targetFor(job.session,job)!==target)){
      hold(key,'发送前路由已改变')
      throw Error('Disconnected')
    }
    let clean
    try{
      clean=await send(target,outbound,key,first,job.generated||job.contact?.exportId,files)
    }catch(error){
      if(error?.unconfirmed){
        job.unconfirmed=true
        hold(key,'回执不明，暂停自动重发')
        await store.set(key,job)
      }
      throw error
    }
    blocked.delete(key)
    orca.log('终态回复已获企微确认 · '+key.slice(-8))
    if(job.contact?.ownerFollow)await afterAck?.(job)
    await questions?.finish(job,text)
    // Keep the durable part receipt until the pending entry has gone.
    await store.delete(key)
    if(typeof clean==='function')await Promise.resolve().then(clean).catch(()=>{})
  }
  async function run(session,target,id,execute,first,contact){
    const key=prefix+digest(id).slice(0,32)
    if(running.has(key))throw Error('Duplicate reply')
    running.add(key)
    const job={session,route:digest(target),until:Date.now()+day,...(contact?{contact}:{})}
    try{
      if(await store.get(key))throw Error('Duplicate reply')
      const answer=await execute(async(request,prompt)=>{
        job.request=request
        job.prompt=digest(prompt)
        await store.set(key,job)
        questions?.watch(job,key)
      })
      if(!job.request)throw Error('Missing receipt')
      job.answer=digest(answer)
      await store.set(key,job)
      await finish(key,job,target,answer,first)
      return answer
    }catch(error){
      if(job.request && await store.get(key)){
        orca.log('答复待恢复 · '+key.slice(-8))
        throw Object.assign(Error('Pending reply'),{pendingReply:true,recheck:async()=>{
          await resume(key)
          if(recovered.has(key))return 'done'
          return await store.get(key)?'recovering':'unknown'
        }})
      }
      throw error
    }finally{running.delete(key)}
  }
  async function resume(key){
    if(running.has(key)||!connected())return
    running.add(key)
    try{
      const job=await store.get(key)
      if(!job)return
      if(job.until<Date.now()){
        blocked.delete(key)
        await store.delete(key)
        orca.log('过期答复已停止恢复 · '+key.slice(-8))
        return
      }
      if(job.unconfirmed)return hold(key,'回执不明，暂停自动重发')
      let target
      if(!job.contact?.boundGroup){
        target=await targetFor(job.session)
        if(!target||digest(target)!==job.route||!connected())return hold(key,'原会话或路由不可用')
      }
      const result=await call('agent','wait',job.request,'--timeout','1')
      if(!connected()||result.status==='timed_out')return
      if(result.requestId!==job.request||result.orcaSessionId!==job.session)return hold(key,'请求不匹配')
      if(result.status!=='done'||result.outcome!=='success'||result.turn!=='own'){
        if(['fenced','refused','done'].includes(result.status)){
          blocked.delete(key)
          await store.delete(key)
          orca.log('原任务未独立成功，停止恢复 · '+key.slice(-8))
        }
        return
      }
      const read=await call('agent','read','orca_session_id:'+job.session,'--limit','100')
      if(read.orcaSessionId!==job.session)return hold(key,'会话不匹配')
      const text=answerFor(read.entries,job.prompt)
      if(!text||job.answer&&job.answer!==digest(text))return hold(key,'正文不匹配')
      if(!job.answer){
        job.answer=digest(text)
        await store.set(key,job)
      }
      if(job.contact?.boundGroup){
        job.contact.confirmed=true
        target=await targetFor(job.session,job)
        if(!target||digest(target)!==job.route)return hold(key,'原会话或路由不可用')
      }
      await finish(key,job,target,text)
      if(recovered.size>=256)recovered.delete(recovered.values().next().value)
      recovered.add(key)
      orca.log('中断答复已获企微确认 · '+key.slice(-8))
    }catch(error){
      const code=Number.isInteger(error?.errcode)?' · 企微错误 '+error.errcode:''
      orca.log('答复恢复暂未完成 · '+key.slice(-8)+code)
    }
    finally{running.delete(key)}
  }
  async function poll(){
    if(!connected()||polling)return
    polling=true
    try{
      for(const key of await store.keys()){
        if(key.startsWith(prefix))await resume(key)
      }
    }catch{orca.log('读取待回复记录失败')}
    finally{polling=false}
  }
  function start(){
    online=true
    timer??=setInterval(poll,10000)
    return poll()
  }
  function stop(){online=false;clearInterval(timer);timer=undefined}
  return {run,start,stop,poll,busy:()=>running.size>0}
}
