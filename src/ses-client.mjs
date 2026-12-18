// Local Orca precheck and per-turn CNB client. No WeCom credentials or recipients.
import {createConnection} from 'node:net'
import {homedir} from 'node:os'
import {join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {readFile} from 'node:fs/promises'

export const folder=join(homedir(),'.config/orca-wecom-community/ses')
export function query(dir,request){
  return new Promise((resolve,reject)=>{
    const socket=createConnection(join(dir,'local.sock'))
    const fail=()=>{socket.destroy();reject(Error('服务不可用或结果未确认'))}
    let result=''
    socket.setTimeout(140000,fail)
    socket.once('error',fail).once('connect',()=>socket.write(JSON.stringify(request)+'\n'))
    socket.setEncoding('utf8').on('data',chunk=>{result+=chunk}).once('end',()=>{
      try{resolve(JSON.parse(result))}catch{fail()}
    })
  })
}
async function main([action,id,...args]){
  if(action==='check'||action==='precheck'){
    const result=await query(folder,{action:'check'})
    console.log(JSON.stringify(result))
    // Orca only launches a model on exit 0. All work is deterministic.
    return action==='precheck'||!result.ok?1:0
  }
  if(action!=='create'||!id)throw Error()
  const at=args.indexOf('--body-file')
  if(at>=0)args.splice(at,2,'--body',await readFile(args[at+1],'utf8'))
  const result=await query(folder,{action,id,args})
  if(!result.issue)throw Error()
  console.log(JSON.stringify({status:201,data:{number:String(result.issue)},tracking:result.tracking}))
  return 0
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  main(process.argv.slice(2)).then(code=>{process.exitCode=code}).catch(()=>{
    console.error(process.argv[2]==='create'?'未确认建单结果，请先核对 CNB，勿重复创建。':'工单检查未完成，请核对插件连接。')
    process.exitCode=1
  })
}
