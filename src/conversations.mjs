import { createHash } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'

export function route(bot, body) {
  const group = body.chattype === 'group'
  const target = group ? body.chatid : body.from?.userid
  if (!['single','group'].includes(body.chattype) || !target) return null
  const key = createHash('sha256').update(JSON.stringify([bot,body.chattype,target])).digest('hex')
  return { group, target, key }
}

export async function resolveBot(config, cli) {
  const { bots } = await cli('bot','list')
  let bot = bots.find(b => b.id === config.botId)
  // Older pairings stored a name, which may have changed since pairing.
  if (!config.botId) {
    for (const candidate of bots) {
      const { chats } = await cli('bot','chats','--bot',candidate.id,'--all')
      if (chats.some(c => c.id === config.session)) {
        bot = candidate
        break
      }
    }
  }
  if (!bot) throw Error('Bot missing')
  const base = join(homedir(),'.orca/bots')
  for (const dir of await readdir(base)) {
    const path = join(base,dir)
    const data = await readFile(join(path,'bot.json'),'utf8').catch(() => null)
    if (data && JSON.parse(data).id === bot.id) {
      const { worktree } = await cli('worktree','show','--worktree','path:' + path)
      return { ...bot, workspace:worktree.id }
    }
  }
  throw Error('Bot workspace missing')
}

export function channel(bot, storage, cli) {
  const prefix = 'chat-' + bot.id + '-'
  async function chats() {
    return (await cli('bot','chats','--bot',bot.id,'--all')).chats
  }
  async function list() {
    const all = await chats()
    const ids = new Set()
    for (const key of await storage.keys()) {
      if (key.startsWith(prefix)||key.startsWith('parallel-'+bot.id+'-')&&/-member[0-9]+$/.test(key)) ids.add(await storage.get(key))
    }
    return all.filter(c => (c.home && c.homeOf === 'owner') || ids.has(c.id))
      .sort((a,b) => b.lastActivityAt - a.lastActivityAt)
      .map(c => {
        const date = new Date(c.lastActivityAt)
        const stamp = date.toDateString() === new Date().toDateString()
          ? date.toTimeString().slice(0,5) : (date.getMonth()+1) + '/' + date.getDate()
        return { value:c.id, label:c.home ? '我的私聊 · Home' : c.title || '企微会话', stamp }
      })
  }
  async function open(id) {
    if (!(await list()).some(c => c.value === id)) throw Error('Unknown channel chat')
    await cli('bot','chats','open',id,'--bot',bot.id,'--focus')
    return true
  }
  // Concurrent first messages must resolve the same primary chat.
  const creating=new Map()
  function session(room,owner,author,lane){
    if(!room.group||lane)return getSession(room,owner,author,lane)
    if(!creating.has(room.key))creating.set(room.key,getSession(room,owner,author).finally(()=>creating.delete(room.key)))
    return creating.get(room.key)
  }
  async function getSession(room, owner, author, lane) {
    const all = await chats()
    if (owner) {
      const home = all.find(c => c.home && c.homeOf === 'owner' && !c.closed)
      if (!home) throw Error('Missing Home')
      return home.id
    }
    const key = lane ? lane.key : prefix + room.key
    const id = await storage.get(key)
    const existing = all.find(c => c.id === id && !c.home)
    if (existing && !existing.closed) return id
    const launch = await cli('agent','launch','--agent',bot.agent,'--surface','chat','--worktree',bot.workspace)
    const created = launch.outcome
    if (created.kind !== 'structured' || launch.worktreeId !== bot.workspace) throw Error('Wrong workspace')
    const verified = (await chats()).find(c => c.id === created.sessionId && !c.home && !c.closed)
    if (!verified) throw Error('Chat missing from bot')
    await storage.set(key, verified.id)
    const title = lane ? '并行讨论 · '+room.key.slice(0,8)+' · '+String(lane.slot).replace(/^member/,'成员') : room.group ? '群聊 · ' + room.key.slice(0,8) : '私聊 · ' + author
    await cli('chat','rename','--session',verified.id,'--name','企微 · ' + title)
    return verified.id
  }
  async function parallel(room,parent,slot){
    const key='parallel-'+bot.id+'-'+room.key+'-'+parent+'-'+slot
    const id=await session(room,false,null,{key,slot})
    await storage.set('parallel-parent-'+id,{key,parent,room:room.key,slot})
    return id
  }
  async function matchesParallel(id,room,all){
    const lane=await storage.get('parallel-parent-'+id)
    return lane?.room===room.key&&all.some(c=>c.id===lane.parent&&!c.closed&&!c.home)&&
      await storage.get(prefix+room.key)===lane.parent&&await storage.get(lane.key)===id
  }
  return { list, open, session, parallel, matchesParallel }
}
