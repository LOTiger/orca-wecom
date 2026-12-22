import {history} from './orca-questions.mjs'
import {digest} from './followups.mjs'

const bodyText=b=>(b.blocks||[]).filter(v=>v.type==='text').map(v=>v.text).join('\n')
export function currentCard(page,hash){
  const {items,sessionId,epoch,fence}=page
  const pos=items.findLastIndex(i=>i.agentId===undefined&&i.body.kind==='message'&&i.body.role==='user')
  if(pos<0||digest(bodyText(items[pos].body))!==hash)return
  const asyncQs=[],ids=[]
  for(const item of items.slice(pos+1)){
    const {itemId,revision,body:b}=item
    if(item.agentId!==undefined||b.from)continue
    if(b.kind==='approval'&&b.resolution?.state==='pending')return
    if(b.kind==='question'&&b.resolution?.state==='pending'&&page.actionablePromptIds?.includes(itemId)){
      const qs=b.questions??[{id:b.freeTextQuestionId||'q1',question:b.question,options:b.options,freeTextQuestionId:b.freeTextQuestionId}]
      return {mode:'native',sessionId,fence,itemId,revision,qs,
        key:digest(JSON.stringify([epoch,itemId,revision,qs]))}
    }
    if(b.kind!=='message'||b.role!=='assistant')continue
    for(const block of b.blocks||[]){
      if(block.type!=='tool-call'||block.name!=='request_user_input_async'||!Array.isArray(block.input?.questions))continue
      if(ids.includes(block.callId||itemId))continue
      ids.push(block.callId||itemId)
      for(const q of block.input.questions){
        if(typeof q.title!=='string'||!q.title.trim())continue
        asyncQs.push({id:'q'+(asyncQs.length+1),question:q.title,freeTextQuestionId:'text',
          options:(q.options||[]).filter(o=>typeof o==='string').map((label,n)=>({label,id:String(n+1)}))})
      }
    }
  }
  if(asyncQs.length)return {mode:'async',sessionId,qs:asyncQs,key:digest(JSON.stringify([epoch,ids,asyncQs]))}
}
export function formatCard(card,group){
  const qs=card.qs.map((q,i)=>{
    const lines=[(card.qs.length>1?'第 '+(i+1)+' 题 · ':'')+q.question+(q.multiSelect?'（可多选）':'')]
    for(const [n,o] of q.options.entries())lines.push((n+1)+'. '+o.label+(o.description?' — '+o.description:''))
    return lines.join('\n')
  })
  const hints=[]
  if(card.qs.some(q=>q.options.length))hints.push('回复选项序号')
  if(card.qs.some(q=>q.multiSelect))hints.push('多选用逗号分隔')
  if(card.qs.some(q=>q.freeTextQuestionId))hints.push('可直接输入文字')
  if(qs.length>1)hints.push('每题一行，按顺序回答')
  return ['**请补充信息**',...qs,(group?'请原提问人 @ 本机器人，':'')+hints.join('，')+'。'].join('\n\n')
}
export function parseAnswers(card,text){
  const lines=card.qs.length===1?[text.trim()]:text.trim().split(/\r?\n/)
  if(lines.length!==card.qs.length)return
  const answers=[],quotes=[]
  for(const [i,q] of card.qs.entries()){
    const line=lines[i].trim()
    if(!line)return
    let picks=[]
    const exact=q.options.find(o=>o.label===line)
    if(exact)picks=[exact]
    else if(q.options.length && /^\d+(?:\s*[,，、 ]\s*\d+)*$/.test(line)){
      picks=[...new Set(line.split(/[\s,，、]+/).map(n=>q.options[Number(n)-1]))]
      if(picks.some(o=>!o)||(!q.multiSelect&&picks.length>1))return
    }
    if(!picks.length&&!q.freeTextQuestionId)return
    answers.push({questionId:q.id,optionIds:picks.map(o=>o.id),...(!picks.length?{other:line}:{})})
    quotes.push('> '+q.question.replace(/[\r\n]+/g,' ')+'\n\n'+(picks.length?picks.map(o=>o.label).join(', '):line))
  }
  return {answers,quote:quotes.join('\n\n')}
}

