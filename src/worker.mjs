import {dailyBindings} from './daily.mjs'
import {ownerFollowups,ownerTurns} from './owner-followups.mjs'
import {localSource,isTicketBot} from './ses-local.mjs'
import {sesNotices} from './ses-notices.mjs'
import {table} from './table.mjs'
import {groupWork} from './group-work.mjs'
import {stageGenerated} from './generated.mjs'
import {allocate,mediaSender,sweepExports} from './outgoing.mjs'
import {questions,staleQuestion} from './questions.mjs'
import {recovery,answerFor} from './recovery.mjs'
import {parseAddress} from './relay.mjs'
import {cooperation,settings,discussion} from './cooperation.mjs'
import {digest,followups,initial,workers} from './followups.mjs'
import {multipart} from './multipart.mjs'
import { reminderDelivery, schedulingHint } from './reminders.mjs'
import { route, resolveBot, channel } from './conversations.mjs'
import { clean, limit, prepare } from './attachments.mjs'
import {employee} from './directory.mjs'
import {directoryFor} from './identity.mjs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { randomBytes, randomUUID } from 'node:crypto'
import { WSClient } from './sdk.mjs'

const execute = promisify(execFile)
async function cli(...args) {
  const { stdout } = await execute('/opt/homebrew/bin/orca', [...args, '--environment','local','--json'],
    { timeout: 195000, maxBuffer: 4194304 }).catch(error => {
      // Wait can return a structured non-success status on exit 1 or 2.
      if (args[1] === 'wait' && [1,2].includes(error.code) && error.stdout) return error
      throw error
    })
  const response = JSON.parse(stdout)
  if (!response.ok) throw Error('Orca command failed')
  return response.result
}

async function home(bot,cli) {
  const result = await cli('bot','chats','--bot',bot)
  const chat = result.chats.find(c => c.home && c.homeOf === 'owner' && !c.closed)
  if (!chat) throw Error('Missing home')
  return chat.id
}

// Orca history has text but no request IDs. Keep identical turns distinct
// using chat time, with fractional seconds only for a burst.
let lastTime=0
function chatTime(){
  const now=Math.max(Date.now(),lastTime+1)
  const burst=Math.floor(now/1000)===Math.floor(lastTime/1000)
  lastTime=now
  const local=new Date(now+8*3600000).toISOString()
  return local.slice(0,burst?23:19).replace('T',' ')
}

export async function ask(session, text, sender, call = cli, follow, receipt, completed, background='', contact) {
  const target = 'orca_session_id:' + session
  const time=receipt?' · '+chatTime():''
  const prompt = '【企业微信' + sender + time + '】\n' + schedulingHint(text,session) + background + text
  const before = follow ? await workers(call) : []
  const sent = await call('agent','send',target,prompt)
  const request = sent.requestId ?? sent.receipt?.requestId
  if (!request) throw Error('Missing receipt')
  if(receipt)await receipt(request,prompt)
  let result
  for (let attempt = 0; attempt < 5; attempt++) {
    result = await call('agent','wait',request,'--timeout','180')
    if (result.status !== 'timed_out') break
  }
  if (result.status !== 'done' || result.outcome !== 'success' || result.turn !== 'own') throw Error('Incomplete turn')
  // Optional notification work never blocks chat delivery or outbox recovery.
  if(completed)void Promise.resolve().then(()=>completed(result)).catch(()=>{})
  const { entries,orcaSessionId } = await call('agent','read',target,'--limit','100')
  if(contact?.boundGroup){
    if(result.requestId && result.requestId!==request || result.orcaSessionId && result.orcaSessionId!==session ||
       orcaSessionId && orcaSessionId!==session)throw Error('Turn mismatch')
    contact.confirmed=result.requestId===request && result.orcaSessionId===session && orcaSessionId===session
  }
  const reply = initial(entries,prompt)
  if(contact?.confirmed && answerFor(entries,digest(prompt))!==reply)throw Error('Ambiguous turn')
  if (follow) {
    const ids = (await workers(call)).filter(id=>!before.includes(id))
    if (ids.length) await follow({session,ids,prompt:digest(prompt),first:digest(reply),until:Date.now()+1800000})
  }
  return reply
}

