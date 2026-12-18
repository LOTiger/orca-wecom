import {test} from 'node:test'
import assert from 'node:assert/strict'
import {generatedPath,stageGenerated} from './generated.mjs'
import {digest} from './followups.mjs'

const user=text=>({body:{role:'user',blocks:[{type:'text',text}]}})
const row=(text,presentation,path,turnItemId='t')=>({turnScope:{turnItemId},body:{role:'assistant',blocks:[
  {type:'text',text,presentation},{type:'image-ref',path}
]}})
const job={session:'s',prompt:digest('改下这张图'),contact:{group:true}}
const input=user('改下这张图'),final=row('完成')
const image=row('Generated image','generated-image','result')
const view=row('Viewed image','image-operation','source')
test('引用改图只发同轮生成结果，后续消息不串图',()=>{
  const page={sessionId:'s',items:[input,view,image,final,user('下一条'),row('X','generated-image','other')]}
  assert.equal(generatedPath(page,job,'完成'),'result')
  for(const items of [[input,view,final],[image,input,final],[input,{...image,agentId:'child'},final],
    [input,image,user('下一条'),final],[input,image,row('完成',null,null,'other')],[input,input,image,final]]){
    assert.equal(generatedPath({sessionId:'s',items},job,'完成'),undefined)
  }
  assert.equal(generatedPath(page,{...job,session:'other'},'完成'),undefined)
})
test('不读取任意路径，已声明附件时不重复附图',async()=>{
  const read=async()=>({sessionId:'s',items:[input,row('X','generated-image','/tmp/other.png'),final]})
  await assert.rejects(stageGenerated(job,'完成',read))
  assert.equal(await stageGenerated({...job,contact:{exportId:'1'.repeat(13)+'-'+'a'.repeat(36)}},'完成\n[[企微附件:图片.png]]',assert.fail),undefined)
})
