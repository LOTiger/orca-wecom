import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import * as zlib from 'node:zlib'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {digest} from './followups.mjs'
import {splitMarkdown} from './multipart.mjs'

const run=promisify(execFile)
const day=86400000
const inFlight=new Set()

// agent read flattens mail into user text and omits item links. Read just the
// owner chat's current epoch. Never infer authorship from the visible header.
export async function ownerTurns(session,since){
  if(!/^[a-f0-9-]{36}$/i.test(session)||!Number.isSafeInteger(since))throw Error('Invalid scope')
  const file=join(homedir(),'Library/Application Support/Orca/agent-session-domain.db')
  const sql=`select j.payload_json as data,
    case when j.kind='tool-call' then hex(j.output_blob) end as receipt from journal_items j
    join journal_chat_state c on c.session_id=j.session_id and c.epoch=j.epoch
    where j.session_id='${session}' and j.root=1 and j.hidden=0
    and (j.kind in ('turn','message','bot-item-note') or
      (j.kind='tool-call' and json_extract(j.payload_json,'$.body.input.command') like '% orchestration worker-start %'
       and json_extract(j.payload_json,'$.body.input.command') not like '%--item %'))
    and json_extract(j.payload_json,'$.observedAt')>=${since} order by j.ordinal`
  const {stdout}=await run('/usr/bin/sqlite3',['-readonly','-json',file,sql],{timeout:5000,maxBuffer:8388608})
  return turns(JSON.parse(stdout||'[]').map(r=>({...JSON.parse(r.data),receipt:r.receipt})))
}

// A dispatch started without --item has no item note. Use its own successful
// CLI receipt, never a difference of the machine-wide worker list.
function started(b,receipt){
  if(b.exitCode!==0||b.state!=='completed'||!b.input?.command?.includes(' orchestration worker-start '))return
  try{
    let out=b.output.head
    if(b.output.truncated){
      const bytes=Buffer.from(receipt,'hex')
      if(bytes[0]!==1)return
      out=JSON.parse(zlib.zstdDecompressSync(bytes.subarray(1),{maxOutputLength:262144}).toString())
    }
    let id=out.match(/^dispatchId=(ctx_[a-z0-9]+) taskId=task_[a-z0-9]+\b/m)?.[1]
    if(!id&&out.trim().startsWith('{')){
      const {ok,result}=JSON.parse(out)
      if(ok)id=result?.dispatchId||result?.dispatch?.id
    }
    if(/^ctx_[a-z0-9]+$/.test(id))return id
  }catch{}
}

