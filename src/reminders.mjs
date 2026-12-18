import { createHash } from 'node:crypto'
const prefix = '企微提醒 · '
const day = 86400000

export function schedulingHint(text, session) {
  if (!/提醒|定时|稍后|每天|每周|每月|每个工作日|分钟后|小时后|明天|后天|闹钟|日程|remind|schedule/i.test(text)) return ''
  return [
    '【渠道说明】仅在本人明确要求新建提醒或定时任务时，用 Orca 自带的 orca automations create。',
    '本地北京时间 ' + new Date().toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'}) + '。使用 --bot 你的名称 --runs-in chat:' + session + ' --results-to chat --json。',
    '名称必须以“' + prefix + '”开头。一次性用 --once --by 带时区的 ISO 时间，周期用 --trigger 五段 cron --timezone Asia/Shanghai。',
    '任务提示写到点要做的事和最终正文，提醒类直接输出提醒文字，勿再次创建任务。插件自动回传本会话，勿自行发送。仅在核实创建成功后确认时间。',
    '以下为本次用户消息。'
  ].join('\n') + '\n'
}

export function reminderDelivery(orca, cli, bot, config, send, afterSend, rosterFor) {
  let timer
  let running = false
  let connected = false
  const routes = new Map()
  const enrolled = new Set()
  // Keep acknowledgements if persisting the receipt temporarily fails.
  const acknowledged = new Map()
  const key = session => 'route-' + config.deliveryId + '-' + session
  async function bind(session, target) {
    if (routes.get(session) === target) return
    await orca.secrets.set(key(session),target)
    routes.set(session,target)
  }
  async function targetFor(session) {
    if (!routes.has(session)) {
      const target = await orca.secrets.get(key(session))
      if (target) routes.set(session,target)
    }
    return routes.get(session)
  }
  const stateKey = 'delivered-' + config.deliveryId
  const pendingKey = 'once-' + config.deliveryId
  const digest = value => createHash('sha256').update(value).digest('hex')
  async function recover(job) {
    const {entries,state} = await cli('agent','read','orca_session_id:' + job.session,'--limit','100')
    const suffix = '\n\n[Orca: it is ' + new Date(job.by).toISOString() + ', the time you were asked to act at. This is the only run.]'
    const pos = entries.findLastIndex(e => e.role === 'user' && e.text?.endsWith(suffix) &&
      digest(e.text.slice(0,-suffix.length)) === job.hash)
    if (pos < 0) return
    const messages = entries.slice(pos + 1)
    const end = messages.findIndex(e => e.role === 'user')
    if (end < 0 && state !== 'done') return
    return (end < 0 ? messages : messages.slice(0,end)).findLast(e => e.role === 'assistant')?.text
  }
  async function poll() {
    if (!connected || running) return
    running = true
    try {
      const jobs = (await cli('automations','list')).automations.filter(job =>
        job.bot?.botId === bot.id && job.bot?.chat?.sessionId &&
        job.bot.resultsTo === 'chat' && job.name.startsWith(prefix) &&
        job.createdAt >= config.deliverySince)
      const pending = await orca.storage.get(pendingKey) || {}
      if (!jobs.length && !Object.keys(pending).length) return
      const done = await orca.storage.get(stateKey) || {}
      const cutoff = Date.now() - day
      for (const [id,time] of acknowledged) {
        if (time < cutoff) acknowledged.delete(id)
        else done[id] = time
      }
      if (acknowledged.size) {
        await orca.storage.set(stateKey,done)
        acknowledged.clear()
      }
      for (const [id,time] of Object.entries(done)) if (time < cutoff) delete done[id]
      const checked=new Set()
      async function deliver(id, target, content, session, roster) {
        if (!content || !connected || checked.has(id)) return
        checked.add(id)
        const marker='daily:'+id
        if(done[id]&&!done[marker])return
        if(done[id]){
          // Only runs explicitly enrolled at opening ACK can resume.
          if(!roster||Date.now()-done[marker]>600000)orca.log('定时日会停止恢复 · 名单变更或已过期')
          if(!roster||Date.now()-done[marker]>600000||
            await afterSend(session,target,id,content,{...roster,started:done[marker],resume:true})){
            delete done[marker]
            await orca.storage.set(stateKey,done)
          }
          return
        }
        const cleanParts=await send(target,content,id)
        done[id] = Date.now()
        acknowledged.set(id,done[id])
        if(roster){
          done[marker]=done[id]
          acknowledged.set(marker,done[id])
        }
        await orca.storage.set(stateKey,done)
        acknowledged.delete(id)
        acknowledged.delete(marker)
        if(connected&&afterSend&&(roster||/[@＠]/.test(content))){
          try{
            if(roster)await afterSend(session,target,id,content,{...roster,started:done[id]})
            else await afterSend(session,target,id,content)
          }
          catch{orca.log('定时点名未确认，不重复发送开场')}
        }
        if(typeof cleanParts==='function') await cleanParts()
        orca.log('定时结果已获企微确认 · ' + id.slice(0,8))
      }
      for (const job of jobs) {
        const session = job.bot.chat.sessionId
        const target = await targetFor(session)
        if (!target || !connected || done[job.id]) continue
        try {
          const roster=rosterFor?.(job,target)
          if(roster&&!enrolled.has(roster.key)){
            enrolled.add(roster.key)
            orca.log('定时日会名单已匹配 · '+roster.key.slice(0,8)+' · '+roster.members.length+' 位')
          }
          if (job.once?.by) {
            const hash = digest(job.prompt)
            if (pending[job.id]?.session !== session || pending[job.id]?.by !== job.once.by || pending[job.id]?.hash !== hash) {
              pending[job.id] = {session,by:job.once.by,hash}
              await orca.storage.set(pendingKey,pending)
            }
            if (job.once.by > Date.now()) continue
          }
          const result = await cli('automations','runs','--id',job.id,'--limit','50')
          for (const run of result.runs.reverse()) {
            if (run.automationId !== job.id || run.chatSessionId !== session ||
                run.trigger !== 'scheduled' || run.status !== 'completed' ||
                run.createdAt < cutoff) continue
            await deliver(job.once ? job.id : run.id,target,run.outputSnapshot?.content?.trim(),session,roster)
          }
        } catch { orca.log('定时任务暂未送达，下轮重试') }
      }
      for (const [id,job] of Object.entries(pending)) {
        if (done[id] || job.by < cutoff || (!jobs.some(j => j.id === id) && job.by > Date.now())) {
          delete pending[id]
          await orca.storage.set(pendingKey,pending)
          continue
        }
        if (jobs.some(j => j.id === id) || job.by > Date.now()) continue
        const target = await targetFor(job.session)
        if (target) await deliver(id,target,await recover(job),job.session)
      }
    } catch {
      orca.log('定时结果回传暂时失败，稍后重试')
    } finally { running = false }
  }
  function start() {
    connected = true
    if (!timer) timer = setInterval(poll,10000)
    return poll()
  }
  function stop() {
    connected = false
    clearInterval(timer)
    timer = undefined
  }
  return { bind, start, stop, poll, targetFor, busy:()=>running }
}
