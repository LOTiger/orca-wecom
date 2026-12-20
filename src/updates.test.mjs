import {test} from 'node:test'
import assert from 'node:assert/strict'
import {newer,unpack} from './updates.mjs'
import {generateKeyPairSync,sign,createHash,createCipheriv,randomBytes} from 'node:crypto'
import {gzipSync} from 'node:zlib'
test('仅接受更高的三段版本号',()=>{
  assert.ok(newer('0.6.15','0.6.9'))
  assert.ok(!newer('0.6.14','0.6.15'))
  assert.ok(!newer('0.6.15','0.6.15'))
  assert.throws(()=>newer('../','0.6.15'))
})
test('校验发布签名和中转密钥，拒绝篡改与越界路径',()=>{
  const {publicKey,privateKey}=generateKeyPairSync('ed25519')
  const key=randomBytes(32).toString('hex')
  function pack(extra={}){
    const iv=randomBytes(12)
    const cipher=createCipheriv('aes-256-gcm',createHash('sha256').update('orca-wecom-release:'+key).digest(),iv)
    const files={'orca-plugin.json':JSON.stringify({id:'lotiger-wecom',main:'src/worker.mjs',version:'1.2.3'}),'src/worker.mjs':'worker','src/panel.tsx':'panel',...extra}
    const data=Buffer.concat([iv,cipher.update(gzipSync(JSON.stringify(files))),cipher.final(),cipher.getAuthTag()])
    return Buffer.concat([sign(null,data,privateKey),data])
  }
  const data=pack()
  assert.equal(unpack(data,key,publicKey).version,'1.2.3')
  assert.throws(()=>unpack(data,key),/signature/)
  assert.throws(()=>unpack(data,'other',publicKey))
  assert.throws(()=>unpack(pack({'../test':'bad'}),key,publicKey),/files/)
  data[85]^=1
  assert.throws(()=>unpack(data,key,publicKey),/signature/)
})
test('固定目录更新失败恢复，成功保留来源，拒绝修改非托管目录',async t=>{
  const {stage,replace}=await import('./updates.mjs')
  const {mkdtemp,readFile,rm}=await import('node:fs/promises')
  const {tmpdir}=await import('node:os')
  const {join}=await import('node:path')
  const root=await mkdtemp(join(tmpdir(),'wecom-test-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const files=version=>({'orca-plugin.json':JSON.stringify({id:'lotiger-wecom',version})})
  const dir=await stage(files('1.0.0'),'1.0.0',root)
  const next={files:files('1.0.1'),version:'1.0.1'}
  const current=async()=>JSON.parse(await readFile(join(dir,'orca-plugin.json'))).version
  await assert.rejects(replace(dir,'1.0.0',next,async()=>{throw Error('approval')},()=>true),/approval/)
  assert.equal(await current(),'1.0.0')
  await replace(dir,'1.0.0',next,async()=>{},()=>true)
  assert.equal(await current(),'1.0.1')
  await rm(join(dir,'managed.txt'))
  await assert.rejects(replace(dir,'1.0.1',next,assert.fail,()=>true))
})

test('文件切换时收到消息，保留旧版本和全部连接',async t=>{
  const {pauseForUpdate,stage,replace}=await import('./updates.mjs')
  const {mkdtemp,readFile,rm,readdir}=await import('node:fs/promises')
  const root=await mkdtemp('/tmp/wecom-update-')
  t.after(()=>rm(root,{recursive:true,force:true}))
  const files=version=>({'orca-plugin.json':JSON.stringify({id:'lotiger-wecom',version})})
  const dir=await stage(files('1.0.0'),'1.0.0',root)
  let busy=false
  const active=new Map([['a',{idle:()=>true,stop:assert.fail}],['b',{idle:()=>!busy,stop:assert.fail}]])
  await assert.rejects(replace(dir,'1.0.0',{files:files('1.0.1'),version:'1.0.1'},
    ()=>pauseForUpdate(active),()=>{queueMicrotask(()=>{busy=true});return true}),/busy/)
  assert.equal(JSON.parse(await readFile(dir+'/orca-plugin.json')).version,'1.0.0')
  assert.equal((await readdir(root)).length,1)
})

test('面板更新等待多个机器人回复结束，准备时再次变忙自动延后，安装失败恢复连接',async t=>{
  const {stage,updater}=await import('./updates.mjs')
  const {mkdtemp,readFile,rm}=await import('node:fs/promises')
  const root=await mkdtemp('/tmp/wecom-update-')
  t.after(()=>rm(root,{recursive:true,force:true}))
  const current=JSON.parse(await readFile(new URL('../orca-plugin.json',import.meta.url)))
  const files=version=>({'orca-plugin.json':JSON.stringify({id:current.id,version})})
  const dir=await stage(files(current.version),current.version,root)
  const handlers=new Map(),events=[]
  let busy='a',checks=0
  const active=new Map(['a','b'].map(botId=>[botId,{config:{botId},idle:()=>busy!==botId,
    stop:()=>events.push('stop '+botId),start:()=>events.push('start '+botId)}]))
  const {promise,resolve}=Promise.withResolvers()
  const orca={storage:new Map(),log:()=>{},panels:{handle:(key,fn)=>handlers.set(key,fn),post:(key,state)=>{if(!state.running)resolve(state)}}}
  const stop=await updater(orca,async()=>'relay',active,{
    fetchRelease:()=>({files:files('99.0.0'),version:'99.0.0'}),
    wait:async()=>{events.push('reply '+busy);busy=''},
    invoke:async action=>{
      if(action==='list'){
        if(++checks===1)busy='b'
        return {stdout:JSON.stringify({result:{plugins:[{pluginKey:'local.'+current.id,version:current.version,source:{kind:'local-path',reference:dir}}]}})}
      }
      events.push(action)
      throw Error('installation failed')
    }
  })
  t.after(stop)
  handlers.get('releaseCheck')()
  assert.match((await promise).message,/更新失败/)
  assert.deepEqual(events,['reply a','reply b','stop a','stop b','update','start a','start b'])
  assert.equal(JSON.parse(await readFile(dir+'/orca-plugin.json')).version,current.version)
})
