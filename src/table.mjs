import {readFile,appendFile} from 'node:fs/promises'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {clean} from './context.mjs'

// Only explicitly enrolled local sessions have a journal. No cloud credentials in the plugin.
export async function table(base=join(homedir(),'.config','orca-wecom-community')){
  const sessions=await readFile(join(base,'table.json'),'utf8').then(JSON.parse).catch(()=>[])
  if(!Array.isArray(sessions)||!sessions.length)return
  const allowed=new Set(sessions)
  return {
    includes:id=>allowed.has(id),
    record(id,entry){
      if(!allowed.has(id))return
      const row={name:entry.name,time:Date.now(),tag:entry.tag}
      if(entry.online)row.online=entry.online
      else row.text=clean(entry.text).slice(0,5000)
      return appendFile(join(base,'table.ndjson'),JSON.stringify(row)+'\n',{mode:0o600}).catch(()=>{})
    }
  }
}
