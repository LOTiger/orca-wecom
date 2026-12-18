import test from 'node:test'
import assert from 'node:assert/strict'
import {clues,groupClues,withClues} from './context.mjs'

test('仅使用群内当前提问和引用文字，排除私聊、附件、路径和常见凭据',()=>{
  const frame={chattype:'group',mixed:{msg_item:[
    {text:{content:'需求 https://example.org/425'}},{file:{url:'private-file'}}]},
    quote:{text:{content:'计划周三，token='+'example123'+' /Users/demo/private [[企微附件:abc.png]]'}}}
  const context=groupClues(frame)
  assert.match(context[0],/425/)
  assert.match(context[1],/周三/)
  assert.match(context[1],/已隐藏/)
  assert.doesNotMatch(context.join(' '),/example123|abc.png|private/)
  assert.deepEqual(groupClues({...frame,chattype:'single'}),[])
})
test('多轮背景保留原问题和最新线索，旧端在长度限制内读取',()=>{
  const turns=['最初提问',...Array.from({length:10},(_,i)=>'机器人'+i+'：'+ '内容'.repeat(500))]
  const context=clues(turns)
  assert.equal(context.length,5)
  assert.equal(context[0],'最初提问')
  assert.match(context.at(-1),/机器人9/)
  const text=withClues('请分析',context)
  assert.ok(text.length<=1500)
  assert.match(text,/最初提问/)
  assert.match(text,/机器人9/)
})
