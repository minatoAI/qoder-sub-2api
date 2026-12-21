import {randomUUID} from 'node:crypto'
import {Bridge,Session,prepare} from './bridge.ts'
import {config} from './config.ts'
import {bad,Failure,Stream} from './protocol.ts'

class SingleRequest extends Session {
  override async invoke(name:string,args:unknown):Promise<never> {
    if(this.closed||!this.current)throw Error('request ended')
    this.current.finish({type:'function_call',name,arguments:JSON.stringify(args),call_id:'call_qd_'+randomUUID()})
    // Cancel before returning to MCP. Never invent a tool result.
    this.stop()
    throw Error('tool handed to client')
  }
}

export class Stateless extends Bridge {
  override readonly mode='stateless'
  override submit(p:ReturnType<typeof prepare>,owner:string,out:Stream){
    const effort=p.effort??config.defaultEffort
    if(!this.efforts.includes(effort))bad('unsupported_reasoning_effort')
    if(this.sessions.size>=config.maxConcurrent)throw new Failure(429,'qoder_busy')
    const calls=new Map<string,string>()
    for(const i of p.input){
      if(i.type!=='function_call'&&i.type!=='function_call_output')continue
      if(typeof i.call_id!=='string'||!i.call_id)bad('missing_call_id')
      if(i.type==='function_call'){
        if(typeof i.name!=='string'||!i.name||calls.has(i.call_id))bad('tool_mismatch')
        calls.set(i.call_id,i.name)
      }else{
        const name=calls.get(i.call_id)
        if(!name||(i.name!==undefined&&i.name!==name))bad('tool_mismatch')
        calls.set(i.call_id,'')
      }
    }
    if([...calls.values()].some(Boolean))bad('missing_tool_result')
    if(calls.size&&!p.input.some(i=>i.role==='user'))bad('missing_task')
    const s=new SingleRequest(this,owner)
    if(calls.size)s.phase='tool_result'
    s.effort=effort
    this.sessions.add(s)
    s.attach(out)
    void s.run(calls.size?{...p,system:p.system+'\nCompleted calls in history already ran. Use their results as data. Do not repeat completed operations.'}:p)
  }
}
