import {createServer} from 'node:https'
import {readFileSync,mkdirSync} from 'node:fs'
import {randomBytes,createHmac,timingSafeEqual} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import {WebSocketServer} from 'ws'
process.umask(0o077)
const {TLS_CERT,TLS_KEY,VERIFIER_FILE,HOST='127.0.0.1',PORT='8443'}=process.env
if(!TLS_CERT||!TLS_KEY||!VERIFIER_FILE)throw Error('Set TLS_CERT, TLS_KEY and VERIFIER_FILE')
if(!/^\d{1,5}$/.test(PORT)||Number(PORT)>65535||!HOST)throw Error('Invalid listener')
const {verifier}=JSON.parse(readFileSync(VERIFIER_FILE))
if(typeof verifier!=='string'||!/^[a-f0-9]{64}$/.test(verifier))throw Error('Invalid verifier')
const tls={cert:readFileSync(TLS_CERT),key:readFileSync(TLS_KEY),minVersion:'TLSv1.2'}
mkdirSync('data',{recursive:true})
const db=new DatabaseSync('data/seen.db')
db.exec('CREATE TABLE IF NOT EXISTS seen(id TEXT PRIMARY KEY, until INTEGER)')
const claim=db.prepare('INSERT OR IGNORE INTO seen VALUES (?,?)')
const server=createServer(tls,(req,res)=>{res.writeHead(req.url==='/health'?200:404);res.end()})
const hub=new WebSocketServer({server,path:'/orca-wecom/v1',maxPayload:16384,perMessageDeflate:false})
const clients=new Map()
const send=(s,data)=>s.send(JSON.stringify(data))
// Publish only opaque, authenticated directory cards. Group membership stays separate.
let scheduled
function changed(){
  scheduled??=setTimeout(()=>{
    scheduled=undefined
    const roster=Array.from(clients,([id,c])=>({id,card:c.card||null}))
    for(const c of clients.values()){
      if(!c.card||c.readyState!==1)continue
      if(c.bufferedAmount>131072){c.terminate();continue}
      send(c,{roster})
    }
  },150)
}
hub.on('connection',s=>{
  s.on('error',()=>s.terminate())
  if(hub.clients.size>128) return s.terminate()
  const nonce=randomBytes(32).toString('hex')
  const timer=setTimeout(()=>s.terminate(),6000)
  const rooms=new Map()
  s.rooms=rooms
  let id,count=0,start=Date.now()
  s.on('close',()=>{clearTimeout(timer);if(clients.get(id)===s){clients.delete(id);changed()}})
  s.on('pong',()=>{s.missed=false})
  send(s,{nonce})
  s.on('message',raw=>{
    try {
      const m=JSON.parse(raw)
      if(!id){
        if(!/^[a-f0-9]{64}$/.test(m.id)) return s.terminate()
        const expected=createHmac('sha256',verifier).update(nonce+m.id).digest()
        if(!timingSafeEqual(expected,Buffer.from(m.proof,'hex')))return s.terminate()
        if(clients.has(m.id))return s.close(4001,'duplicate')
        if(typeof m.card==='string'&&m.card.length<=420)s.card=m.card
        id=m.id;clients.set(id,s);clearTimeout(timer)
        changed()
        return send(s,{ready:true})
      }
      const now=Date.now()
      if(now-start>60000){count=0;start=now}
      if(++count>90)return s.close(4002)
      if(m.join){
        if(!Array.isArray(m.join)||m.join.length>40)return s.terminate()
        for(const entry of m.join){
          if(typeof entry.room!=='string'||!/^[a-f0-9]{64}$/.test(entry.room)||
             typeof entry.card!=='string'||entry.card.length>340)return s.terminate()
          if(rooms.size>=512&&!rooms.has(entry.room))rooms.delete(rooms.keys().next().value)
          rooms.set(entry.room,entry.card)
        }
        return
      }
      if(m.find){
        if(!rooms.has(m.find)||typeof m.request!=='string'||m.request.length>64)return s.terminate()
        const peers=[]
        for(const [other,client] of clients){
          if(other===id||!client.rooms.has(m.find))continue
          peers.push({id:other,card:client.rooms.get(m.find)})
          if(peers.length>=32)break
        }
        return send(s,{request:m.request,peers})
      }
      if(typeof m.box!=='string'|| !/^[a-f0-9]{64}$/.test(m.ref) || !Number.isSafeInteger(m.time)||Math.abs(now-m.time)>90000)return s.terminate()
      if(typeof m.to!=='string'||m.to===id||!/^[a-f0-9]{64}$/.test(m.to))return s.terminate()
      const target=clients.get(m.to)
      if(!target || target.readyState!==1 || target.bufferedAmount>65536)return send(s,{offline:m.ref})
      if(!claim.run(id+m.ref,now+200000).changes)return
      send(target,{from:id,box:m.box,ref:m.ref,time:m.time})
    } catch {s.terminate()}
  })
})
setInterval(()=>{
  db.prepare('DELETE FROM seen WHERE until<?').run(Date.now())
  for(const s of hub.clients){
    if(s.missed)s.terminate()
    else {s.missed=true;s.ping()}
  }
},20000)
server.listen(Number(PORT),HOST,()=>{
  const {port}=server.address()
  if(process.send)process.send({port})
  else console.log('WSS listening on port',port)
})
