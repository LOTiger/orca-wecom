import {mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {fork,execFileSync} from 'node:child_process'
import {once} from 'node:events'
import {resolve,join} from 'node:path'
import {tmpdir} from 'node:os'
import assert from 'node:assert/strict'

export async function start(t){
  assert.ok(process.env.TLS_CERT && process.env.TLS_KEY,'Run npm test in relay/')
  const dir=mkdtempSync(join(tmpdir(),'relay-fixture-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const creds=join(dir,'private')
  execFileSync(process.execPath,['provision.mjs',creds,'wss://127.0.0.1/orca-wecom/v1'])
  const child=fork(resolve('server.mjs'),[],{cwd:dir,env:{...process.env,
    HOST:'127.0.0.1',PORT:'0',VERIFIER_FILE:join(creds,'verifier.json')}})
  t.after(async()=>{
    if(child.exitCode!==null||child.signalCode)return
    const exit=once(child,'exit')
    child.kill()
    await exit
  })
  const [{port}]=await once(child,'message',{signal:AbortSignal.timeout(4000)})
  const url=new URL(readFileSync(join(creds,'client-address.txt'),'utf8').trim())
  url.port=String(port)
  return url.href
}
