import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm,readFile,writeFile,readdir} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {table} from './table.mjs'
test('圆桌仅记录明确启用的本机会话，不写入其他群、路径和会话编号',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'wecom-table-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  assert.equal(await table(dir),undefined)
  await writeFile(join(dir,'table.json'),'["local-id"]')
  const journal=await table(dir)
  await journal.record('other',{name:'other',text:'ignored'})
  assert.deepEqual(await readdir(dir),['table.json'])
  await journal.record('local-id',{name:'bot',text:'ok /Users/demo/private'})
  const text=await readFile(join(dir,'table.ndjson'),'utf8')
  assert.doesNotMatch(text,/other|local-id|private/)
  assert.match(text,/ok/)
})
