import test from 'node:test'
import assert from 'node:assert/strict'
import {cooperation} from './cooperation.mjs'
import {channel,route} from './conversations.mjs'

test('同群和跨群同时接单，重复请求只执行一次，先结束的先回答',{timeout:3000},async()=>{
  const storage=new Map(),queues=new Map(),sent=[],starts=[],acks=[]
  const room=group=>route('bot',{chattype:'group',chatid:group})
  for(const group of ['a','b'])storage.set('chat-B-'+room(group).key,group)
  let receive,release,started
  const hold=new Promise(r=>{release=r})
  const first=new Promise(r=>{started=r})
  const c=cooperation({orca:{storage},queues,config:{id:'bot',botId:'B',user:'owner',deliveryId:'d'},cfg:{name:'B'},
    alive:()=>true,delivery:{targetFor:s=>s},connect:(_,fn)=>{receive=fn;return {stop(){}}},
    parallel:async(r,parent,slot)=>parent+'-'+slot,
    ask:async(s,q)=>{starts.push(s);if(q==='slow'){started();await hold}return q},
    send:async(g,a)=>sent.push([g,a])})
  const run=(group,question)=>receive({peer:'A',group,question,ref:question},r=>acks.push(r))
  const slow=run('a','slow')
  await first
  const results=await Promise.all([run('a','fast'),run('b','other'),run('a','fast')])
  assert.deepEqual(results.sort(),['done','done','duplicate'])
  assert.deepEqual(starts.sort(),['a','a-1','b'])
  assert.deepEqual(sent.sort(),[['a','fast'],['b','other']])
  assert.ok(c.pending())
  release()
  assert.equal(await slow,'done')
  assert.deepEqual(sent.at(-1),['a','slow'])
  assert.equal(queues.size,0)
  assert.equal(c.pending(),false)
  assert.deepEqual(acks,['accepted','accepted','accepted'])
  assert.deepEqual(storage.get('coop-d-seen').sort(),['fast','other','slow'])
})
test('独立讨论会话按群复用，不改主会话，原群重绑后拒绝旧回复',async()=>{
  const storage=new Map([['chat-B-room','main']]), chats=[{id:'main'}]
  const cli=async(a,b)=>{
    if(b==='chats')return {chats}
    if(b==='launch'){
      const id='worker-'+chats.length
      chats.push({id})
      return {outcome:{kind:'structured',sessionId:id},worktreeId:'w'}
    }
    if(b!=='rename')assert.fail(a)
  }
  const bridge=channel({id:'B',workspace:'w'},storage,cli)
  const room={key:'room',group:true}
  const id=await bridge.parallel(room,'main',1)
  assert.equal(await bridge.parallel(room,'main',1),id)
  assert.notEqual(await bridge.parallel(room,'main',2),id)
  assert.equal(storage.get('chat-B-room'),'main')
  assert.ok(await bridge.matchesParallel(id,room,chats))
  assert.ok(!await bridge.matchesParallel(id,{key:'other'},chats))
  storage.set('chat-B-room','changed')
  assert.ok(!await bridge.matchesParallel(id,room,chats))
})
test('首位不回执也不会阻挡第二位收到点名',{timeout:2000},async()=>{
  let finish
  const slow=new Promise(r=>{finish=r})
  const room={group:true,key:'r',target:'g'}
  const storage=new Map([['chat-B-r','s']])
  const c=cooperation({orca:{storage},config:{botId:'B',user:'x'},cfg:{name:'B'},alive:()=>true,
    delivery:{targetFor:()=>room.target},connect:()=>({online:()=>true,discover:()=>['助手B','助手甲'],
      ask:async peer=>{if(peer==='助手B')return slow;finish('accepted');return 'accepted'}})})
  const plan=await c.plan({room,session:'s',msgid:'m',sendNotice:assert.fail})
  await plan.afterSend('@助手B 需求，@助手甲 进度')
})
