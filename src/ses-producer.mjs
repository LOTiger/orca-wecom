// Only the trusted executor can sign. No chat or model-supplied issue numbers.
// The executor supplies native request metadata and the structured result of
// its own create operation. This module neither invokes nor retries a write.
import {sign} from 'node:crypto'
import {repo,snapshot,readSnapshot} from './ses-cnb.mjs'

const valid=s=>typeof s==='string' && s.length>0 && s.length<=256
export function producer({tenant,botId,wecom,pairing,mode},privateKey,deliver,read=readSnapshot){
  if(![tenant,botId,wecom,pairing].every(valid) || privateKey?.asymmetricKeyType!=='ed25519' ||
    privateKey.type!=='private' || (mode!==undefined && mode!=='owner-trial'))throw Error('Invalid issuer')
  function emit(event){
    const payload=JSON.stringify({v:1,tenant,botId,wecom,pairing,...event})
    return deliver({payload,signature:sign(null,Buffer.from(payload),privateKey).toString('base64')})
  }
  return {
    created(turn,audit){
      if(turn.botId!==botId || !valid(turn.session) || !valid(turn.request) ||
        audit.botId!==botId || audit.request!==turn.request || audit.session!==turn.session ||
        audit.repo!==repo || audit.operation!=='issues.create-issue' || audit.result!=='created' ||
        !valid(audit.receiptId) || !Number.isSafeInteger(audit.issue) || audit.issue<1 ||
        !Number.isSafeInteger(audit.at) || audit.at>Date.now() || Date.now()-audit.at>300000)return false
      return emit({repo,kind:'issue.created',issue:audit.issue,at:audit.at,creatorBotId:botId,
        session:turn.session,request:turn.request,result:'created',operation:audit.operation,
        receiptId:audit.receiptId,purpose:mode,initial:audit.baseline?.status})
    },
    // Called by an authorized trigger for a bound issue. No timer or credentials here.
    async refresh(issue){
      if(mode)return false
      const event=await read(issue)
      return event ? emit(event) : false
    },
    // Only accept the executor's fresh fixed-repository read, never a chat submission.
    observed(issue,response){
      const event=snapshot(issue,response)
      return !mode && event ? emit(event) : false
    }
  }
}
