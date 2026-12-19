import {createHash, verify} from 'node:crypto'
import {repo} from './ses-cnb.mjs'

const hash=(...values)=>createHash('sha256').update(JSON.stringify(values)).digest('hex')
const valid=value=>typeof value==='string' && value.length>0 && value.length<=256
const positive=value=>Number.isSafeInteger(value) && value>0
const statuses=new Set(['backlog','todo','in-progress','blocked','done','cancelled'].map(s=>'status/'+s))
const minute=60000
const requestWindow=15*minute
const capacity=128
const retention=90*86400000
// Global for this plugin installation. Neither unpairing nor a new issue resets consent.
const trialKey='ses-owner-progress-trial-v1'
const progressText=issue=>'Open SES 工单 #'+issue+' 已开始处理。'
const issueUrl=issue=>'https://cnb.cool/'+repo+'/-/issues/'+issue
const closedText=(name,issue,summary)=>name+'，你提交的 Open SES 工单 [#'+issue+']('+issueUrl(issue)+') 已关单，'+summary+'。'

// One serial writer per pairing, including across reconnects.
export function sesNotices(secrets,config,source){
  if(source?.cnbKey?.asymmetricKeyType!=='ed25519' || source.cnbKey.type!=='public' ||
    ![source.tenant,config.botId,config.id,config.deliveryId].every(valid) ||
    source.botId!==config.botId || source.wecom!==config.id || source.pairing!==config.deliveryId)return
  if(source.mode!==undefined && source.mode!=='owner-trial')return
  const cnbKey=source.cnbKey
  const byStatus=source.byStatus===true
  const trial=source.mode==='owner-trial'
  const scope=[source.tenant,config.botId,config.id,config.deliveryId]
  const key='ses-'+hash(...scope)
  const releaseKey=!trial && source.releaseKey?.type==='public' && source.releaseKey?.asymmetricKeyType==='ed25519' && !cnbKey.equals(source.releaseKey)
    ? source.releaseKey : undefined
  let queue=Promise.resolve(), unsubscribe, active
  // Completed turns can still receive a late audit, but never occupy an active slot.
  const pending=new Map(), completed=new Map()
  function serial(fn){
    const result=queue.then(fn)
    queue=result.catch(()=>{})
    return result
  }
  function stop(){
    active=undefined
    pending.clear()
    completed.clear()
    try{Promise.resolve(unsubscribe?.()).catch(()=>{})}catch{}
    unsubscribe=undefined
  }
  function start(bot,send,ownerHome){
    stop()
    if(!config.user || bot.id!==config.botId || bot.name!=='open-ses助手')return
    const current=active={send,ownerHome,since:Date.now()}
    try{
      const cancel=source.subscribe(envelope=>serial(()=>consume(current,envelope)).catch(()=>false),()=>serial(async()=>{
        if(current!==active||trial)return []
        const rows=JSON.parse(await secrets.get(key)||'{}')
        const cutoff=Date.now()-retention
        let changed=false
        for(const [id,row] of Object.entries(rows)){
          if(row.created<cutoff){delete rows[id];changed=true}
          else if(byStatus&&row.user&&row.completionSince===undefined){
            // Existing bindings only announce completions after this upgrade.
            row.completionSince=current.since
            changed=true
          }
        }
        if(changed)await secrets.set(key,JSON.stringify(rows))
        return Object.keys(rows).filter(id=>rows[id].user).map(Number)
      }))
      if(typeof cancel!=='function'){
        Promise.resolve(cancel).catch(()=>{})
        stop()
      }else unsubscribe=cancel
    }catch{stop()}
  }
  // Only called from the authenticated SDK message -> native agent.send receipt path.
  function inbound({from,msgid,chattype,chatid,aibotid,msgtype,text,quote},session,request,at){
    const user=from?.userid
    if(!active || ![user,msgid,session,request].every(valid) || !/^[\w@.-]+$/.test(user) ||
      user.startsWith('@') || aibotid!==config.id || !positive(at) || at>Date.now() ||
      !['group','single'].includes(chattype) || (chattype==='group' && (!valid(chatid)||user===chatid)))return
    const cutoff=Date.now()-requestWindow
    if(at<cutoff)return
    for(const cache of [pending,completed]){
      for(const [k,v] of cache)if(v.at<cutoff)cache.delete(k)
    }
    const id=hash(session,request)
    if(pending.size>=capacity || pending.has(id) || completed.has(id))return
    if(trial && (chattype!=='single' || user!==config.user ||
      msgtype!=='text' || quote || text?.content!=='【测试】提单并试发一次开发中通知' ||
      typeof active.ownerHome!=='function'))return
    const origin={user, name:valid(from?.name)?from.name:valid(from?.nickname)?from.nickname:'反馈人待确认', at,message:hash(msgid)}
    if(byStatus&&chattype==='group')origin.group={session,chatid}
    pending.set(id,origin)
    const current=active
    // Both receipts can arrive in either order. Only a native own-turn success counts.
    return result=>serial(async()=>{
      if(current!==active || pending.get(id)!==origin || result?.requestId!==request ||
        result.orcaSessionId!==session || result.status!=='done' || result.turn!=='own' ||
        result.outcome!=='success')return false
      pending.delete(id)
      if(Date.now()-origin.at>requestWindow)return false
      if(origin.receipt)return trial?attempt(current,origin):persist(current,origin.receipt,origin)
      if(completed.size>=capacity)completed.delete(completed.keys().next().value)
      completed.set(id,origin)
      return true
    }).catch(()=>false)
  }
  async function attempt(current,origin){
    const e=origin.receipt
    const eligible=()=>current===active && config.user===origin.user && config.id===scope[2] &&
      config.botId===scope[1] && config.deliveryId===scope[3] &&
      Date.now()-origin.at<=15*minute && Date.now()-e.at<=5*minute
    if(!eligible() || await secrets.get(trialKey)!=null || !await current.ownerHome(e.session) || !eligible())return false
    // No recipient, request, or issue is needed in the permanent one-shot lock.
    await secrets.set(trialKey,'unconfirmed')
    if(!eligible())return false
    const ack=await current.send(origin.user,'【测试】'+progressText(e.issue)+'（模拟开发中通知，不代表实际进度）')
    if(ack?.errcode!==0)return false
    await secrets.set(trialKey,'acknowledged')
    return true
  }
  async function consume(current,{payload,signature}){
    if(current!==active || typeof payload!=='string' || payload.length>4096 || !valid(signature))return false
    const e=JSON.parse(payload)
    const release=e.kind==='production.released'
    if(release&&byStatus)return false
    const pub=release?releaseKey:cnbKey
    if(pub?.asymmetricKeyType!=='ed25519' || !verify(null,Buffer.from(payload),pub,Buffer.from(signature,'base64')))return false
    const now=Date.now()
    if(e.v!==1 || e.repo!==repo || !positive(e.issue) || !positive(e.at) || e.at>now || now-e.at>5*minute ||
      ![e.tenant,e.botId,e.wecom,e.pairing].every((v,i)=>v===scope[i]))return false
    if(e.kind==='issue.created' && (e.operation!=='issues.create-issue' || !valid(e.receiptId) ||
      e.result!=='created' || e.creatorBotId!==scope[1] || !valid(e.session) || !valid(e.request)))return false
    if(trial ? e.purpose!=='owner-trial' || e.kind!=='issue.created' : e.purpose!==undefined)return false
    if(e.kind==='issue.created'){
      const id=hash(e.session,e.request)
      const origin=pending.get(id) ?? completed.get(id)
      if(!origin || origin.receipt || e.at<origin.at || now-origin.at>requestWindow)return false
      // Freshness applies at admission. Keep only authenticated fields in this
      // connection, never feed a previously accepted receipt back into consume.
      origin.receipt=trial ? {issue:e.issue,session:e.session,at:e.at}
        : {kind:e.kind,issue:e.issue,at:e.at,receipt:hash(e.receiptId),initial:e.initial}
      if(pending.has(id))return true
      completed.delete(id)
      return trial?attempt(current,origin):persist(current,origin.receipt,origin)
    }
    return persist(current,e)
  }
  async function persist(current,e,origin){
    const now=Date.now()
    const release=e.kind==='production.released'
    const raw=await secrets.get(key)
    if(current!==active)return false
    const rows=raw==null?{}:JSON.parse(raw)
    let expired=false
    for(const [id,row] of Object.entries(rows)){
      if(now-row.created>retention){
        delete rows[id]
        expired=true
      }
    }
    if(expired){
      await secrets.set(key,JSON.stringify(rows))
      if(current!==active)return false
    }
    const row=rows[e.issue]
    const finished=byStatus&&e.status==='closed'
    let content
    if(e.kind==='issue.created'){
      if(row || !origin || Date.now()-origin.at>requestWindow ||
        Object.values(rows).some(r=>r.message===origin.message || r.receipt===e.receipt))return false
      rows[e.issue]={created:e.at,user:origin.user,name:origin.name,message:origin.message,receipt:e.receipt}
      if(byStatus)Object.assign(rows[e.issue],{group:origin.group,completionSince:0,baseline:e.at,observed:e.at,progress:e.initial==='status/in-progress'})
    }else if(!row?.user || e.at<row.created)return false
    else if(e.kind==='issue.snapshot'){
      if(!positive(e.revision) || (finished?e.revision<row.revision:e.revision<=(row.revision||0)) || e.at<=(row.observed||0) ||
        !(finished||statuses.has(e.status)||byStatus&&e.status==='open'))return false
      const progress=e.status==='status/in-progress'
      if(finished){
        if((e.closedAt??e.revision)>=(row.completionSince??current.since)){
          const summary=valid(e.summary)?e.summary:'该工单已完成关闭流程'
          content=closedText(row.name||'反馈人待确认',e.issue,summary)
        }
      }else if(!row.observed)row.baseline=e.at
      else if(progress && !row.progress && !row.sent){
        row.sent=true
        content=progressText(e.issue)
      }
      Object.assign(row,{progress,observed:e.at,revision:e.revision})
    }else if(release && row.baseline && e.at>row.baseline && e.environment==='production' &&
      e.result==='success' && valid(e.releaseId) && e.linkedIssue===e.issue){
      content='Open SES 工单 #'+e.issue+' 已正式上线。'
    }else return false
    const target=row?.user
    const group=row?.group
    if(release||finished){
      delete row.user
      delete row.group
    }
    // Reserve before delivery. An uncertain SDK acknowledgement must never trigger a resend.
    await secrets.set(key,JSON.stringify(rows))
    if(current!==active)return false
    if(content){
      if(byStatus&&group)await current.send(target,content,group,()=>current===active,finished)
      else await current.send(target,content)
    }
    return true
  }
  return {start,stop,inbound,clear:()=>serial(()=>secrets.delete(key))}
}
