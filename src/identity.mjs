function validName(value) {
  return typeof value === 'string' && /^[\p{L}\p{N} ._()（）·-]{1,80}$/u.test(value) && value.trim()
}

// Local display names only. Routing and owner checks always use the original UserID.
export function directoryFor(secrets,scope,lookup) {
  const key='names-'+scope
  const inFlight=new Map()
  let cleared=false
  let queue=Promise.resolve()
  function locked(fn) {
    const job=queue.then(async()=>{
      const entries=JSON.parse(await secrets.get(key) || '{}')
      return fn(entries)
    })
    queue=job.catch(()=>{})
    return job
  }
  // Older name-only records are rechecked on first use, including empty entries.
  const display=row=>validName(typeof row==='string'?row:row?.name) || ''
  async function refresh(user,hash) {
    const row=await locked(entries=>entries[hash])
    if(row?.manual || row?.until>Date.now()) return display(row)
    let name,ttl
    try {
      name=validName(await lookup(user)) || ''
      ttl=name ? 86400000 : 600000
    } catch {
      name=display(row)
      ttl=60000
    }
    return locked(async entries=>{
      if(cleared) return ''
      if(entries[hash]?.manual) return display(entries[hash])
      entries[hash]={name,until:Date.now()+ttl}
      await secrets.set(key,JSON.stringify(entries))
      return name
    })
  }
  async function resolve(user,hash) {
    if(!user || cleared) return ''
    if(!inFlight.has(hash)) inFlight.set(hash,refresh(user,hash).finally(()=>inFlight.delete(hash)))
    return inFlight.get(hash)
  }
  function list() {
    return locked(entries=>Object.entries(entries).map(([value,row])=>({
      value,label:(display(row) || '姓名待确认')+' · '+value.slice(0,8),name:display(row)
    })))
  }
  function setName(hash,value) {
    return locked(async entries=>{
      if(!Object.hasOwn(entries,hash)) throw Error('Unknown sender')
      const name=value.trim()
      if(name && !validName(name)) throw Error('Invalid name')
      entries[hash]={name,manual:Boolean(name)}
      await secrets.set(key,JSON.stringify(entries))
      return true
    })
  }
  return {resolve,list,setName,clear:()=>{cleared=true;return locked(()=>secrets.delete(key))}}
}
