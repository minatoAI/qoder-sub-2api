import {validateImages} from './content.ts'
import {exceptionInfo} from './diagnostics.ts'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import { alias } from './sdk.ts'
import { config } from './config.ts'
import { Bridge, prepare, type Request } from './bridge.ts'
import { Stream, Failure, errorResponse } from './protocol.ts'

// Let Codex decide how to reduce history. Never rewrite the request to fit.
const wireLimit=64*1024*1024

async function readRequest(req:IncomingMessage){
  const chunks:Buffer[]=[]
  let size=0
  for await(const chunk of req.iterator({destroyOnReturn:false})){
    size+=chunk.length
    if(size>wireLimit){
      req.resume()
      throw new Failure(400,'context_length_exceeded')
    }
    chunks.push(chunk)
  }
  try{return JSON.parse(Buffer.concat(chunks).toString()) as Request}
  catch{throw new Failure(400,'invalid_json')}
}

export function makeServer(key:string,bridge:Bridge) {
  if(!key||key===process.env.QODER_ACCESS_TOKEN||key===process.env.CODEX_ROUTER_TOKEN||!/^[!-~]+$/.test(key))throw Error('invalid local key')
  const auth=Buffer.from('Bearer '+key)
  const completed={tool:0,text:0,withToolHistory:0}
  let inFlight=0
  async function handle(req:IncomingMessage,res:ServerResponse,owner:string) {
    const endpoint=req.method+' '+req.url
    if(endpoint==='GET /healthz'){
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({ok:true,service:'qoder-flash',pid:process.pid,mode:bridge.mode,inFlight,completed,sessions:bridge.sessions.size,pending:bridge.pending.size,config}))
      return
    }
    const token=Buffer.from(req.headers.authorization||'')
    if(token.length!==auth.length||!timingSafeEqual(auth,token))throw new Failure(401,'invalid_api_key')
    if(endpoint==='GET /v1/models'){
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({object:'list',data:[{id:alias,object:'model',owned_by:'qoder'}]}))
      return
    }
    if(endpoint!=='POST /v1/responses')throw new Failure(404,'unknown_endpoint')
    inFlight++
    res.once('close',()=>{inFlight--})
    const body=await readRequest(req)
    const out=new Stream(res)
    const prepared=prepare(body)
    await validateImages(prepared.prompt)
    if(res.destroyed)return
    const withHistory=prepared.input.some(i=>i.type==='function_call_output')
    res.once('finish',()=>{
      if(!out.completed)return
      completed[out.completed]++
      if(withHistory)completed.withToolHistory++
    })
    bridge.submit(prepared,owner,out)
  }
  return createServer((req,res)=>{
    const start=Date.now()
    res.on('finish',()=>{
      if(req.url==='/v1/responses')console.log('request',res.statusCode,Date.now()-start,'ms',bridge.sessions.size,'sessions')
    })
    const owner=String(req.headers['thread-id']||req.headers['session-id']||'')
    handle(req,res,owner).catch(e=>{
      const error=e instanceof Failure?e:new Failure(500,'internal_error')
      if(!(e instanceof Failure))error.info=exceptionInfo(e)
      bridge.report?.(error,'request',owner,res.headersSent,start)
      if(!res.destroyed&&!res.headersSent)errorResponse(res,error)
    })
  })
}