export const staleQuestion='原问题已处理或已变化，这次没有提交答案。请回复最新提问，或直接说明要处理的事项。'
const normalizeQuote=text=>text.replace(/[*\s]/gu,'').normalize('NFC')

export function questions(orca,config,targetFor,send,alive,read=history,submit=()=>{},display=()=>''){
  const prefix='question-'+config.deliveryId+'-'
  const store=orca.storage
  const watches=new Map(),locks=new Map(),cards=new Map()
  const cardKey=c=>prefix+(c.group?digest(c.room+':'+c.user):c.room)
  async function forget(key){cards.delete(key);await store.delete(key)}
  function held(room,slot,user){
    for(const [key,c] of cards){
      if(c.until<Date.now()){cards.delete(key);continue}
      if(c.contact.room===room&&(c.contact.slot||'')===slot&&c.contact.user!==user)return true
    }
    return false
  }
  let timer,online=false
  const live=()=>online&&alive()
  function serial(key,fn){
    const prev=locks.get(key)||Promise.resolve()
    const next=prev.catch(()=>{}).then(fn)
    locks.set(key,next)
    return next.finally(()=>{if(locks.get(key)===next)locks.delete(key)})
  }
  function watch(job,storageKey){
    if(job.contact&&job.until>Date.now())watches.set(job.prompt,{...job,storageKey})
  }
  async function scan(job,final,answer){
    if(!job.contact||!live())return
    const {group}=job.contact
    const key=cardKey(job.contact)
    return serial(key,async()=>{
      if(!live()||job.until<Date.now()||(!final&&!watches.has(job.prompt)))return
      const page=await read(job.session)
      const card=currentCard(page,job.prompt)
      if(!card)return
      const existing=await store.get(key)
      if(existing?.card===card.key&&existing.sent)return
      const target=await targetFor(job.session)
      if(!target||digest(target)!==job.route||!live())return
      const record={session:job.session,contact:job.contact,prompt:job.prompt,route:job.route,card:card.key,mode:card.mode,until:job.until}
      const plain=card.qs.length===1&&!card.qs[0].options.length
      const text=plain&&answer?.includes(card.qs[0].question)
        ? (group?'请原提问人 @ 本机器人，直接回复上面的问题。':'直接在这里回复即可继续。')
        : formatCard(card,group)
      await store.set(key,record)
      if(!live())return
      const author=group&&display(job.contact)
      const label=author?author+'，请确认：\n':''
      const clean=await send(target,label+text,'reply-question-'+digest(job.session+':'+card.key))
      await store.set(key,{...record,sent:true})
      if(group)cards.set(key,record)
      if(typeof clean==='function')await clean()
      orca.log('企微问题已送达 · '+card.mode)
    })
  }
  async function finish(job,answer){
    watches.delete(job.prompt)
    if(job.contact)await scan(job,true,answer).catch(()=>orca.log('问题同步未完成'))
  }
  async function poll(){
    for(const job of watches.values()){
      if(!live())break
      if(job.until<Date.now()||!await store.get(job.storageKey)){watches.delete(job.prompt);continue}
      if(!locks.has(cardKey(job.contact)))await scan(job,false).catch(()=>{})
    }
  }
  async function start(){
    online=true
    timer??=setInterval(()=>poll().catch(()=>{}),3000)
    for(const key of await store.keys()){
      if(key.startsWith('reply-'+config.deliveryId+'-')){
        const job=await store.get(key)
        if(job)watch(job,key)
      }else if(key.startsWith(prefix)){
        const record=await store.get(key)
        if(!record?.contact||record.until<Date.now()){await forget(key);continue}
        if(!record.contact.group||record.stale)continue
        const dest=cardKey(record.contact)
        if(key!==dest){
          if(!await store.get(dest))await store.set(dest,record)
          await store.delete(key)
        }
        cards.set(dest,await store.get(dest))
      }
    }
    await poll()
  }
  function stop(){online=false;clearInterval(timer);timer=undefined;watches.clear()}
  async function intercept(room,user,input,quote){
    const key=cardKey({room:room.key,group:room.group,user:digest(user)})
    return serial(key,async()=>{
      const record=await store.get(key)
      if(!live())return
      const text=(room.group?input.replace(/^@\S+\s+/u,''):input).trim()
      const numeric=/^[\d,，、\s]+$/.test(text)
      const quoted=normalizeQuote(quote?.text?.content||quote?.markdown?.content||'')
      const quotedCard=quoted.includes('请补充信息')
      if(!record?.sent){
        if(room.group&&/^[\d,，、 ]+$/.test(text)&&Array.from(cards.values()).some(c=>c.contact.room===room.key&&c.until>Date.now()))
          return {reply:'请由原提问人回答。'}
        if(quotedCard&&numeric)return {reply:staleQuestion}
        return
      }
      if(record.until<=Date.now()){
        await forget(key)
        if(numeric||quotedCard)return {reply:'原问题已过期，未提交答案。请直接说明事项和选择，我会重新核对。'}
        return
      }
      if(record.stale){
        await forget(key)
        if(numeric||quotedCard)return {reply:staleQuestion}
        return
      }
      if(record.route!==digest(room.target)||await targetFor(record.session)!==room.target)return {reply:staleQuestion}
      const page=await read(record.session)
      const card=currentCard(page,record.prompt)
      if(!card||card.key!==record.card){
        await forget(key)
        if(numeric||quotedCard||record.mode==='native')return {reply:staleQuestion}
        return
      }
      if(record.contact.user!==digest(user)){
        if(card.mode==='native'||/^[\d,，、 ]+$/.test(text)||card.qs.some(q=>q.options.some(o=>o.label===text)))return {reply:'请由原提问人回答。'}
        return
      }
      if(card.mode==='async'&&text.startsWith('/新问题 ')){
        await forget(key)
        return {message:text.slice(5)}
      }
      if(!text&&card.mode==='async')return
      if(!text)return {reply:'请用文字或选项序号回答当前问题。'}
      // A number quoted from an older card must never select a new option.
      if(numeric&&quotedCard&&!quoted.endsWith(normalizeQuote(formatCard(card,room.group))))
        return {reply:staleQuestion}
      const parsed=parseAnswers(card,text)
      if(!parsed)return {reply:'没有匹配到答案，请按下面的格式再回复一次。\n\n'+formatCard(card,room.group)}
      if(!live())return
      if(card.mode==='native'){
        return {reply:'这是 Orca 原生问题，请在 Orca 窗口中直接回答。企业微信桥接不会修改 Orca 的原生问题。'}
      }
      const same=c=>c?.sent&&!c.stale&&c.card===record.card&&c.session===record.session&&
        c.prompt===record.prompt&&c.route===record.route&&c.contact?.user===record.contact.user
      return {message:'以下是对上一轮问题的回答，请继续原任务。\n\n'+parsed.quote,session:record.session,
        stillCurrent:()=>serial(key,async()=>{
          const current=await store.get(key)
          if(!live()||!same(current))return false
          if(current.until<=Date.now()){await forget(key);return false}
          if(await targetFor(record.session)!==room.target)return false
          if(currentCard(await read(record.session),record.prompt)?.key===card.key)return true
          // Release the slot but let a late bare number get a stale-card reply.
          cards.delete(key)
          await store.set(key,{...current,stale:true})
          return false
        }),
        consumed:()=>serial(key,async()=>{if(same(await store.get(key)))await forget(key)})}
    })
  }
  return {start,stop,watch,poll,finish,intercept,held,busy:()=>locks.size>0}
}
