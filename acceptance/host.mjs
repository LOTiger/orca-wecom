// Test host. Started only by loopback.mjs with an empty temporary HOME.
import {WSClient} from '../src/sdk.mjs'
import {manage,deactivate} from '../src/worker.mjs'
import {route} from '../src/conversations.mjs'
import {createPublicKey,randomUUID} from 'node:crypto'
import {readFileSync,writeFileSync,existsSync} from 'node:fs'
import assert from 'node:assert/strict'

assert.ok(process.send && process.env.HOME===process.cwd() && process.cwd().includes('/ses-loop-'))
const state='temporary-state.json'
const secrets=new Map(existsSync(state)?JSON.parse(readFileSync(state)):[])
const store={get:k=>secrets.get(k),set(k,v){secrets.set(k,v);this.save()},
  delete(k){secrets.delete(k);this.save()},save(){writeFileSync(state,JSON.stringify([...secrets]),{mode:0o600})}}
let receive,prompt,turn
process.on('message',async msg=>{
  if(msg.stop){deactivate();process.disconnect();return}
  if(msg.event){
    const ok=await receive(msg.event)
    process.send({ok,lock:store.get('ses-owner-progress-trial-v1')})
    return
  }
  const {port,scope,cnb,release,nonce}=msg
  assert.ok(Number.isInteger(port)&&port>0&&port<=65535)
  const bot={id:scope.botId,name:'issue-bot助手'}
  const account={botId:bot.id,bot:bot.name,user:'test-owner',id:scope.wecom,
    deliveryId:scope.pairing,deliverySince:1,secret:nonce}
  store.set('connection',JSON.stringify({version:2,accounts:[account]}))
  store.set('relay-address','off')
  class LocalClient extends WSClient{
    constructor(options){
      super({...options,wsUrl:'ws://127.0.0.1:'+port,maxReconnectAttempts:0})
    }
  }
  const source={...scope,cnbKey:createPublicKey(cnb),releaseKey:createPublicKey(release),
    subscribe(fn){receive=fn;process.send({ready:true});return ()=>{receive=null}}}
  const room=route(account.id,{chattype:'group',chatid:'test-room'})
  const storage=new Map([['chat-'+bot.id+'-'+room.key,'group-session']])
  const orca={secrets:store,storage,log(){},panels:{handle(){},post(){}},host:{call:async()=>{}}}
  const ownerHistory=async()=>{
    const user=text=>({blocks:[{type:'text',text}]})
    const payload=JSON.stringify({dispatchId:'ctx_test',taskId:'task_test'})
    const head='──── From: TEST (term_test) (worker_done) ────\n内部邮件不可外发\n[Payload: '
    const mail=user(head+payload+']')
    mail.from={kind:'agent',senders:[{party:{address:'term_test'}}],orchestration:{message:'mail-notice',
      messages:[{from:'term_test',messageId:'msg_test',runId:'test',content:{payload:[head.length,head.length+payload.length]}}]}}
    return [
      {user:user(prompt),done:true,answer:'模拟回复 #999',items:[{uid:'one',event:'linked',refs:['dispatch:ctx_test']}]},
      {user:user('追问'),done:true,answer:'其他话题',items:[]},
      {user:mail,done:true,answer:'模拟任务已完成',items:[{uid:'one',event:'status',to:'done'}]}
    ]
  }
  await manage(orca,LocalClient,{sesSource:source,readOwnerTurns:msg.follow?ownerHistory:null,resolveBot:async()=>bot,clean:async()=>{},
    readQuestions:async()=>[],senderName:async()=>'',cli:async(type,action,id,text)=>{
      if(type==='automations')return {automations:[]}
      if(action==='chats')return {chats:[{id:'home',home:true,homeOf:'owner',lastActivityAt:1},{id:'group-session',closed:!!msg.evict&&!!turn,reason:'ended'}]}
      if(action==='worker-show')return {dispatchId:'ctx_test',taskId:'task_test',runId:'test',state:'succeeded',terminal:'term_test'}
      if(action==='worker-list')return {workers:[]}
      if(action==='send'){
        prompt=text
        turn={request:randomUUID(),session:id.replace('orca_session_id:',''),botId:bot.id}
        return {requestId:turn.request}
      }
      if(action==='wait'){
        process.send({turn})
        return {status:'done',turn:'own',outcome:'success',requestId:id,orcaSessionId:turn.session}
      }
      if(action==='read')return {orcaSessionId:turn.session,entries:[{role:'user',text:prompt},{role:'assistant',text:'模拟回复 #999'}]}
      throw Error('Unknown host command')
    }})
})
