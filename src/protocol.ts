import { randomUUID } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import { alias } from './sdk.ts'
import type {exceptionInfo} from './diagnostics.ts'

export class Failure extends Error {
  info:Partial<ReturnType<typeof exceptionInfo>> & {sdkCode?:number|string,sdkType?:string,sdkError?:string}={}
  status: number
  code: string
  constructor(status:number, code:string) {
    super(code)
    this.status=status
    this.code=code
  }
}
export function bad(code:string):never { throw new Failure(400,code) }

export function upstreamError(reason:unknown, code?:string|number, subtype?:string) {
  if(subtype==='error_max_turns'||Number(code)===47902)return new Failure(400,'qoder_max_turns')
  // SDK todayUsageLimitExceeded also carries HTTP 403. The business code wins.
  if(Number(code)===110)return new Failure(503,'qoder_daily_limit_exceeded')
  const text=String(reason)
  if(Number(code)===413||(reason as {status?:number})?.status===413||
    /\b(?:HTTP(?:\/\d(?:\.\d)?)?\s+413|(?:payload|request[ _-](?:entity|body))[ _-]too[ _-]large)\b|context.length|context.window|too many tokens/i.test(text))
    return new Failure(400,'context_length_exceeded')
  if([113,115,116,117,118,122].includes(Number(code)))return new Failure(503,'qoder_credits_depleted')
  if(Number(code)===105)return new Failure(503,'qoder_auth_failed')
  if(Number(code)===10605)return new Failure(503,'qoder_queue_timeout')
  if (/quota|insufficient.credit|balance|额度不足|用量已|credit.*(exhaust|insufficient)/i.test(text))
    return new Failure(503,'qoder_credits_depleted')
  const http=text.match(/(?:^|\bHTTP(?:\/\d(?:\.\d)?)?\s+|\bstatus(?: code)?[ :=]+)(401|403|429)\b/im)
  const status=Number((reason as {status?:number})?.status??http?.[1]??code)
  if (status===429||/rate.limit|too many requests|限流/i.test(text)) return new Failure(429,'qoder_rate_limit')
  if (status===401||status===403||/authentication|unauthorized|token.*(expired|invalid)/i.test(text)) return new Failure(503,'qoder_auth_failed')
  return new Failure(502,'qoder_unavailable')
}

export function errorResponse(res:ServerResponse, e:Failure) {
  const type=e.status===429?'rate_limit_error':e.status===401?'authentication_error':e.status>=500?'server_error':'invalid_request_error'
  if(e.status===429)res.setHeader('retry-after','5')
  const message=e.code==='context_length_exceeded'?'Request too large. Compact history or use smaller attachments.':
    e.code==='image_too_large'?'Reduce the image to at most 8 MiB and 32 million pixels.':e.code
  res.writeHead(e.status,{'content-type':'application/json'}).end(JSON.stringify({error:{type,code:e.code,message}}))
}

export type Call={type:'function_call',name:string,arguments:string,call_id:string}
export type Usage={input_tokens?:number|null,output_tokens?:number|null,cache_read_input_tokens?:number|null,cache_creation_input_tokens?:number|null}
export class Stream {
  completed?:'tool'|'text'
  res:ServerResponse
  started=false
  sequence=0
  text=''
  usage:Usage={}
  private msg='msg_'+randomUUID()
  private info={id:'resp_'+randomUUID(),object:'response',model:alias,created_at:Math.floor(Date.now()/1000)}
  constructor(res:ServerResponse){this.res=res}
  private emit(type:string,data:object) {
    const event={type,sequence_number:this.sequence++,...data}
    this.res.write('event: '+type+'\ndata: '+JSON.stringify(event)+'\n\n')
  }
  private start() {
    if(this.started)return
    this.started=true
    this.res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-store'})
    const response={...this.info,status:'in_progress',output:[]}
    this.emit('response.created',{response})
    this.emit('response.in_progress',{response})
  }
  delta(delta:string) {
    if(!delta)return
    this.start()
    if(!this.text){
      this.emit('response.output_item.added',{output_index:0,item:{type:'message',role:'assistant',status:'in_progress',id:this.msg,content:[]}})
      this.emit('response.content_part.added',{item_id:this.msg,output_index:0,content_index:0,part:{type:'output_text',text:'',annotations:[]}})
    }
    this.text+=delta
    this.emit('response.output_text.delta',{item_id:this.msg,output_index:0,content_index:0,delta})
  }
  finish(call?:Call) {
    this.start()
    const output:object[]=[]
    if(this.text){
      const coords={item_id:this.msg,output_index:0,content_index:0}
      const part={type:'output_text',text:this.text,annotations:[]}
      this.emit('response.output_text.done',{...coords,text:this.text})
      this.emit('response.content_part.done',{...coords,part})
      const item={type:'message',id:this.msg,role:'assistant',status:'completed',content:[part]}
      output.push(item)
      this.emit('response.output_item.done',{item,output_index:0})
    }
    if(call){
      const id='fc_'+randomUUID()
      const output_index=output.length
      const item={id,...call,status:'completed'}
      this.emit('response.output_item.added',{output_index,item:{...item,arguments:'',status:'in_progress'}})
      this.emit('response.function_call_arguments.delta',{output_index,item_id:id,delta:call.arguments})
      this.emit('response.function_call_arguments.done',{output_index,item_id:id,arguments:call.arguments,name:call.name})
      this.emit('response.output_item.done',{item,output_index})
      output.push(item)
    }
    const cached=this.usage.cache_read_input_tokens??0
    const input_tokens=(this.usage.input_tokens??0)+cached+(this.usage.cache_creation_input_tokens??0)
    const output_tokens=this.usage.output_tokens??0
    const usage={input_tokens,output_tokens,total_tokens:input_tokens+output_tokens,input_tokens_details:{cached_tokens:cached}}
    this.emit('response.completed',{response:{...this.info,status:'completed',output,usage}})
    this.completed=call?'tool':'text'
    this.res.end()
  }
  fail(e:Failure) {
    if(!this.res.destroyed&&!this.res.writableEnded){
      if(!this.started)errorResponse(this.res,e)
      else {
        this.emit('response.failed',{response:{...this.info,status:'failed',output:[],error:{code:e.code,message:e.code}}})
        this.res.end()
      }
    }
  }
}