// The SDK rejects with the ACK frame for business errors, and Error for timeouts.
export function issueSender(ws,alive,verifiedTarget,log,identify=async()=>''){
  async function push(target,chat_type,content){
    if(!alive())throw Error('Disconnected')
    const ack=await ws.sendMessage(target,{chat_type,msgtype:'markdown',markdown:{content}})
    if(ack?.errcode!==0)throw ack??Error('Missing ACK')
    return ack
  }
  return async(user,text,group,current,completed=false)=>{
    let rejection
    if(!completed||!group){
      try{return await push(user,1,text)}
      catch(error){
        const code=error?.errcode
        const rejected=Number.isInteger(code)&&code>0&&error.headers?.req_id
        if(!rejected||!group||!current()||!alive()||/^all$/i.test(user)||
           [45009,45033,45047].includes(code)){
          log('工单私聊未确认，未转群')
          throw error
        }
        rejection=error
      }
    }
    if(/^all$/i.test(user)||!current()||!alive())throw Error('Invalid recipient')
    // Long-connection Markdown renders mention markup literally. Never put a routing ID in content.
    let name=''
    try{name=(await identify(user)).trim()}catch{}
    const prefix=name&&!name.toLowerCase().includes(user.toLowerCase())&&
      /^[\p{L}][\p{L} .·（）()-]{0,39}$/u.test(name)?name+'，你提交的 ':''
    if(await verifiedTarget(group.session)!==group.chatid||!current()||!alive()){
      log('工单原群会话已变化，未转群')
      if(completed&&current()&&alive())return push(user,1,text)
      throw rejection??Error('Inactive session')
    }
    try{
      const ack=await push(group.chatid,2,prefix+text)
      log(completed?'企微已接收原群完成提醒':'工单私聊被拒 · '+rejection.errcode+' · 企微已接收原群提醒')
      return ack
    }catch(failure){
      log('工单原群提醒未确认，不重复发送')
      throw failure
    }
  }
}

