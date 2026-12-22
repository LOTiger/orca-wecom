import {test} from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {manage,deactivate} from './worker.mjs'

test('保留原配对、双机器人独立配对、会话隔离、重启恢复和单独断开',async t=>{
  const bots=[{id:'a',name:'助手甲'},{id:'b',name:'工单助手'}]
  const original={botId:'a',bot:'助手甲',id:'one',secret:'hidden',deliveryId:'old',deliverySince:1,user:'owner'}
  const handlers={}, clients=new Map()
  const orca={secrets:new Map([['connection',JSON.stringify(original)]]),storage:new Map([['recent',['old-id']]]),
    panels:{handle:(k,f)=>{handlers[k]=f},post(){}},host:{call:async()=>{}},log(){}}
  class Client extends EventEmitter {
    apiClient={httpClient:{defaults:{}}}
    constructor({botId,maxReconnectAttempts}) {super();assert.equal(maxReconnectAttempts,-1);clients.set(botId,this)}
    connect(){this.isConnected=true;this.emit('authenticated')}
    disconnect(){this.isConnected=false;this.emit('disconnected')}
    async replyStream(){}
  }
  const deps={clean:async()=>{},senderName:async user=>user,
    resolveBot:async config=>bots.find(b=>b.id===config.botId),
    cli:async (type,action,flag,id)=>{
      if(type==='automations')return {automations:[]}
      if(action==='list')return {bots}
      if(action==='chats')return {chats:[{id:id+'-home',home:true,homeOf:'owner',lastActivityAt:1}]}
      throw Error('unexpected call')
    }}
  t.after(deactivate)
  await manage(orca,Client,deps)
  const first=clients.get('one')
  assert.ok(first.isConnected)
  assert.deepEqual(orca.storage.get('recent-old'),['old-id'])
  assert.deepEqual(await handlers.bots(),[{value:'b',label:'工单助手'}])
  assert.match(await handlers.connect({bot:'b',id:'one',secret:'hidden'}),/已绑定/)
  const add=()=>handlers.connect({bot:'b',id:'two',secret:'hidden'})
  const [rows,repeated]=await Promise.all([add(),add()])
  assert.match(repeated,/已连接/)
  assert.equal(rows.length,2)
  assert.ok(!JSON.stringify(rows).includes('hidden'))
  const code=rows[1].status.split('\n')[1]
  assert.ok(code)
  const second=clients.get('two')
  await second.listeners('message')[0]({body:{msgid:'1',chattype:'single',from:{userid:'another'},text:{content:code}}})
  assert.match(handlers.status()[1].status,/已配对 another/)
  assert.deepEqual(JSON.parse(orca.secrets.get('connection')).accounts[0],original)
  assert.equal((await handlers.history('a'))[0].value,'a-home')
  assert.equal((await handlers.history('b'))[0].value,'b-home')
  await assert.rejects(handlers.openChat({key:'b',id:'a-home'}))
  second.isConnected=false
  second.emit('disconnected','code: 1006')
  second.emit('reconnecting',1)
  assert.match(handlers.status()[1].status,/自动重连/)
  assert.deepEqual(JSON.parse(JSON.stringify(handlers.status())),handlers.status())
  assert.equal(handlers.status()[0].connected,true)
  second.emit('error',{code:'WS_AUTH_FAILURE_EXHAUSTED'})
  assert.match(handlers.status()[1].status,/认证多次失败/)
  second.emit('disconnected','New connection established, server disconnected this connection')
  assert.match(handlers.status()[1].status,/其他实例/)
  await handlers.retry('b')
  assert.ok(!second.isConnected && first.isConnected)
  deactivate()
  await manage(orca,Client,deps)
  assert.equal(handlers.status().length,2)
  assert.match(handlers.status()[1].status,/已配对 another/)
  await handlers.stop('b')
  assert.ok(clients.get('one').isConnected && !clients.get('two').isConnected)
  assert.deepEqual(JSON.parse(orca.secrets.get('connection')).accounts,[original])
})
