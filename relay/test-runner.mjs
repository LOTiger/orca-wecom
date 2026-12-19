import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {execFileSync,spawnSync} from 'node:child_process'

const root=mkdtempSync(join(tmpdir(),'relay-tls-'))
try{
  const cert=join(root,'cert.pem'),key=join(root,'key.pem')
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1',
    '-subj','/CN=localhost','-addext','subjectAltName=IP:127.0.0.1',
    '-keyout',key,'-out',cert],{stdio:['ignore','ignore','pipe']})
  const run=spawnSync(process.execPath,['--test','meeting-cases.mjs','presence-cases.mjs'],{
    stdio:'inherit',env:{PATH:process.env.PATH,HOME:root,TLS_CERT:cert,TLS_KEY:key,NODE_EXTRA_CA_CERTS:cert}
  })
  process.exitCode=run.status??1
}finally{rmSync(root,{recursive:true,force:true})}
