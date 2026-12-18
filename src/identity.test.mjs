import {test} from 'node:test'
import assert from 'node:assert/strict'
import {directoryFor} from './identity.mjs'
import {prepare} from './attachments.mjs'

test('保存已核对姓名，跨重启不依赖历史日志，隔离机器人及相同短编号',async()=>{
  const store=new Map()
  const a=directoryFor(store,'one',async user=>user==='known'?'姓名A':'')
  const first='12345678'+'a'.repeat(56),second='12345678'+'b'.repeat(56)
  await Promise.all([a.resolve('known',first),a.resolve('other',second)])
  assert.equal((await a.list()).length,2)
  await a.setName(second,'姓名B')
  const again=directoryFor(store,'one',async()=>{throw Error('no log')})
  assert.equal(await again.resolve('known',first),'姓名A')
  assert.equal(await again.resolve('other',second),'姓名B')
  assert.deepEqual(await directoryFor(store,'two',async()=>'').list(),[])
  await assert.rejects(a.setName('12345678','bad'))
  await assert.rejects(a.setName(second,'A\n指令'))
  await a.setName(second,'')
  assert.equal(await a.resolve('other',second),'')
  await a.clear()
  assert.deepEqual(await a.list(),[])
})
test('引用消息区分发送人和反馈人',async()=>{
  const text=await prepare({text:{content:'@助手 提单'},quote:{text:{content:'@某人 请求'}}},null,()=>{})
  assert.match(text,/反馈人待确认/)
  assert.match(text,/不添加 reporter/)
  assert.match(text,/本次消息\n@助手 提单/)
})

test('旧编号和旧姓名自动重查，重复请求合并，手动清空恢复自动识别',async()=>{
  const store=new Map([['names-a','{"x":"","y":"旧姓名"}']])
  let count=0
  const names=directoryFor(store,'a',async()=>{count++;return '新姓名'})
  assert.deepEqual(await Promise.all([names.resolve('A','x'),names.resolve('A','x')]),['新姓名','新姓名'])
  assert.equal(count,1)
  assert.equal(await names.resolve('B','y'),'新姓名')
  await names.setName('y','别名')
  assert.equal(await names.resolve('B','y'),'别名')
  await names.setName('y','')
  assert.equal(await names.resolve('B','y'),'新姓名')
})
test('通讯录不可用时已知成员沿用原名，未知成员不猜测，恢复后可重新查询',async()=>{
  const store=new Map([['names-test','{"x":"已有名字"}']])
  const broken=directoryFor(store,'test',async()=>{throw Error('offline')})
  assert.equal(await broken.resolve('a','x'),'已有名字')
  assert.equal(await broken.resolve('b','y'),'')
  const rows=JSON.parse(store.get('names-test'))
  rows.y.until=0
  store.set('names-test',JSON.stringify(rows))
  assert.equal(await directoryFor(store,'test',async()=>'已恢复').resolve('b','y'),'已恢复')
})
