import {test} from 'node:test'
import assert from 'node:assert/strict'
import {multipart,splitMarkdown} from './multipart.mjs'
const link='[PR #3215](https://example.com/repo/pulls/3215)'
const body=Array.from({length:35},(_,i)=>(i+1)+'. **会话优化** '+ '内容'.repeat(30)+link+'\n').join('')
const mock=()=>({storage:new Map(),log(){}})

test('短消息原样，长日报编号、中文、表情与链接完整',()=>{
  assert.deepEqual(splitMarkdown('a'.repeat(4000)),['a'.repeat(4000)])
  for(const text of [body,'🌏'.repeat(990)+link+'内容'.repeat(40),'中文'.repeat(8000)]) {
    const parts=splitMarkdown(text)
    assert.ok(parts.length>1)
    assert.equal(parts.join(''),text)
    assert.ok(parts.every(p=>Buffer.byteLength(p)<=4000 && !p.includes('�')))
    if(text.includes(link)) assert.equal(parts.reduce((n,p)=>n+p.split(link).length-1,0),text.split(link).length-1)
  }
})
test('跨段代码块每条单独闭合并保留语言',()=>{
  const fence='```'
  const parts=splitMarkdown(fence+'js\n'+'console.log(1)\n'.repeat(700)+fence)
  assert.ok(parts.every(x=>x.startsWith(fence+'js') && x.endsWith(fence)))
})
test('定时任务中途断线重启，续发未确认的段落',async()=>{
  const orca=mock(),sent=[]
  const broken=multipart(orca,'bot',async(_,text)=>{if(sent.length)throw Error('offline');sent.push(text)})
  await assert.rejects(broken('room',body,'run'))
  const send=multipart(orca,'bot',async(_,text)=>{sent.push(text)})
  const clear=await send('room',body,'run')
  assert.deepEqual(sent,splitMarkdown(body))
  await clear()
  assert.equal(orca.storage.size,0)
})
test('普通答复第一段走流式，同群后续消息不插队',async()=>{
  const sent=[],send=multipart(mock(),'bot',async(room,text)=>sent.push([room,text]))
  await Promise.all([send('group',body,null,async part=>sent.push(['stream',part])),send('group','下一条')])
  assert.deepEqual(sent.map(x=>x[1]),[...splitMarkdown(body),'下一条'])
  assert.equal(sent[0][0],'stream')
  assert.ok(sent.slice(1).every(x=>x[0]==='group'))
})
