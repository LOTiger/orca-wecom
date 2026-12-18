import {parseOutgoing} from './outgoing.mjs'
import {createHash} from 'node:crypto'
const limit=4000
const bytes=s=>Buffer.byteLength(s,'utf8')
const fence=/^ {0,3}(`{3,}|~{3,})([^\n]*)/gm

// Leave space for closing/reopening fenced blocks.
export function splitMarkdown(text) {
  if(bytes(text)<=limit) return [text]
  const chunks=[]
  let open='', start=0
  while(start<text.length) {
    const prefix=open ? open+'\n' : ''
    let remaining=limit-48-bytes(prefix)
    let end=start,line=0,paragraph=0,sentence=0
    for(;end<text.length;) {
      const ch=String.fromCodePoint(text.codePointAt(end))
      remaining-=bytes(ch)
      if(remaining<0) break
      end+=ch.length
      if(ch==='\n') {
        line=end
        if(text[end-2]==='\n') paragraph=end
      } else if(/[。！？； ]/.test(ch)) sentence=end
    }
    if(end<text.length) {
      const mid=start+(end-start)*0.55
      let cut=paragraph>mid?paragraph:line>mid?line:sentence>mid?sentence:end
      const head=text.slice(start,cut)
      const heading=head.match(/(?:^|\n)(#{1,6} [^\n]+\n\s*)$/)
      if(heading && head.length>heading[1].length) cut-=heading[1].length
      // A link may cross the byte boundary even when its line has no whitespace.
      const window=text.slice(start,end+limit)
      for(const m of window.matchAll(/!?\[[^\]\n]*\]\((?:[^()\n]|\([^()\n]*\))*\)|https?:\/\/[^\s<>]+/g)) {
        const a=start+m.index,b=a+m[0].length
        if(a<cut && cut<b) {
          if(a>start) cut=a
          else if(b<=end) cut=b
          break
        }
      }
      end=cut
    }
    const piece=text.slice(start,end)
    for(const m of piece.matchAll(fence)) {
      if(!open) open=m[1].slice(0,3)+(/^[\w+-]{1,30}$/.test(m[2])?m[2]:'')
      else if(m[1][0]===open[0] && !m[2].trim()) open=''
    }
    const suffix=open && end<text.length ? '\n'+open.slice(0,3) : ''
    chunks.push(prefix+piece+suffix)
    start=end
  }
  return chunks
}

// Acknowledged chunks of a scheduled run survive reconnects. Store no message text.
export function multipart(orca,scope,post,media,base) {
  const queues=new Map()
  const progress=new Map()
  async function deliver(target,text,id,first,exportId,files) {
    const reply=exportId&&media?parseOutgoing(text,exportId,base):{text,files:[]}
    if(exportId&&media&&files?.length&&!reply.files.length)reply.files=files
    const parts=splitMarkdown(reply.text)
    const total=parts.length+reply.files.length
    const key=id && (parts.length>1 || id.startsWith('reply-')) ? 'parts-'+createHash('sha256').update(JSON.stringify([scope,target,id,text])).digest('hex').slice(0,40) : ''
    let index=key ? (progress.get(key) || await orca.storage.get(key) || 0) : 0
    for(;index<total;index++) {
      if(index>=parts.length)await media(target,exportId,reply.files[index-parts.length])
      else if(index===0 && first) await first(parts[index])
      else await post(target,parts[index])
      if(index<parts.length&&parts.length>1) orca.log('企微分段确认 '+(index+1)+'/'+parts.length)
      if(key) {
        progress.set(key,index+1)
        await orca.storage.set(key,index+1)
      }
    }
    if(key) {
      progress.delete(key)
      return ()=>orca.storage.delete(key)
    }
  }
  return function send(target,text,id,first,exportId,files) {
    const prior=queues.get(target)||Promise.resolve()
    const task=prior.catch(()=>{}).then(()=>deliver(target,text,id,first,exportId,files))
    queues.set(target,task)
    return task.finally(()=>{if(queues.get(target)===task) queues.delete(target)})
  }
}
