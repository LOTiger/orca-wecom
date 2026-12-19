import {test} from 'node:test'
import assert from 'node:assert/strict'
import {start} from './fixture.mjs'
import {relay} from '../src/relay.mjs'
import {setTimeout as delay} from 'node:timers/promises'

test('中转名单同步其他设备加入、退出，不泄露群信息，也不扩大同群路由', {timeout:8000},async t=>{
  const address=await start(t)
  let roster
  const a=relay({address,name:'A',onRoster:r=>{roster=r}},assert.fail,()=>{})
  const b=relay({address,name:'远端助手'},assert.fail,()=>{})
  t.after(()=>{a.stop();b.stop()})
  for(let i=0;i<60&&!roster?.names?.length;i++)await delay(50)
  assert.deepEqual(roster,{names:['远端助手'],unknown:0})
  assert.deepEqual(await a.discover('group-1'),[])
  b.join(['group-1'])
  await delay(100)
  assert.deepEqual(await a.discover('group-1'),['远端助手'])
  b.stop()
  for(let i=0;i<60&&roster?.names.length;i++)await delay(50)
  assert.deepEqual(roster,{names:[],unknown:0})
})

test('健康检查正常，错误密钥无法上线', {timeout:8000},async t=>{
  const address=await start(t)
  const url=new URL(address)
  const response=await fetch('https://'+url.host+'/health')
  assert.equal(response.status,200)
  const {randomBytes}=await import('node:crypto')
  url.hash=randomBytes(32).toString('hex')
  const states=[]
  const client=relay({address:url.href,name:'test'},assert.fail,status=>states.push(status))
  t.after(()=>client.stop())
  for(let i=0;i<60&&!states.includes('断开');i++)await delay(50)
  assert.ok(states.includes('断开')&&!states.includes('在线'))
})

test('主持端示例名单可读取，换群不匹配，拒绝覆盖已有名单',async t=>{
  const {mkdtempSync,rmSync}=await import('node:fs')
  const {tmpdir}=await import('node:os')
  const {join}=await import('node:path')
  const {execFileSync}=await import('node:child_process')
  const {dailyBindings}=await import('../src/daily.mjs')
  const {route}=await import('../src/conversations.mjs')
  const dir=mkdtempSync(join(tmpdir(),'roster-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const file=join(dir,'daily-rosters.json')
  const compile=()=>execFileSync(process.execPath,['roster.mjs','roster.example.json',file],{stdio:'pipe'})
  compile()
  assert.throws(compile,/EEXIST/)
  const lookup=await dailyBindings(file)
  const job={id:'demo-job',bot:{botId:'demo-orca-bot',chat:{sessionId:'demo-group-session'}}}
  const room=chatid=>route('demo-wecom-bot',{chattype:'group',chatid})
  assert.equal(lookup(job,room('demo-group'),'助手甲').members.length,2)
  assert.equal(lookup(job,room('other'),'助手甲'),undefined)
})