export function turns(rows){
  const users=new Map(),list=[],byId=new Map()
  for(const {itemId,body:b,turnScope,receipt} of rows){
    if(b.kind==='message'&&b.role==='user')users.set(itemId,b)
    if(b.kind==='turn'){
      const user=users.get(b.userItemId)
      if(!user)continue
      const turn={user,done:b.state==='completed'&&b.outcome==='success',items:[]}
      byId.set(itemId,turn)
      list.push(turn)
    }
    const turn=byId.get(turnScope?.turnItemId)
    if(!turn)continue
    if(b.kind==='tool-call'){
      const id=started(b,receipt)
      if(id)turn.items.push({uid:id,event:'linked',refs:['dispatch:'+id]})
    }
    if(b.kind==='bot-item-note')turn.items.push(...b.entries)
    if(b.kind==='message'&&b.role==='assistant')turn.answer=text(b)
  }
  return list
}
const text=b=>b.blocks.filter(x=>x.type==='text').map(x=>x.text).join('')
const links=item=>(item.refs||[]).filter(x=>/^dispatch:ctx_[a-z0-9]+$/.test(x)).map(x=>x.slice(9))
const final=item=>item.event==='status'&&item.to==='done'
const safe=t=>t&&!/──── From:|\[Payload:|\[Agent mail|\[Reply: orca|\[\[企微附件:|(?:term_|structworker_|orca_session_id:)[\da-f-]{8,}|(?:ctx_|msg_|task_)[a-f0-9]{12}|\/Users\/|private_key|Bearer\s+\S+/i.test(t)

function notice(user){
  const from=user.from,mail=from?.orchestration
  if(from?.kind!=='agent'||mail?.message!=='mail-notice'||mail.messages?.length!==1)return
  const m=mail.messages[0]
  if(!m.messageId||!m.runId||!from.senders?.some(s=>s.party.address===m.from))return
  const raw=text(user),kind=raw.split('\n')[0].match(/\((worker_done|status)\) ────$/)?.[1]
  if(kind==='status')return m
  if(kind!=='worker_done'||!m.content?.payload)return
  try{
    const p=JSON.parse(raw.slice(...m.content.payload))
    if(p.dispatchId&&p.taskId)return {...m,dispatch:p.dispatchId,task:p.taskId}
  }catch{}
}

export function ownerFollowups(orca,call,config,bot,read,verify,post){
  const binding=()=>digest(JSON.stringify([bot.id,config.id,config.user,config.deliveryId]))
  const store=orca.storage
  const receipts='owner-acks-'+config.deliveryId
  const log=(job,message)=>orca.log(message+' · '+job.prompt.slice(16,24))
  async function acknowledge(job,m,answer,online){
    const id=digest(job.session+'|'+m.messageId)
    if(inFlight.has(receipts))return false
    inFlight.add(receipts)
    try{
      const ledger=await store.get(receipts)||{}
      for(const key in ledger)if(ledger[key].until<Date.now())delete ledger[key]
      const result=digest(job.prompt+'|'+answer)
      const prior=Object.values(ledger).find(r=>r.result===result)
      const entry=prior|| (ledger[id]??={until:Date.now()+2*day,result,body:digest(answer),next:0})
      if(entry.done)return true
      if(entry.pending||entry.body!==digest(answer)||entry.rejected>=3)return false
      const parts=splitMarkdown(answer)
      for(;entry.next<parts.length;){
        if(!online()||!await verify(job.session)||!online())return false
        entry.pending=true
        await store.set(receipts,ledger)
        if(!online()||job.owner!==binding()||job.route!==digest(config.user)){
          entry.pending=false
          await store.set(receipts,ledger)
          return false
        }
        let ack
        try{ack=await post(config.user,parts[entry.next])}catch(e){ack=e}
        if(ack?.errcode!==0){
          if(Number.isInteger(ack?.errcode)){
            entry.pending=false
            entry.rejected=(entry.rejected||0)+1
            await store.set(receipts,ledger)
            log(job,'主人跟进被拒绝 '+ack.errcode)
          }else log(job,'主人跟进回执不明，停止自动重发')
          return false
        }
        entry.pending=false
        entry.next++
        entry.done=entry.next===parts.length
        await store.set(receipts,ledger)
      }
      log(job,'主人跟进已获企微确认')
      return true
    }finally{inFlight.delete(receipts)}
  }
  async function poll(key,job,online){
    if(job.route!==digest(config.user)||job.owner&&job.owner!==binding())return false
    if(!online()||!await verify(job.session)||!online())return false
    const history=await read(job.session,job.since??job.until-1860000)
    const matches=history.filter(t=>!t.user.from&&digest(text(t.user))===job.prompt)
    if(matches.length!==1)return false
    const first=matches[0]
    if(!first.done||!first.answer||digest(first.answer)!==job.first||
       !text(first.user).startsWith('【企业微信私聊，已配对主人'))return false
    const items=first.items.filter(i=>i.uid&&(i.event==='made'||links(i).length||i.event==='status'&&i.to==='working'))
    const open=new Set(items.map(i=>i.uid))
    for(const i of first.items)if(['done','canceled'].includes(i.status))open.delete(i.uid)
    if(!open.size)return true
    const refs=new Map([...open].map(uid=>[uid,new Set()]))
    const link=notes=>{
      for(const item of notes)for(const id of links(item))refs.get(item.uid)?.add(id)
    }
    link(first.items)
    const later=history.slice(history.indexOf(first)+1)
    if(!job.owner){
      // Only migrate a still outstanding original owner dispatch, never replay older mail.
      if(job.sent||!job.ids.some(id=>[...refs.values()].some(ids=>ids.has(id))))return true
      job.since=job.until-1860000
      job.until=job.since+day
      job.owner=binding()
      job.skip=later.map(t=>notice(t.user)?.messageId).filter(Boolean)
      await store.set(key,job)
      log(job,'已接续主人跟进')
    }
    if(!job.items){
      job.items=[...open]
      job.ids=[...new Set([...refs.values()].flatMap(ids=>[...ids]))]
      await store.set(key,job)
      log(job,'主人跟进已绑定事项')
    }
    for(const turn of later){
      if(!turn.done)continue
      link(turn.items)
      const m=notice(turn.user)
      if(!m||job.skip?.includes(m.messageId))continue
      const done=turn.items.filter(i=>open.has(i.uid)&&final(i))
      const candidates=done.length?done.map(i=>i.uid):[...open]
      const ids=new Set(candidates.flatMap(uid=>[...refs.get(uid)]))
      if(!m.dispatch&&!done.length)continue
      let valid=false
      for(const id of ids){
        if(m.dispatch&&m.dispatch!==id)continue
        const d=await call('orchestration','worker-show','--dispatch',id)
        if(d?.dispatchId===id&&d.runId===m.runId&&d.terminal===m.from&&
           (!m.dispatch||d.taskId===m.task&&['succeeded','failed'].includes(d.state))){valid=true;break}
      }
      if(!valid||!turn.answer||digest(turn.answer)===job.first)continue
      if(!safe(turn.answer)){
        if(!job.skip)job.skip=[]
        job.skip.push(m.messageId)
        await store.set(key,job)
        log(job,'主人跟进含内部标记，未发送')
        continue
      }
      if(!done.length&&turn.items.some(i=>final(i)&&!open.has(i.uid)))continue
      if(!await acknowledge(job,m,turn.answer,online))continue
      // A worker may finish before its coordinator explicitly closes the item.
      // Skip subsequent polls of the same acknowledged mail.
      if(!done.length&&m.dispatch&&!open.has(m.dispatch)){
        if(!job.skip)job.skip=[]
        job.skip.push(m.messageId)
        await store.set(key,job)
      }
      if(m.dispatch)open.delete(m.dispatch)
      for(const i of done)open.delete(i.uid)
      if(!open.size)return true
    }
    return false
  }
  return {poll,binding}
}
