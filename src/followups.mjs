import {createHash} from 'node:crypto'

export const digest = text => createHash('sha256').update(text).digest('hex')
export async function workers(call) {
  try {
    const {workers} = await call('orchestration','worker-list','--limit','100')
    return workers.map(w=>w.dispatchId)
  } catch { return [] }
}

// Orca represents a background worker's return as a new user turn.
// Match only native mail for a dispatch opened during this request.
function mail(text) {
  const from = /^──── From: [^\n]+ \((structworker_[\da-f-]+)\) \(worker_done\) ────\n/i.exec(text)
  const payload = /^\[Payload: (\{.*\})\]$/m.exec(text)
  if (!from || !payload) return
  try {
    const {dispatchId,taskId}=JSON.parse(payload[1])
    if (/^ctx_[a-z0-9]+$/i.test(dispatchId)) return {dispatchId,taskId,handle:from[1]}
  } catch {}
}

export function initial(entries,prompt) {
  const pos=entries.findLastIndex(e=>e.role==='user' && e.text===prompt)
  if (pos<0) throw Error('Conversation changed')
  const tail=entries.slice(pos+1)
  const next=tail.findIndex(e=>e.role==='user')
  if (next>=0 && !mail(tail[next].text)) throw Error('Conversation changed')
  const reply=(next<0?tail:tail.slice(0,next)).findLast(e=>e.role==='assistant')?.text
  if (!reply) throw Error('Missing reply')
  return reply
}

export async function inspect(job,call) {
  const {entries,state}=await call('agent','read','orca_session_id:'+job.session,'--limit','100')
  const pos=entries.findLastIndex(e=>e.role==='user' && digest(e.text||'')===job.prompt)
  if(pos<0) return {end:true}
  const tail=entries.slice(pos+1)
  const index=tail.findIndex(e=>e.role==='user')
  if(index<0) return {}
  const first=tail.slice(0,index).findLast(e=>e.role==='assistant')?.text
  if(!first || digest(first)!==job.first) return {end:true}
  const matched=new Set()
  let last
  for(const entry of tail.slice(index)) {
    if(entry.role==='user') {
      const m=mail(entry.text)
      if(!m || !job.ids.includes(m.dispatchId)) return {end:true}
      const {dispatch:d}=await call('orchestration','worker-show','--dispatch',m.dispatchId,'--full')
      if(d?.id!==m.dispatchId || d.taskId!==m.taskId || d.assigneeHandle!==m.handle) return {end:true}
      matched.add(m.dispatchId)
      last=null
    } else if(entry.role==='assistant') last=entry.text
  }
  if(state!=='done' || !last || last===first) return {}
  if(digest(last)===job.sent) return {end:matched.size===job.ids.length}
  return {answer:last,end:matched.size===job.ids.length}
}

export function followups(orca,call,config,targetFor,send,owner) {
  const prefix='follow-'+config.deliveryId+'-'
  let timer, online=false, running=false
  const pending=new Map()
  async function track(job) {
    if(!job.owner&&!job.ids.length) return
    const key=prefix+job.prompt.slice(0,24)
    if(job.owner&&await orca.storage.get(key))return
    await orca.storage.set(key,job)
    pending.set(key,job)
  }
  async function poll() {
    if(!online || running) return
    running=true
    try {
      for(const [key,job] of pending) {
        try {
          const privateJob=job.owner||owner&&config.user&&job.route===digest(config.user)
          const result=Date.now()>job.until ? {end:true} : privateJob
            ? {end:await owner?.poll(key,job,()=>online)} : await inspect(job,call)
          if(!online) return
          if(result.answer) {
            const target=await targetFor(job.session)
            if(!online || !target || digest(target)!==job.route) continue
            const cleanParts=await send(target,result.answer,key)
            job.sent=digest(result.answer)
            orca.log('后台结论已获企微确认 · '+job.ids[0])
            await orca.storage.set(key,job)
            if(typeof cleanParts==='function') await cleanParts()
          }
          if(result.end || (job.sent && job.ids.length===1)) {
            await orca.storage.delete(key)
            pending.delete(key)
          }
        } catch {orca.log('后台结果暂未送达，稍后重试')}
      }
    } finally { running=false }
  }
  async function start() {
    online=true
    if(!timer) timer=setInterval(poll,6000)
    for(const key of await orca.storage.keys()) {
      if(!key.startsWith(prefix)) continue
      const job=await orca.storage.get(key)
      if(job && !pending.has(key)) pending.set(key,job)
    }
    await poll()
  }
  function stop() {online=false;clearInterval(timer);timer=undefined}
  return {start,stop,track,poll,busy:()=>running}
}
