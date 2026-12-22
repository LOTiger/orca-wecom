import {withClues} from './context.mjs'
import {createHash,createHmac,createCipheriv,createDecipheriv,randomBytes} from 'node:crypto'
export function parseAddress(address){
  const url=new URL(address)
  if(url.protocol!=='wss:'||url.username||url.password||url.search||!/^#[0-9a-f]{64}$/.test(url.hash))throw Error('Invalid relay URL')
  const key=url.hash.slice(1)
  url.hash=''
  return {url:url.href,key}
}
export function relay(cfg,receive,status=()=>{},Socket=WebSocket){
  const {name,address}=cfg
  const {url,key}=parseAddress(address)
  const secret=Buffer.from(key,'hex')
  const digest=x=>createHmac('sha256',secret).update(JSON.stringify(x)).digest('hex')
  const alias=n=>digest(['bot',n.trim().normalize('NFC').toLowerCase()])
  const id=alias(name)
  const waiting=new Map()
  // Short-lived status only. A check carries no question and cannot start a turn.
  const receipts=new Map()
  const lookups=new Map()
  const roomId=chat=>digest(['room',chat])
  function seal(room){
    const iv=randomBytes(12)
    const cipher=createCipheriv('aes-256-gcm',secret,iv)
    cipher.setAAD(Buffer.from(JSON.stringify(['presence',room,id])))
    return Buffer.concat([iv,cipher.update(name),cipher.final(),cipher.getAuthTag()]).toString('base64')
  }
  function unseal(room,entry){
    const buf=Buffer.from(entry.card,'base64')
    const dec=createDecipheriv('aes-256-gcm',secret,buf.subarray(0,12))
    dec.setAAD(Buffer.from(JSON.stringify(['presence',room,entry.id])))
    dec.setAuthTag(buf.subarray(-16))
    const peer=Buffer.concat([dec.update(buf.subarray(12,-16)),dec.final()]).toString()
    if(!peer.trim()||peer.length>96||/[\p{Cc}\p{Cf}]/u.test(peer)||alias(peer)!==entry.id)throw Error('Invalid name')
    return peer
  }
  // Only fill names for live roster entries, using verified cards from shared groups.
  let directory=new Map()
  function publish(){
    const names=[...directory.values()].filter(Boolean)
    cfg.onRoster?.({names,unknown:directory.size-names.length})
  }
  function join(chats){
    if(!ready||closed)return
    const join=chats.map(chat=>{
      const room=roomId(chat)
      return {room,card:seal(room)}
    })
    while(join.length)socket.send(JSON.stringify({join:join.splice(0,32)}))
  }
  function discover(chat){
    if(!ready||closed)return Promise.resolve([])
    const request=randomBytes(12).toString('hex'),find=roomId(chat)
    return new Promise(resolve=>{
      const done=peers=>{
        clearTimeout(timer)
        lookups.delete(request)
        const names=[]
        let changed=false
        for(const entry of peers){
          try{
            const peer=unseal(find,entry)
            if(directory.get(entry.id)===null){
              directory.set(entry.id,peer)
              changed=true
            }
            if(/^[-\p{L}\p{N}_.]{1,64}$/u.test(peer)&&alias(peer)===entry.id&&entry.id!==id)names.push(peer)
          }catch{}
        }
        resolve(names)
        if(changed)publish()
      }
      const timer=setTimeout(()=>done([]),1500)
      lookups.set(request,done)
      try{join([chat]);socket.send(JSON.stringify({find,request}))}catch{done([])}
    })
  }
  let socket,ready=false,closed=false,retry,delay=1500
  function finish(ref,result,checked=false){
    const cb=waiting.get(ref)
    if(cb)cb(result,checked)
  }
  function transmit(data,ref,to){
    const time=Date.now(), iv=randomBytes(12)
    const cipher=createCipheriv('aes-256-gcm',secret,iv)
    cipher.setAAD(Buffer.from(JSON.stringify([id,to,ref,time])))
    const body=Buffer.concat([iv,cipher.update(JSON.stringify({...data,peer:name})),cipher.final(),cipher.getAuthTag()])
    socket.send(JSON.stringify({time,ref,to,box:body.toString('base64')}))
  }
  function connect(){
    const ws=socket=new Socket(url)
    const timeout=setTimeout(()=>{if(!ready)ws.close()},12000)
    ws.onerror=()=>{}
    ws.onclose=()=>{
      clearTimeout(timeout)
      ready=false
      directory.clear()
      if(!closed)cfg.onRoster?.(undefined)
      for(const k of waiting.keys())finish(k,'unknown')
      if(!closed){
        status('断开')
        retry=setTimeout(connect,delay)
        delay=Math.min(60000,delay*2)
      }
    }
    ws.onmessage=async e=>{
      try{
        if(closed || socket!==ws)return
        const m=JSON.parse(e.data)
        if(!ready && m.nonce){
          const hash=createHash('sha256').update('login'+key).digest('hex')
          return ws.send(JSON.stringify({id,card:seal('directory-v1'),proof:createHmac('sha256',hash).update(m.nonce+id).digest('hex')}))
        }
        if(m.ready){clearTimeout(timeout);ready=true;delay=1500;status('在线');return}
        if(!ready)return
        if(Array.isArray(m.roster)){
          const next=new Map()
          for(const entry of m.roster.slice(0,128)){
            if(!entry?.id||entry.id===id)continue
            try{next.set(entry.id,unseal('directory-v1',entry))}
            catch{next.set(entry.id,directory.get(entry.id)||null)}
          }
          directory=next
          publish()
          return
        }
        if(m.request&&Array.isArray(m.peers))return lookups.get(m.request)?.(m.peers)
        if(m.offline)return finish(m.offline,'offline')
        if(!Number.isSafeInteger(m.time)||Math.abs(Date.now()-m.time)>90000)return
        const buf=Buffer.from(m.box,'base64')
        const dec=createDecipheriv('aes-256-gcm',secret,buf.subarray(0,12))
        dec.setAAD(Buffer.from(JSON.stringify([m.from,id,m.ref,m.time])))
        dec.setAuthTag(buf.subarray(-16))
        const data=JSON.parse(Buffer.concat([dec.update(buf.subarray(12,-16)),dec.final()]))
        if(alias(data.peer)!==m.from)return
        if(data.reply){
          if(waiting.get(data.reply)?.from===m.from)finish(data.reply,data.result,data.checked===true)
          return
        }
        if(data.check){
          const entry=receipts.get(data.check)
          if(!entry||entry.from!==m.from||entry.until<Date.now())return
          const result=entry.recheck?await entry.recheck():entry.result
          if(ready&&!closed&&socket===ws)
            transmit({reply:data.check,result,checked:true},digest(['check',m.ref]),m.from)
          return
        }
        if(data.phase&&data.moderated!=='private')return
        if(data.moderated==='private')data.question=data.phase==='publish'?'确认本人发言':data.privateTopic
        if(typeof data.question!=='string'||!data.question.trim()||data.question.length>1500)return
        // Older clients read the combined question. New clients retain separate turns.
        if(Array.isArray(data.history)&&Number.isInteger(data.taskLength)&&data.taskLength>0)
          data.question=data.question.slice(0,data.taskLength)
        const entry={from:m.from,until:Date.now()+1000000,result:'unknown'}
        if(receipts.size>=256)receipts.delete(receipts.keys().next().value)
        receipts.set(m.ref,entry)
        const respond=result=>{
          entry.result=data.moderated===true&&result?.speech?result:result?.status||result||'unknown'
          if(!closed && ready && socket===ws)transmit({reply:m.ref,result},digest(['ack',m.ref,result?.status||result]),m.from)
        }
        let result
        try{result=await receive({...data,ref:m.ref},respond)}
        catch(error){entry.recheck=error?.recheck;result='unknown'}
        respond(result)
      }catch{status('消息校验或处理失败')}
    }
  }
  connect()
  return {
    join,discover,pending:()=>waiting.size>0,online:()=>ready&&!closed,
    ask(peer,chat,msgid,question,onLate=()=>{},trail,moderated=false,round,history=[],progress=()=>{},probeOnly,phase,expires){
      if(!ready||closed)return Promise.resolve('offline')
      const to=alias(peer)
      if(to===id)return Promise.resolve('denied')
      const ref=digest([name,chat,msgid,to])
      if(waiting.has(ref))return Promise.resolve('duplicate')
      return new Promise(resolve=>{
        let accepted=false,probe,deadline,grace
        const expire=()=>handle('unknown',true)
        const check=()=>{
          if(!ready||closed)return
          try{
            transmit({check:ref},randomBytes(32).toString('hex'),to)
            progress('checking')
          }catch{}
        }
        const handle=(result,checked)=>{
          clearTimeout(probe)
          clearTimeout(grace)
          if(result==='unknown'&&!checked&&ready&&!closed){
            // A legacy peer ignores probes. Never resubmit an ambiguous turn.
            grace=setTimeout(expire,cfg.checkTimeout??8000)
            check()
            return
          }
          if(result==='accepted'||result==='recovering'){
            if(!accepted){
              accepted=true
              clearTimeout(deadline)
              deadline=setTimeout(expire,phase?Math.max(1,expires-Date.now()):probeOnly===undefined?960000:180000)
              resolve('accepted')
            }
            if(checked)progress(result==='recovering'?'recovering':'working')
            probe=setTimeout(check,cfg.checkAfter??(result==='recovering'?15000:45000))
            return
          }
          clearTimeout(deadline)
          waiting.delete(ref)
          if(accepted)onLate(result)
          else resolve(result)
        }
        waiting.set(ref,Object.assign(handle,{from:to}))
        probe=setTimeout(check,cfg.checkAfter??15000)
        deadline=setTimeout(expire,30000)
        if(probeOnly){check();return}
        try{
          const payload={group:chat,question:withClues(question,history),trail,moderated,round,history,taskLength:question.length}
          // Leave space for relay metadata, encryption and base64 in a 16 KiB frame.
          if(Buffer.byteLength(JSON.stringify(payload))>11000)delete payload.history
          // Legacy receivers ignore envelopes without question, never post a private draft.
          if(moderated==='private'){
            if(phase){payload.phase=phase;payload.expires=expires}
            if(phase!=='publish')payload.privateTopic=payload.question
            delete payload.question
          }
          transmit(payload,ref,to)
        }
        catch{finish(ref,'unknown',true)}
      })
    },
    stop(){closed=true;clearTimeout(retry);socket.close()}
  }
}