const nativeCLI=cli
function connection(orca,config,notify,pair,Client,{cli,resolveBot,senderName,readQuestions,submitQuestion,local,sesSource,readOwnerTurns}) {
  let notices
  try{notices=sesNotices(orca.secrets,config,sesSource)}
  catch{orca.log('工单通知配置无效，已停用')}
  let client, reminders, native, tails, replies, prompts, coop, resetRelay, relayStatus, roster
  let idle=()=>true,connecting=false
  let status = '正在连接'
  const names=directoryFor(orca.secrets,config.deliveryId,async user=>{
    try {
      const result=await senderName(user,config.botId)
      orca.log((result?'企微通讯录唯一匹配':'企微通讯录无唯一匹配')+' · '+config.botId.slice(0,8))
      return result
    } catch(error) {
      orca.log('通讯录查询失败，一分钟后可重试')
      throw error
    }
  })
  const identify=user=>user ? names.resolve(user,route(config.id,{chattype:'single',from:{userid:user}}).key)
    .catch(()=>{orca.log('读取成员姓名失败');return ''}) : ''
  const recentKey = 'recent-' + config.deliveryId
  function stop() {
    notices?.stop()
    resetRelay=relayStatus=roster=undefined
    coop?.stop()
    coop=undefined
    prompts?.stop()
    replies?.stop()
    reminders?.stop()
    tails?.stop()
    const old = client
    client = native = undefined
    old?.disconnect()
  }
  function show(value) {
    status = value
    notify()
  }
  async function connect() {
    stop()
    show('正在连接 · ' + config.bot)
    const bot = await resolveBot(config,cli)
    config.bot = bot.name
    if((process.env.ORCA_WECOM_TICKETING_REPO||process.env.ORCA_WECOM_CNB_REPO)&&cli===nativeCLI&&!sesSource&&isTicketBot(config.bot)){
      try{
        sesSource=await localSource(config,value=>orca.log(value))
        if(sesSource)notices=sesNotices(orca.secrets,config,sesSource)
      }catch{orca.log('工单跟踪配置不可用')}
    }
    const bridge = channel(bot,orca.storage,cli)
    const journal=await table()
    if(journal)journal.local=local
    const record=(session,text,tag)=>journal?.record(session,{name:bot.name,text,tag})
    native = bridge
    orca.panels.post('changed',bot.id)
    const known = await names.list().catch(()=>[])
    const ownerKey = config.user && route(config.id,{chattype:'single',from:{userid:config.user}}).key
    let name = known.find(row=>row.value===ownerKey)?.name || ''
    orca.log('已载入成员姓名 · ' + bot.id.slice(0,8) + ' · ' + known.filter(row=>row.name).length)
    const quiet = () => {}
    const ws = new Client({ botId: config.id, secret: config.secret, maxReconnectAttempts:-1,
      logger: { debug: quiet, info: quiet, warn: quiet, error: quiet } })
    client = ws
    const post = async (target,content) => {
      if (client !== ws || !ws.isConnected) throw Error('Disconnected')
      const group=route(config.id,{chattype:'group',chatid:target})
      const isGroup=group&&await orca.storage.get('chat-'+bot.id+'-'+group.key)
      if(client!==ws||!ws.isConnected)throw Error('Disconnected')
      try{
        return await ws.sendMessage(target,{...(isGroup?{chat_type:2}:{}),msgtype:'markdown',markdown:{content}})
      }catch(error){
        if(isGroup&&!Number.isInteger(error?.errcode))
          throw Object.assign(Error('Unknown group ACK'),{unconfirmed:true})
        throw error
      }
    }
    const ownerHome=async session=>{
      if(client!==ws || !ws.isConnected)return false
      const {chats}=await cli('bot','chats','--bot',bot.id,'--all')
      const homes=chats.filter(c=>c.home && c.homeOf==='owner' && !c.closed)
      return client===ws && ws.isConnected && homes.length===1 && homes[0].id===session
    }
    const send = multipart(orca,config.deliveryId,post,
      mediaSender(ws,()=>client===ws&&ws.isConnected,post,value=>orca.log(value)))
    const rosterFor=await dailyBindings().catch(()=>{orca.log('日会名单读取失败');return ()=>undefined})
    const delivery = reminderDelivery(orca,cli,bot,config,send,async(session,target,id,content,daily)=>{
      const room=route(config.id,{chattype:'group',chatid:target})
      const parent=await orca.storage.get('chat-'+bot.id+'-'+room.key)
      const lane=await orca.storage.get('parallel-parent-'+session)
      if(!parent||client!==ws||session!==parent&&!(lane?.parent===parent&&lane.room===room.key))return
      if(!daily?.resume){
        record(parent,content,'定时发言 · 已送达')
        groups.published(room,content)
      }
      if(daily&&parent!==session)return true
      return coop?.scheduled(parent,target,id,content,text=>send(target,text),daily)
    },(job,target)=>rosterFor(job,route(config.id,{chattype:'group',chatid:target}),bot.name))
    const ownerRead=readOwnerTurns||(cli===nativeCLI?ownerTurns:null)
    const privateFollow=ownerRead&&ownerFollowups(orca,cli,config,bot,ownerRead,
      async session=>config.botId===bot.id&&await ownerHome(session)&&
        await delivery.targetFor(session)===config.user,
      (target,content)=>{
        if(!alive())throw Error('Disconnected')
        return ws.sendMessage(target,{chat_type:1,msgtype:'markdown',markdown:{content}})
      })
    const later = followups(orca,cli,config,delivery.targetFor,send,privateFollow)
    async function verifiedTarget(session,job){
      const target=await delivery.targetFor(session)
      if(!target)return
      const {chats}=await cli('bot','chats','--bot',bot.id,'--all')
      const chat=chats.find(c=>c.id===session)
      if(!chat)return
      // Orca can evict a completed session before the final stream frame.
      // Only a proven direct request may still use its exact original group.
      if(job?.contact?.boundGroup){
        const room=route(config.id,{chattype:'group',chatid:target})
        if(chat.home || !job.contact.group || job.session!==session || job.route!==digest(target) ||
           job.contact.room!==room.key)return
        const parent=await orca.storage.get('chat-'+bot.id+'-'+room.key)
        if(chat.closed){
          if(chat.reason!=='ended'||!job.contact.confirmed||
             !job.request||!job.prompt||!job.answer)return
        }
        if(parent===session || await bridge.matchesParallel(session,room,chats))return target
        return
      }
      if(chat.closed)return
      if(chat.home)return chat.homeOf==='owner' && config.user===target ? target : undefined
      for(const body of [{chattype:'group',chatid:target},{chattype:'single',from:{userid:target}}]){
        const room=route(config.id,body)
        if(await orca.storage.get('chat-'+bot.id+'-'+room.key)===session)return target
        if(room.group&&await bridge.matchesParallel(session,room,chats))return target
      }
    }
    const alive=()=>client===ws && ws.isConnected
    const noticePost=issueSender(ws,alive,verifiedTarget,value=>orca.log(value),identify)
    const qa=questions(orca,config,verifiedTarget,send,alive,readQuestions,submitQuestion,c=>groups.label(c))
    prompts=qa
    const outbox=recovery(orca,cli,config,verifiedTarget,send,alive,qa,(job,text)=>stageGenerated(job,text,readQuestions),
      job=>later.track({session:job.session,request:job.request,prompt:job.prompt,first:job.answer,
        owner:job.contact.ownerFollow,route:job.route,since:job.until-86460000,until:job.until}))
    replies=outbox
    tails = later
    reminders = delivery
    if (config.user) await delivery.bind(await home(bot.id,cli),config.user)
    ws.apiClient.httpClient.defaults.maxContentLength = limit + 32
    let code, expires, pairing = false
    const pending = new Set()
    const queues = new Map()
    const groups=groupWork(queues,bridge,orca.storage,qa)
    let lastReply=0
    idle=()=>!pairing&&!queues.size&&!pending.size&&!coop?.pending()&&
      !outbox.busy()&&!qa.busy()&&!later.busy()&&!delivery.busy()&&Date.now()-lastReply>=15000
    let saving = Promise.resolve()
    const label = bot.name
    const online = () => show('已连接 · ' + label + ' · 已配对 ' + (name || '姓名暂未匹配'))
    let address=await settings(orca).catch(()=>{orca.log('协作配置读取失败')})
    resetRelay=value=>{
      coop?.stop()
      coop=undefined
      relayStatus=roster=undefined
      address=value
      if(ws.isConnected)startRelay()
    }
    function startRelay(){
      if(!address || !config.user || client!==ws || coop)return
      try{
        const cfg={name:bot.name,address,onRoster:value=>{
          if(client===ws){roster=value;notify()}
        }}
        relayStatus='连接中'
        coop=cooperation({orca,config,cfg,delivery,queues,journal,send,groups,ask:(session,text,sender,background)=>ask(session,text,sender,cli,null,null,null,background),notify:s=>{relayStatus=s;notify()},alive:()=>client===ws && ws.isConnected,
          parallel:async(room,parent,slot)=>{
            const id=await bridge.parallel(room,parent,slot)
            if(!String(slot).startsWith('private-'))await delivery.bind(id,room.target)
            return id
          },
          activeSessions:async()=>new Set((await cli('bot','chats','--bot',bot.id,'--all')).chats
            .filter(chat=>!chat.home&&!chat.closed).map(chat=>chat.id)),
          replyToPeer:(session,target,ref,question,sender,valid,background)=>outbox.run(session,target,'peer-'+ref,async receipt=>{
            const answer=await ask(session,question,sender,cli,null,receipt,null,background)
            if(!await valid())throw Error('Peer route changed')
            return answer
          })})
      }catch{relayStatus='启动失败';orca.log('协作启动失败，请检查配置与运行环境')}
    }
    ws.on('authenticated', () => {
      if (client !== ws) return
      orca.log('企微连接认证成功 · ' + bot.id.slice(0,8))
      if (config.user) {
        notices?.start(bot,sesSource.byStatus?noticePost:post,ownerHome)
        startRelay()
        delivery.start()
        void qa.start().catch(()=>orca.log('问题恢复失败'))
        void outbox.start()
        later.start().catch(()=>orca.log('恢复后台回传失败'))
        return online()
      }
      code = randomBytes(6).toString('hex')
      expires = Date.now() + 600000
      show('请在 10 分钟内私聊企微机器人，发送以下配对码（过期请重连）\n' + code)
    })
    const reportConnection=value=>{
      orca.log('企微 · '+bot.id.slice(0,8)+' · '+value)
      show(value)
    }
    ws.on('error', error=>{
      if(client!==ws)return
      if(error?.code==='WS_AUTH_FAILURE_EXHAUSTED')return reportConnection('认证多次失败，请核对机器人配置后重连。')
      if(error?.code==='WS_RECONNECT_EXHAUSTED')return reportConnection('自动重连已停止，请检查网络后重连。')
      if(error?.message?.startsWith('Authentication failed:'))reportConnection('企微认证失败，正在重试。')
      else orca.log('企微连接异常 · '+bot.id.slice(0,8))
    })
    ws.on('reconnecting',attempt=>{
      if(client===ws&&(attempt===1||attempt%10===0))reportConnection('连接中断，正在自动重连（第 '+attempt+' 次）。')
    })
    ws.on('disconnected', reason=>{
      if(client!==ws)return
      notices?.stop()
      coop?.stop()
      coop=undefined
      relayStatus=roster=undefined
      qa.stop()
      outbox.stop()
      delivery.stop()
      later.stop()
      if(reason==='New connection established, server disconnected this connection')
        return reportConnection('企微检测到同一机器人有新连接，本机已下线。请确认其他实例已停止后重连。')
      if(!status.startsWith('企微认证失败'))show('连接中断，等待重连。')
    })
    ws.on('message', async frame => {
      if (client !== ws) return
      const { from, chattype, msgid, msgtype, text, voice } = frame.body
      const user = from?.userid
      const input = (text?.content || voice?.content || '').trim()
      const room = route(config.id, frame.body)
      if (!room || !user || !msgid) return
      if (room.group && !config.user) return
      const owner = !room.group && config.user === user
      orca.log((room.group ? '群聊 ' : '私聊 ') + msgtype)
      const stream = randomUUID()
      const reply = (content, done = true) => ws.replyStream(frame, stream, content, done)
      if (!config.user) {
        if (pairing || !code || input !== code || Date.now() >= expires) return
        pairing = true
        try {
          await pair(user, () => client === ws)
          if (client !== ws) return
          config.user = user
          await delivery.bind(config.session,user)
          notices?.start(bot,sesSource.byStatus?noticePost:post,ownerHome)
          startRelay()
          delivery.start()
          void qa.start().catch(()=>orca.log('问题恢复失败'))
          void outbox.start()
          later.start().catch(()=>orca.log('恢复后台回传失败'))
          name = await identify(user)
          if (client !== ws) return
          online()
          await reply('已配对。可以发文字、图片和文件给 ' + config.bot)
        } catch {
          orca.log('配对保存或回复失败')
        } finally { pairing = false;lastReply=Date.now() }
        return
      }
      const requestText=input || (frame.body.mixed?.msg_item||[]).map(p=>p.text?.content||'').join(' ')
      const request=room.group?discussion(requestText,bot.name):{mode:'direct'}
      const privateRequest=!!request.output||room.group&&coop?.followup(room,user,request.text)
      const token = room.key + ':' + msgid
      if (pending.has(token)) return
      pending.add(token)
      const remember=()=>{
        const save = saving.then(async () => {
          const recent = await orca.storage.get(recentKey) || []
          await orca.storage.set(recentKey, [...recent.slice(-199), token])
        })
        saving = save.catch(quiet)
        return save
      }
      let ticket,lane,line
      const member=digest(user)
      const queueKey=room.group?room.key+':user:'+member:room.key
      const started = Date.now()
      const blocked=queues.has(queueKey)
      const previous = queues.get(queueKey) || Promise.resolve()
      let release,deliveredSession
      const queue = new Promise(resolve => { release = resolve })
      queues.set(queueKey, queue)
      try {
        const seen = await orca.storage.get(recentKey) || []
        if (client !== ws || (seen.includes(token) || seen.includes(msgid))) return
        // A blocking question holds the sender queue. Resolve it before waiting on that queue.
        let answerInput
        try{
          if(!privateRequest)answerInput=await qa.intercept(room,user,msgtype==='text'?input:'',frame.body.quote)
        }catch{
          orca.log('问题状态未确认')
          return await reply('暂时无法核对问题，未确认提交结果。请稍后询问处理进度。').catch(quiet)
        }
        if(answerInput?.reply){
          await remember()
          return await reply(answerInput.reply).catch(quiet)
        }
        if(pending.size>8)return privateRequest?undefined:await reply('消息较多，请稍后重发。').catch(quiet)
        const ref=digest(token).slice(24,32)
        const progress = privateRequest?Promise.resolve():reply(blocked ? '已收到，等你的上一条处理完就继续…' : '正在处理…', false)
          .then(()=>orca.log('进度已获企微确认 · '+ref),()=>orca.log('进度回复失败，继续处理 · '+ref))
        const person = route(config.id, { chattype:'single', from })
        const fallback='成员 '+person.key.slice(0,8)
        if(room.group&&!answerInput&&!privateRequest)line=groups.begin(room,frame.body,fallback,member)
        const message = privateRequest?requestText:answerInput?.message ?? await prepare(frame.body, ws, value => orca.log(value),
          (kind,path)=>line?.files.push(kind+' '+path))
        await progress
        const previousSession=await previous
        if (client !== ws) return
        await remember()
        const author = (await identify(user)) || fallback
        if(line)line.author=author
        const parent = await bridge.session(room, owner, author)
        if(client!==ws)return
        await delivery.bind(parent,room.target)
        if(room.group)lane=await groups.reserve(room,parent,member,answerInput?.session)
        const session=lane?.session||parent
        if(line)line.session=session
        if (client !== ws) return
        if(answerInput?.session && (session!==answerInput.session||!await answerInput.stillCurrent())){
          orca.log('选项复核未通过，未转交 · '+ref)
          await reply(previousSession===answerInput.session
            ? '上一条消息已有回复，这次没有再提交答案。请核对上条结果，如需调整请直接说明。'
            : staleQuestion)
          return
        }
        orca.panels.post('changed',bot.id)
        if(session!==parent)await delivery.bind(session,room.target)
        const kind = room.group ? '群聊，回复对全群可见' : owner ? '私聊，已配对主人' : '私聊，团队成员'
        let job
        const intent=answerInput?{mode:'direct'}:request
        const command=intent.mode==='command'||privateRequest
        const background=room.group&&!privateRequest?groups.background(room,line,requestText):''
        const context={input:requestText,intent,user,room,session:parent,work:session,msgid,
          background,history:privateRequest?[]:groups.clues(room,line,frame.body,requestText),sendNotice:text=>send(room.target,text)}
        const first=async part=>{
          if(client!==ws) throw Error('Disconnected')
          if(Date.now()-started<240000) {
            try { await reply(part); orca.log('原流已收尾 · '+ref); return }
            catch(error) {
              if(room.group&&(privateRequest||!command)&&!Number.isInteger(error?.errcode))
                throw Object.assign(Error('Unknown stream ACK'),{unconfirmed:true})
              orca.log('流式回复失败，改发至原会话 · '+ref)
            }
          }
          await post(room.target,part)
          orca.log('原会话另发已确认 · '+ref)
        }
        let plan,answer
        if(command){
          answer=await coop?.command(context)
          if(privateRequest&&!answer)return
          answer||='本机器人尚未配置跨设备协作。'
          await send(room.target,answer,null,first)
          if(intent.mode==='private'||intent.text?.startsWith('/幕后'))record(parent,answer,'主持回复 · 企微已接收')
        }else{
          if(room.group && coop && intent.mode!=='solo'){
            try{plan=await coop.plan(context)}catch{orca.log('协作发现失败，继续普通回复')}
          }
          const output=await allocate().catch(()=>{orca.log('无法创建附件目录')})
          const hint=intent.mode==='solo'?'请独立回答。':plan?.hint||(room.group?'当前没有可邀请的同群机器人。':'')
          if(notices&&!answerInput)ticket=sesSource?.prepare?.(requestText,session)
          const sender=[kind+'，发送者 '+author,hint,output?.hint,ticket?.hint].filter(Boolean).join(' · ')
          const ownerFollow=owner&&privateFollow?.binding()
          const contact={...(ownerFollow?{ownerFollow}:{}),user:member,room:room.key,group:room.group,boundGroup:room.group,
            ...(lane?{slot:lane.slot}:{}),...(output?{exportId:output.id,autoFiles:true}:{})}
          let confirmNotice
          answer=await outbox.run(session,room.target,token,
            receipt=>ask(session,message,sender,cli,ownerFollow?null:value=>{job=value},async(request,prompt)=>{
              await receipt(request,prompt)
              if(notices && !answerInput && client===ws){
                try{
                  confirmNotice=notices.inbound(frame.body,session,request,started)
                  if(confirmNotice)ticket?.bind(request)
                }
                catch{orca.log('工单请求未登记')}
              }
              await answerInput?.consumed?.()
            },notices?result=>confirmNotice?.(result):undefined,background,contact),first,contact)
          await output?.discardEmpty()
        }
        if (client !== ws) return
        if(line)groups.finish(line,answer)
        else if(room.group)groups.published(room,answer)
        deliveredSession=session
        orca.log('企微已确认收到回复')
        if(!command&&room.group)record(parent,answer,'群内发言 · 已送达')
        if(plan){
          try{await plan.afterSend(answer)}catch{orca.log('点名转交未确认')}
        }
        if (job) {
          try {
            await later.track({...job,route:digest(room.target)})
            void later.poll()
          } catch { orca.log('后台回传登记失败') }
        }
        orca.panels.post('changed',bot.id)
        online()
      } catch (error) {
        if(privateRequest){orca.log('幕后讨论未确认，不另发群消息');return}
        if(error.pendingReply)return
        if(error.message==='Question session unavailable'&&client===ws){
          await reply('原问题暂时无法续接，未提交答案。请稍后回复最新提问，或直接说明事项和选择。').catch(quiet)
          return
        }
        orca.log('处理失败 ' + (error.code || error.name || 'unknown'))
        if (client === ws) {
          show('消息处理异常，请在 Orca 查看任务状态。')
          await reply(owner ? '未能确认结果，请先在 Orca 查看任务状态。' : '本次处理失败，请稍后重试。').catch(quiet)
        }
      } finally {
        if(line?.pending)groups.finish(line)
        lane?.release()
        ticket?.close()
        lastReply=Date.now()
        pending.delete(token)
        // A question answer can finish before its parent; keep later work behind that parent.
        void previous.then(()=>{
          if (queues.get(queueKey) === queue) queues.delete(queueKey)
          release(deliveredSession)
        })
      }
    })
    show('正在连接 · ' + config.bot)
    ws.connect()
    if(config.user) void identify(config.user).then(value=>{
      if(client!==ws) return
      name=value
      if(status.startsWith('已连接')) online()
    })
    return status
  }
  return {
    stop, config, names, get notices(){return notices}, idle:()=>!connecting&&idle()&&!sesSource?.busy?.(),
    async start() {
      connecting=true
      try { await connect() }
      catch { stop(); show('连接失败，请检查智能体和 Home 会话后重连。') }
      finally { connecting=false }
    },
    setRelay:value=>resetRelay?.(value),
    summary: () => ({ key:config.botId, name:config.bot, status, connected:!!client?.isConnected && !!config.user, ...(relayStatus?{relay:relayStatus}:{}), ...(roster?{roster}:{}) }),
    history: () => native ? native.list() : [],
    open: id => native.open(id)
  }
}

