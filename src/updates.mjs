import {verify,createDecipheriv,createHash} from 'node:crypto'
import {gunzipSync} from 'node:zlib'
import {mkdir,mkdtemp,writeFile,readFile,rename,lstat,readdir,rm} from 'node:fs/promises'
import {join,dirname,isAbsolute} from 'node:path'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {parseAddress} from './relay.mjs'

const pub=null
const run=promisify(execFile)
const max=3*1024*1024
export function newer(a,b){
  const parts=v=>{
    if(!/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(v))throw Error('version')
    return v.split('.').map(Number)
  }
  const x=parts(a),y=parts(b)
  return (x[0]-y[0]||x[1]-y[1]||x[2]-y[2])>0
}
export function unpack(bytes,key,publicKey=pub){
  const data=bytes.subarray(64)
  if(!publicKey||bytes.length>max||!verify(null,data,publicKey,bytes.subarray(0,64)))throw Error('signature')
  const secret=createHash('sha256').update('orca-wecom-release:'+key).digest()
  const dec=createDecipheriv('aes-256-gcm',secret,data.subarray(0,12))
  dec.setAuthTag(data.subarray(-16))
  const files=JSON.parse(gunzipSync(Buffer.concat([dec.update(data.subarray(12,-16)),dec.final()]),{maxOutputLength:8*1024*1024}))
  for(const [file,text] of Object.entries(files)){
    if(!/^(orca-plugin\.json|src\/[a-z0-9-]+\.(mjs|tsx))$/.test(file)||typeof text!=='string')throw Error('files')
  }
  const manifest=JSON.parse(files['orca-plugin.json'])
  if(manifest.id!=='lotiger-wecom'||manifest.main!=='src/worker.mjs'||!files[manifest.main]||!files['src/panel.tsx'])throw Error('identity')
  return {files,version:manifest.version}
}
async function download(address){
  if(!pub)throw Error('disabled')
  const {url,key}=parseAddress(address)
  const response=await fetch(url.replace(/^wss:/,'https:')+'/release',{redirect:'error',signal:AbortSignal.timeout(20000)})
  if(!response.ok)throw Error('unavailable')
  let total=0
  const chunks=[]
  for await(const chunk of response.body){
    total+=chunk.length
    if(total>max)throw Error('size')
    chunks.push(chunk)
  }
  return unpack(Buffer.concat(chunks),key)
}
const marker='orca-wecom-managed-v1'
const command=(...args)=>run('/opt/homebrew/bin/orca',['plugin',...args,'--environment','local','--json'],{timeout:90000})
export async function stage(files,version,root){
  const dir=await mkdtemp(join(root,'.wecom-'+version+'-'))
  await mkdir(join(dir,'src'))
  for(const [path,text] of Object.entries(files))await writeFile(join(dir,path),text,{flag:'wx'})
  await writeFile(join(dir,'managed.txt'),marker)
  return dir
}
export async function replace(dir,version,next,install,ready){
  if(!dir||!isAbsolute(dir)||(await lstat(dir)).isSymbolicLink()||
    (await readFile(join(dir,'managed.txt'),'utf8'))!==marker||
    (await readdir(dir)).some(x=>!['src','managed.txt','orca-plugin.json','.DS_Store'].includes(x)))throw Error('source')
  const manifest=JSON.parse(await readFile(join(dir,'orca-plugin.json'),'utf8'))
  if(manifest.id!=='lotiger-wecom'||manifest.version!==version||!newer(next.version,version))throw Error('source')
  const temp=await stage(next.files,next.version,dirname(dir))
  const backup=temp+'.previous'
  if(!await ready()){await rm(temp,{recursive:true,force:true});throw Error('busy')}
  await rename(dir,backup)
  try{await rename(temp,dir)}catch(e){await rename(backup,dir);throw e}
  try{await install()}catch(e){
    await rename(dir,temp)
    await rename(backup,dir)
    if(e.message==='busy')await rm(temp,{recursive:true,force:true})
    throw e
  }
}
// No await between checking every account and closing its input. A message
// received during either rename must leave the old worker in charge.
export function pauseForUpdate(active){
  const accounts=[...active.values()]
  if(!accounts.every(account=>account.idle()))throw Error('busy')
  for(const account of accounts)account.stop()
  return ()=>Promise.all(accounts.filter(a=>active.get(a.config.botId)===a).map(a=>a.start()))
}
export async function updater(orca,address,active,{fetchRelease=download,invoke=command,wait=()=>new Promise(resolve=>setTimeout(resolve,2000))}={}){
  const idle=()=>[...active.values()].every(account=>account.idle())
  const {version}=JSON.parse(await readFile(new URL('../orca-plugin.json',import.meta.url),'utf8'))
  let enabled=await orca.storage.get('auto-update')!==false
  let message='',running=false,stopped=false,started=false
  const state=()=>({version,enabled,message,running})
  function show(text){
    message=text
    if(!stopped)orca.panels.post('release',state())
  }
  async function check(manual=false){
    if(stopped||running||started||(!manual&&!enabled))return state()
    running=true
    let resume
    try{
      if(fetchRelease===download&&!pub){show('此版本未配置更新公钥');return}
      const current=await address()
      if(!current){show('尚未配置中转服务器');return}
      show('正在检查更新…')
      const next=await fetchRelease(current)
      if(!newer(next.version,version)){show('已是最新版本');return}
      const allowed=()=>!stopped&&(enabled||manual)
      while(allowed()){
        if(!idle()){
          show('等回复发完并空闲 15 秒后自动更新')
          await wait()
          continue
        }
        const list=JSON.parse((await invoke('list')).stdout).result.plugins
        const source=list.find(x=>x.pluginKey==='local.lotiger-wecom'&&x.version===version)?.source
        if(source?.kind!=='local-path')throw Error('source')
        if(current!==await address()||!allowed())return
        if(!idle())continue
        try{
          await replace(source.reference,version,next,()=>{
            if(!allowed())throw Error('busy')
            resume=pauseForUpdate(active)
            started=true
            show('正在安装 '+next.version)
            return invoke('update','local.lotiger-wecom')
          },()=>allowed()&&idle())
          return
        }catch(e){
          if(e.message!=='busy'||resume)throw e
        }
      }
    }catch(e){
      started=false
      if(resume&&!stopped)await resume()
      const text=e.message==='source'||e.code==='ENOENT'?'请从自动更新安装包安装一次':e.code===3?'需要在 Orca 确认更新':e.message==='signature'?'更新签名无效，已拒绝安装':'更新失败，保留当前版本'
      show(text)
      orca.log(text)
    }finally{running=false;show(message)}
  }
  orca.panels.handle('release',state)
  orca.panels.handle('releaseCheck',()=>{void check(true)})
  orca.panels.handle('releaseToggle',async value=>{
    enabled=value===true
    await orca.storage.set('auto-update',enabled)
    show('')
    if(enabled)void check()
  })
  const first=setTimeout(()=>void check(),30000)
  const timer=setInterval(()=>void check(),3600000)
  return ()=>{stopped=true;clearTimeout(first);clearInterval(timer)}
}
