import {execFile} from 'node:child_process'
import {clean} from './context.mjs'
import {promisify} from 'node:util'

export const repo=process.env.ORCA_WECOM_TICKETING_REPO||process.env.ORCA_WECOM_CNB_REPO||'example/project'
const execute=promisify(execFile)
const ticketCli=process.env.ORCA_WECOM_TICKETING_CLI||process.env.ORCA_WECOM_CNB_CLI||'/opt/homebrew/bin/cnb'
const open=new Set(['status/backlog','status/todo','status/in-progress','status/blocked'])
const closed=new Map([['status/done','completed'],['status/cancelled','not_planned']])

// Called by the trusted producer for an already bound issue. Never expose raw
// CLI output or child-process errors to a chat, log or signing interface.
export async function readSnapshot(issue,byStatus=false){
  if(!Number.isSafeInteger(issue)||issue<1)throw Error('Invalid issue')
  try{
    const {stdout}=await execute('/opt/homebrew/bin/node',[ticketCli,
      'issues','get-issue','--repo',repo,'--number',String(issue),'-v'
    ],{timeout:15000,maxBuffer:2*1024*1024})
    const response=JSON.parse(stdout)
    const event=snapshot(issue,response,byStatus)
    if(event?.status==='closed'){
      const d=response.data
      let comments=[]
      if(d.invisible===false&&d.comment_count!==0){
        try{
          const result=await execute('/opt/homebrew/bin/node',[ticketCli,
            'issues','list-issue-comments','--repo',repo,'--number',String(issue),
            '--sort','-created','--page-size','5','-v'
          ],{timeout:6000,maxBuffer:1024*1024})
          const page=JSON.parse(result.stdout)
          if(page.status===200&&Array.isArray(page.data))comments=page.data
        }catch{} // Missing comments must not prevent a closure notification.
      }
      event.summary=closureSummary(d,comments)
    }
    return event
  }catch{
    throw Error('工单快照不可用')
  }
}

export function snapshot(issue,response,byStatus=false){
  const d=response?.data
  if(!Number.isSafeInteger(issue)||issue<1||response?.status!==200||d?.number!==String(issue))return null
  let status
  if(byStatus){
    if(!['open','closed'].includes(d.state))return null
    status=d.state
    if(status==='open'&&Array.isArray(d.labels)){
      const labels=d.labels.filter(l=>l?.name?.startsWith?.('status/'))
      if(labels.length===1&&labels[0].name==='status/in-progress')status='status/in-progress'
    }
  }else{
    if(!Array.isArray(d.labels)||d.labels.some(l=>typeof l?.name!=='string'))return null
    const statuses=d.labels.map(l=>l.name).filter(s=>s.startsWith('status/'))
    if(statuses.length!==1)return null
    status=statuses[0]
    if(open.has(status)){
      if(d.state!=='open')return null
    }else if(!closed.has(status)||d.state!=='closed'||closed.get(status)!==d.state_reason)return null
  }
  // 外部工单 updated_at has second precision. Drop ties instead of inventing an order.
  const revision=Date.parse(d.updated_at)
  const at=Date.now()
  if(!Number.isSafeInteger(revision)||revision<=0||revision>at)return null
  const closedAt=status==='closed'?Date.parse(d.closed_at):NaN
  return {...(closedAt>0&&closedAt<=revision?{closedAt}:{}),repo,issue,kind:'issue.snapshot',status,revision,at}
}

// Only the short subject and a fixed outcome leave the ticket system. Never quote comments.
export function closureSummary(d,comments=[]){
  if(d.invisible!==false)return ''
  const title=typeof d.title==='string'?clean(d.title).replace(/^【[^】]+】\s*/,'')
    .replace(/^(?:修复|优化)[:：\s]*/,'').split(/[。！？\n]/)[0]
    .replace(/，[^，]*时报(?:错|\s).*$/,'').replace(/[「」]/g,'').trim():''
  const safe=title&&!/[<>@#\[\]`*]|:\/\/|\d{8}|[a-zA-Z0-9_-]{24}/.test(title)
  const topic=safe?'「'+(Array.from(title).length>52?Array.from(title).slice(0,51).join('')+'…':title)+'」':'该问题'
  if(d.state_reason==='not_planned')return topic+'暂不安排处理'
  if(d.state_reason!=='completed')return topic+'暂无处理说明'
  const change=d.labels?.some?.(l=>l?.name==='type/requirement')?'优化':'修复'
  for(const comment of comments){
    if(typeof comment?.body!=='string')continue
    const text=comment.body.replace(/<!--[^]*?-->|\x60|\*\*/g,'').replace(/^>.*$/gm,'').trim()
    if(/自动审阅|待人工确认/.test(text))continue
    if(/回滚|已撤销|未修复|仍未解决|尚未修复|暂不修复/.test(text))break
    if(/重复提单|重复工单|重复提交，关闭/.test(text))return topic+'与已有工单重复，后续由原单跟进'
    if(/无法复现|未能复现|暂未复现/.test(text))return topic+'暂未复现'
    const pending=/未.{0,5}(?:合入|合并|进入|包含|同步|覆盖).{0,6}test|test.{0,8}(?:未包含|未合入|不含|不包含)/i.test(text)
    const fixed=/已(?:有修复|完成修复|修复|解决)|修复后已验证/.test(text)
    if(/[?？]|是否|如果|待合入|计划合入|预计合入|待合并|计划合并|不要合入|暂无发版计划|不随下版|未计划发版/.test(text))break
    if(!pending&&
      /(?:已(?:经)?\s*|[（(]\s*)(?:合入|合并到|合并至|合并进)\s*test\b|test\s*(?:环境|分支)?\s*已(?:经)?修复/i.test(text)){
      return topic+'已在测试分支完成'+change+'，预计下个版本生效'
    }
    if(fixed&&pending)return topic+'已'+change+'，尚未进入测试分支，发版时间待确认'
    if(fixed)return topic+'已'+change+'，具体发版时间待确认'
    if(pending)break
  }
  return topic+'已完成关闭流程'
}
