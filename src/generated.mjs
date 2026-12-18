import {homedir} from 'node:os'
import {join,relative} from 'node:path'
import {realpath,writeFile,open} from 'node:fs/promises'
import {constants} from 'node:fs'
import {history} from './orca-questions.mjs'
import {allocate,parseOutgoing,maxExportBytes} from './outgoing.mjs'
import {digest} from './followups.mjs'

const generatedRoot=join(homedir(),'.codex/generated_images')
const content=i=>(i.body.blocks||[]).filter(b=>b.type==='text').map(b=>b.text).join('\n')
export function generatedPath(page,job,answer){
  if(page.sessionId!==job.session||!job.contact)return
  const items=page.items.filter(i=>i.agentId===undefined)
  const matches=items.filter(i=>i.body.role==='user'&&!i.body.from&&digest(content(i))===job.prompt)
  if(matches.length!==1)return
  const tail=items.slice(items.indexOf(matches[0])+1)
  const end=tail.findIndex(i=>i.body.role==='user')
  const turn=end<0?tail:tail.slice(0,end)
  const final=turn.findLast(i=>i.body.role==='assistant'&&content(i).trim())
  const turnId=final?.turnScope?.turnItemId
  if(!turnId||content(final).trim()!==answer.trim())return
  const image=turn.findLast(i=>i.body.role==='assistant'&&i.turnScope?.turnItemId===turnId&&
    i.body.blocks?.some(b=>b.type==='text'&&b.presentation==='generated-image'))
  return image?.body.blocks.findLast(b=>b.type==='image-ref')?.path
}

export async function stageGenerated(job,answer,read=history,root=generatedRoot,base){
  if(!job.contact||parseOutgoing(answer,job.contact.exportId,base).files.length)return
  const path=generatedPath(await read(job.session),job,answer)
  if(!path)return
  if(!/^[a-f0-9-]{36}\/(?:exec-|ig_)[a-zA-Z0-9_-]+\.png$/.test(relative(root,path))||
     await realpath(path)!==path)throw Error('Unexpected generated path')
  const f=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try{
    const stat=await f.stat()
    if(!stat.isFile()||stat.nlink!==1||stat.size>maxExportBytes)throw Error('Invalid generated image')
    const buffer=await f.readFile()
    if(buffer.length!==stat.size||buffer.subarray(0,8).toString('hex')!=='89504e470d0a1a0a')throw Error('Invalid PNG')
    const out=await allocate(base)
    await writeFile(join(out.dir,'生成图片.png'),buffer,{flag:'wx',mode:0o600})
    return out.id
  }finally{await f.close()}
}
