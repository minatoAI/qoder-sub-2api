import {createHash} from 'node:crypto'
import {appendFileSync,mkdirSync,renameSync,statSync} from 'node:fs'
import {join} from 'node:path'
import type {Failure} from './protocol.ts'

type Phase='startup'|'request'|'query'|'waiting_tool'|'tool_result'|'recovery'
export type Reporter=(error:Failure,phase:Phase,owner?:string,started?:boolean,since?:number)=>void

// Do not serialize SDK messages, stacks, URLs, headers or arbitrary error names.
const exceptionNames=new Set([
  'Error','TypeError','RangeError','SyntaxError','AbortError','TimeoutError','APIError',
  'DaemonRpcError','DaemonProtocolError','DaemonRequestError','DaemonSessionAlreadyOpenError',
  'DaemonHeartbeatTimeoutError','QoderWorkerRuntimeError','QoderCliProcessError','FrameTooLargeError',
  'QoderCliInitializationError','ModelPolicyTimeoutError','ProtocolVersionMismatchError',
  'UnsupportedCliCapabilityError','ControlRequestError','AuthAccessTokenEnvVarError','AuthServiceAccountEnvVarError'
])
export function exceptionInfo(e:unknown){
  const cause=e instanceof Error?e.cause:undefined
  const code=(cause as {code?:unknown})?.code??(e as {code?:unknown})?.code
  const status=(e as {status?:unknown})?.status
  const name=e instanceof Error?e.name:'unknown'
  return {
    exception:exceptionNames.has(name)?name:'other',
    network:typeof code==='string'&&/^(ECONNRESET|ECONNREFUSED|EPIPE|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPERM|UND_ERR_(CONNECT_TIMEOUT|SOCKET|HEADERS_TIMEOUT|BODY_TIMEOUT))$/.test(code)?code:undefined,
    reported_status:typeof status==='number'&&Number.isInteger(status)&&status>=400&&status<=599?status:undefined
  }
}

export function errorLog(dir:string,limit=1024*1024):Reporter{
  const file=join(dir,'errors.jsonl')
  let warned=false
  return (error,phase,owner,started=false,since)=>{
    try{
      const {sdkCode,sdkType,sdkError,exception,network,reported_status}=error.info
      const line=JSON.stringify({
        time:new Date().toISOString(),pid:process.pid,
        thread:owner?createHash('sha256').update(owner).digest('hex').slice(0,8):'-',
        phase,status:error.status,code:error.code,sse_started:started,
        elapsed_ms:since===undefined?undefined:Date.now()-since,
        sdk_code:typeof sdkCode==='number'||typeof sdkCode==='string'?
          (/^-?\d{1,10}$/.test(String(sdkCode))?sdkCode:'other'):undefined,
        sdk_type:['success','error_during_execution','error_max_turns','error_max_budget_usd'].find(x=>x===sdkType),
        sdk_error:['authentication_failed','billing_error','rate_limit','invalid_request','server_error','unknown','max_output_tokens'].find(x=>x===sdkError),
        exception,network,reported_status
      })+'\n'
      mkdirSync(dir,{recursive:true})
      if((statSync(file,{throwIfNoEntry:false})?.size??0)+Buffer.byteLength(line)>limit)
        renameSync(file,join(dir,'errors.previous.jsonl'))
      appendFileSync(file,line,{mode:0o600})
    }catch{
      if(!warned)console.warn('Diagnostic log unavailable')
      warned=true
    }
  }
}
