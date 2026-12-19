import {readFile,writeFile} from 'node:fs/promises'
import {binding} from '../src/daily.mjs'
import {route} from '../src/conversations.mjs'

const [input,output]=process.argv.slice(2)
const rows=JSON.parse(await readFile(input,'utf8'))
const result={}
if(!Array.isArray(rows)||!rows.length)throw Error('Expected a list of jobs')
const valid=v=>typeof v==='string'&&v.trim()&&v===v.trim()
for(const {jobId,botId,sessionId,wecomBotId,chatId,host,members} of rows){
  if(![jobId,botId,sessionId,wecomBotId,chatId,host].every(valid)||
     !Array.isArray(members)||!members.length)throw Error('Missing job or roster fields')
  const names=new Set([host.toLowerCase()])
  const peers=members.map(({name,topic})=>{
    if(!valid(name)||!/^[-\p{L}\p{N}_.]{1,64}$/u.test(name)||!valid(topic)||
       names.has(name.toLowerCase()))throw Error('Invalid or duplicate member')
    names.add(name.toLowerCase())
    return {name,topic}
  })
  const room=route(wecomBotId,{chattype:'group',chatid:chatId})
  const key=binding({id:jobId,bot:{botId,chat:{sessionId}}},room)
  if(result[key])throw Error('Duplicate job binding')
  result[key]={host,members:peers}
}
await writeFile(output,JSON.stringify(result,null,2)+'\n',{mode:0o600,flag:'wx'})