let shutdown
export function deactivate() { shutdown?.() }

export default async function activate(orca) {
  return manage(orca,WSClient)
}

export async function manage(orca,Client,deps={cli,resolveBot,senderName:employee,clean}) {
  const {cli:call,resolveBot:resolve} = deps
  const active = new Map()
  let queue = Promise.resolve()
  function serialize(fn) {
    const task = queue.then(fn)
    queue = task.catch(() => {})
    return task
  }
  const summaries = () => Array.from(active.values(), x => x.summary())
  function notify() {
    const rows = summaries()
    const count = rows.filter(r => r.status.startsWith('已连接')).length
    const text = rows.length ? '企微在线 ' + count + '/' + rows.length : '企微未配置'
    orca.host.call('statusBar.update',{id:'connection',text,tone:count && count===rows.length?'success':'neutral'})
      .catch(() => orca.log('无法更新企微状态栏'))
    orca.panels.post('status',rows)
  }
  function save(accounts) {
    return accounts.length ? orca.secrets.set('connection',JSON.stringify({version:2,accounts}))
      : orca.secrets.delete('connection')
  }
  const configs = () => Array.from(active.values(),x=>x.config)
  function register(config) {
    const instance = connection(orca,config,notify,(user,current) => serialize(async () => {
      if (!current() || active.get(config.botId)!==instance) throw Error('Stale pairing')
      await save(configs().map(c=>c===config?{...c,user}:c))
      config.user = user
    }),Client,{...deps,local:name=>summaries().some(r=>r.name===name)})
    active.set(config.botId,instance)
    return instance
  }
  const raw = await orca.secrets.get('connection')
  if (raw) {
    const data = JSON.parse(raw)
    if (data.version===2) {
      for (const c of data.accounts) register(c)
    } else {
      // Migrate the original account without changing its pairing or delivery keys.
      if (!data.botId) data.botId = (await resolve(data,call)).id
      if (!data.deliveryId) {
        data.deliveryId = randomUUID().slice(0,12)
        data.deliverySince = Date.now()
      }
      const key = 'recent-' + data.deliveryId
      if (!await orca.storage.get(key)) await orca.storage.set(key,await orca.storage.get('recent') || [])
      await save([data])
      register(data)
    }
  }
  const sweep = () => Promise.all([deps.clean(),sweepExports()]).catch(() => orca.log('清理附件缓存失败'))
  sweep()
  const timer = setInterval(sweep,3600000)
  shutdown = () => {
    clearInterval(timer)
    for (const instance of active.values()) instance.stop()
    active.clear()
  }
  orca.panels.handle('relayEndpoint',async()=>{
    const address=await settings(orca)
    return address ? parseAddress(address).url : ''
  })
  orca.panels.handle('relayFull',()=>settings(orca))
  orca.panels.handle('relayCopy',async()=>{
    const address=await settings(orca)
    if(!address || process.platform!=='darwin')return false
    await new Promise((resolve,reject)=>{
      const child=execFile('/usr/bin/pbcopy',[],{timeout:4000},err=>err?reject(err):resolve())
      child.stdin.on('error',reject)
      child.stdin.end(address)
    })
    return true
  })
  orca.panels.handle('relay',value=>serialize(async()=>{
    const address=value.trim()
    if(address)parseAddress(address)
    await orca.secrets.set('relay-address',address||'off')
    orca.panels.post('relayChanged',address ? parseAddress(address).url : '')
    for(const instance of active.values())instance.setRelay(address)
    notify()
    return summaries()
  }))
  orca.panels.handle('members',key=>active.get(key).names.list())
  orca.panels.handle('renameMember',({key,hash,name})=>active.get(key).names.setName(hash,name))
  orca.panels.handle('status',summaries)
  orca.panels.handle('bots',async () => (await call('bot','list')).bots
    .filter(b=>!active.has(b.id)).map(b=>({value:b.id,label:b.name})))
  orca.panels.handle('history',key=>active.get(key)?.history() || [])
  orca.panels.handle('openChat',({key,id})=>active.get(key).open(id))
  orca.panels.handle('retry',key=>serialize(async () => {
    await active.get(key).start()
    return summaries()
  }))
  orca.panels.handle('stop',key=>serialize(async () => {
    const instance = active.get(key)
    if (!instance) throw Error('Missing connection')
    await save(configs().filter(c=>c.botId!==key))
    active.delete(key)
    instance.stop()
    try{await instance.notices?.clear()}catch{orca.log('工单通知记录清理失败')}
    await instance.names.clear()
    notify()
    return summaries()
  }))
  orca.panels.handle('connect',args=>serialize(async () => {
    const [botId,id,secret] = [args.bot,args.id,args.secret].map(v=>v.trim())
    if (!id || !secret || !botId) return '请填全三个字段'
    if (active.has(botId)) return '这个智能体已连接，请勿重复添加'
    if (configs().some(c=>c.id===id)) return '这个企微 Bot ID 已绑定，请勿重复添加'
    const bot = await resolve({botId},call)
    const session = await home(botId,call).catch(()=>null)
    if (!session) return '找不到智能体的 Home 会话'
    const config = {botId,bot:bot.name,id,secret,session,deliveryId:randomUUID().slice(0,12),deliverySince:Date.now()}
    await save([...configs(),config])
    await register(config).start()
    return summaries()
  }))
  notify()
  await serialize(()=>Promise.all(Array.from(active.values(),x=>x.start())))
}
