// Local Orca desktop transport. Only read journal pages and answer question cards.
import {createConnection} from 'node:net'
import {readFile} from 'node:fs/promises'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {digest} from './followups.mjs'

async function request(method,params){
  const dir=join(homedir(),'Library/Application Support/orca')
  const meta=JSON.parse(await readFile(join(dir,'orca-runtime.json'),'utf8'))
  const endpoint=meta.transports.find(t=>t.kind==='unix')?.endpoint
  if(!endpoint||!meta.authToken)throw Error('Orca unavailable')
  return new Promise((resolve,reject)=>{
    const id=randomUUID()
    const socket=createConnection(endpoint)
    const fail=()=>{socket.destroy();reject(Error('Orca request failed'))}
    let buffer=''
    socket.setTimeout(6000,fail)
    socket.once('error',fail).once('end',fail)
    socket.once('connect',()=>socket.write(JSON.stringify({id,authToken:meta.authToken,method,params})+'\n'))
    socket.setEncoding('utf8').on('data',chunk=>{
      buffer+=chunk
      if(buffer.length>8*1024*1024)return fail()
      if(!buffer.includes('\n'))return
      try{
        const frame=JSON.parse(buffer.split('\n')[0])
        if(frame.id!==id||!frame.ok||!frame.result?.ok)return fail()
        resolve(frame.result)
        socket.destroy()
      }catch{fail()}
    })
  })
}

export async function history(sessionId,cursor){
  const {page}=await request('agentSession.history',{sessionId,direction:cursor?'before':'tail',cursor,limit:100})
  if(page.sessionId!==sessionId)throw Error('Wrong session')
  return page
}
