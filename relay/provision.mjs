import {randomBytes,createHash} from 'node:crypto'
import {mkdirSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'

const [directory,endpoint]=process.argv.slice(2)
const url=new URL(endpoint)
if(!directory || url.protocol!=='wss:' || url.username || url.password ||
    url.pathname!=='/orca-wecom/v1' || url.href.includes('#') || url.href.includes('?'))
  throw Error('Expected a new directory and wss://host[:port]/orca-wecom/v1')
const key=randomBytes(32).toString('hex')
const verifier=createHash('sha256').update('login'+key).digest('hex')
mkdirSync(directory,{mode:0o700})
const save=(name,text)=>writeFileSync(join(directory,name),text+'\n',{mode:0o600,flag:'wx'})
save('client-address.txt',url.href+'#'+key)
save('verifier.json',JSON.stringify({verifier}))
