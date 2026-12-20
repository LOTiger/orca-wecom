import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {generateKeyPairSync,randomUUID} from 'node:crypto'
import {createServer} from 'node:net'
import {lstat,readFile,unlink} from 'node:fs/promises'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {repo,snapshot,readSnapshot} from './ses-cnb.mjs'
import {producer} from './ses-producer.mjs'
import {folder} from './ses-client.mjs'

const execute=promisify(execFile)
const ticketCli=process.env.ORCA_WECOM_TICKETING_CLI||process.env.ORCA_WECOM_CNB_CLI||'/opt/homebrew/bin/cnb'
const client=fileURLToPath(new URL('./ses-client.mjs',import.meta.url))
const flags=new Set(['--title','--body','--priority','--labels','--assignees','--start-date','--end-date'])
export function argumentsFor(args){
  if(!Array.isArray(args)||args.length>90)throw Error()
  const out=['issues','create-issue','--repo',repo,'-v']
  const seen=new Set()
  for(let i=0;i<args.length;i++){
    const flag=args[i]
    if(flag==='-v'||flag==='--verbose')continue
    if(flag==='--invisible'){out.push(flag);continue}
    const value=args[++i]
    if(typeof value!=='string'||!value.trim()||value.includes('\0'))throw Error()
    if(flag==='--repo'&&value===repo)continue
    if(!flags.has(flag)||seen.has(flag)&&!['--labels','--assignees'].includes(flag))throw Error()
    seen.add(flag)
    out.push(flag+'='+value)
  }
  if(!seen.has('--title')||!seen.has('--body'))throw Error()
  return out
}
async function create(args){
  const {stdout}=await execute('/opt/homebrew/bin/node',[ticketCli,...args],{timeout:90000,maxBuffer:2*1024*1024})
  return JSON.parse(stdout)
}

// Opt-in per installation. The socket never accepts an issue ID, recipient or status.
export const isTicketBot=name=>name==='工单助手'||name===['open','-ses助手'].join('')||name===process.env.ORCA_WECOM_TICKETING_BOT||name===process.env.ORCA_WECOM_CNB_BOT
export async function localSource(config,log,{dir=folder,write=create,read=id=>readSnapshot(id,true)}={}){
  if(!isTicketBot(config.bot))return
  let stat
  try{stat=await lstat(dir)}catch{return}
  if(!stat.isDirectory()||stat.uid!==process.getuid()||(stat.mode&0o077))return
  if((await readFile(join(dir,'bot'),'utf8')).trim()!==config.botId)return
  const scope={botId:config.botId,tenant:'local:'+config.id,wecom:config.id,pairing:config.deliveryId}
  const keys=generateKeyPairSync('ed25519')
  const turns=new Map()
  const path=join(dir,'local.sock')
  let active,scan,serial=Promise.resolve()
  const serially=fn=>{serial=serial.then(fn).catch(()=>log('工单本地服务启动失败'));return serial}
  async function check(ctx){
    const ids=await ctx.list()
    const result={ok:true,tracked:ids.length,checked:0,failed:0}
    // Rotate across runs if the queue exceeds the precheck budget.
    const end=Date.now()+95000
    const queue=ids.filter(id=>id>cursor).concat(ids.filter(id=>id<=cursor))
    while(queue.length&&Date.now()<end&&active===ctx){
      const batch=queue.splice(0,3)
      await Promise.all(batch.map(async id=>{
        try{
          await ctx.signer.refresh(id)
          result.checked++
        }catch{result.failed++}
      }))
      cursor=batch.at(-1)
    }
    result.ok=!result.failed&&!queue.length
    log('工单巡检 · 跟踪 '+ids.length+' · 检查 '+result.checked+' · 异常 '+result.failed)
    return result
  }
  let cursor=0
  async function handle(ctx,msg){
    if(ctx!==active)throw Error()
    if(msg.action==='check')return scan??=check(ctx).finally(()=>{scan=undefined})
    const turn=turns.get(msg.id)
    if(msg.action!=='create'||!turn?.request||Date.now()>turn.until)throw Error()
    const args=argumentsFor(msg.args)
    turns.delete(msg.id)
    const response=await write(args)
    const issue=Number(response?.data?.number)
    if(response?.status!==201||!Number.isSafeInteger(issue)||issue<1)throw Error()
    let tracking=false
    if(ctx===active){
      const {session,request}=turn
      const meta={session,request,botId:scope.botId}
      const baseline=snapshot(issue,{status:200,data:response.data})
      tracking=await ctx.signer.created(meta,{...meta,repo,operation:'issues.create-issue',result:'created',
        issue,receiptId:randomUUID(),at:Date.now(),baseline}).catch(()=>false)
      if(!tracking)log('工单创建成功，跟踪回执未登记')
    }
    return {issue,tracking}
  }
  return {...scope,byStatus:true,busy:()=>!!scan,cnbKey:keys.publicKey,
    subscribe(deliver,list){
      const ctx={signer:producer(scope,keys.privateKey,deliver,async id=>{
        const event=await read(id)
        if(!event||active!==ctx)throw Error()
        return event
      }),list}
      active=ctx
      const server=createServer(socket=>{
        socket.on('error',()=>{}).setTimeout(120000,()=>socket.destroy())
        let buffer=''
        socket.setEncoding('utf8').on('data',chunk=>{
          buffer+=chunk
          if(buffer.length>100000)return socket.destroy()
          if(!buffer.includes('\n'))return
          socket.pause()
          Promise.resolve().then(()=>handle(ctx,JSON.parse(buffer)))
            .then(result=>socket.end(JSON.stringify(result)),()=>socket.end('{"ok":false}'))
        })
      })
      server.on('error',()=>log('工单本地服务不可用'))
      serially(async()=>{
        if(active!==ctx)return
        const old=await lstat(path).catch(()=>null)
        if(old?.isSocket())await unlink(path)
        if(active!==ctx)return
        await new Promise((resolve,reject)=>{
          server.once('error',reject)
          server.listen(path,()=>{ctx.ready=true;log('工单跟踪已就绪');resolve()})
        })
      })
      return ()=>{
        if(active===ctx)active=undefined
        turns.clear()
        serially(()=>server.listening?new Promise(done=>server.close(done)):undefined)
      }
    },
    prepare(text,session){
      if(!active?.ready||!/(?:提|建|开|报)(?:交|建|个|一|张|一个|一下){0,3}(?:工单|单|issue)|(?:创建|新建|提交|提个|帮我提).{0,24}(?:工单|issue|需求|bug)|\/ses-mode\s+feedback/i.test(text))return
      const id=randomUUID().replaceAll('-','')
      const turn={session,until:Date.now()+900000}
      turns.set(id,turn)
      return {bind:request=>{turn.request=request},close:()=>turns.delete(id),
        hint:'仅当本轮已授权新建 工单 时，将 ticket-cli issues create-issue 替换为 /opt/homebrew/bin/node "'+client+'" create '+id+'，其余参数照旧，保留 --body 或 --body-file。成功后用原 ticket-cli 命令回读。结果不明勿重复创建。不要输出内部命令。'}
    }
  }
}
