import {test,type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter,once} from 'node:events'
import {errorLog,exceptionInfo} from '../src/diagnostics.ts'
import {mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import {Bridge,prepare,Session} from '../src/bridge.ts'
import {makeServer} from '../src/server.ts'
import {Failure,Stream,upstreamError} from '../src/protocol.ts'
import {alias,selectModel} from '../src/sdk.ts'
import {config} from '../src/config.ts'
import {z} from 'zod'
import type {ModelInfo,Query,SDKUserMessage} from '@qoder-ai/qoder-agent-sdk'
import type {ServerResponse} from 'node:http'
const basic={model:alias,stream:true,input:'Hi'}
function logFixture(t:TestContext){
  const dir=mkdtempSync(join(tmpdir(),'qoder-test-log-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const read=(file='errors.jsonl')=>readFileSync(join(dir,file),'utf8').trim().split('\n').map(line=>JSON.parse(line))
  return {dir,read}
}
test('diagnostics rotate and omit arbitrary SDK strings, exception text and raw thread IDs',t=>{
  const {dir,read}=logFixture(t)
  const report=errorLog(dir,400)
  const error=new Failure(502,'qoder_unavailable')
  error.info={sdkCode:10605,sdkType:'error_during_execution',sdkError:'server_error'}
  report(error,'query','private-thread')
  const e=Object.assign(new Error('private-message'),{status:503,name:'private-name',cause:{code:'ECONNRESET'}})
  error.info={...exceptionInfo(e),sdkCode:'private-secret',sdkType:'private-type',sdkError:'private-error'}
  report(error,'recovery','private-thread',true)
  const [first]=read('errors.previous.jsonl'),[second]=read()
  assert.equal(first.sdk_code,10605)
  assert.equal(first.sdk_type,'error_during_execution')
  assert.equal(first.sdk_error,'server_error')
  assert.equal(first.thread,createHash('sha256').update('private-thread').digest('hex').slice(0,8))
  assert.equal(second.network,'ECONNRESET')
  assert.equal(second.reported_status,503)
  assert.equal(second.sse_started,true)
  assert.doesNotMatch(JSON.stringify([first,second]),/private/)
  t.mock.method(console,'warn',()=>{})
  assert.doesNotThrow(()=>errorLog(join(dir,'errors.jsonl'))(error,'startup'))
})
test('local session cap rejects only overflow and releases slots',t=>{
  const bridge=new Bridge('dfmodel')
  t.after(()=>bridge.close())
  t.mock.method(Session.prototype,'run',async()=>{})
  const submit=()=>bridge.submit(prepare(basic),'owner',new Stream(new EventEmitter() as ServerResponse))
  for(let i=0;i<config.maxConcurrent;i++)submit()
  assert.equal(bridge.sessions.size,config.maxConcurrent)
  assert.throws(submit,{status:429,code:'qoder_busy'})
  bridge.sessions.values().next().value!.stop()
  submit()
  assert.equal(bridge.sessions.size,config.maxConcurrent)
  for(const s of bridge.sessions)s.stop()
})
test('only enabled assistant DeepSeek-Flash can be chosen',()=>{
 const m={displayName:'DeepSeek-Flash',value:'dfmodel',isEnabled:true,serverScene:'assistant',source:'system'} as ModelInfo
 assert.equal(selectModel([m]),m)
 for(const wrong of [{isEnabled:false},{value:'qfmodel'},{source:'user'},{serverScene:'qcode'}])
   assert.throws(()=>selectModel([{...m,...wrong} as ModelInfo]))
 assert.throws(()=>selectModel([m,m]))
})
test('history preserves roles and data boundaries',()=>{
 const p=prepare({...basic,instructions:'instructions',input:[{role:'developer',content:'rules'},{role:'assistant',content:'remember'},{type:'function_call',name:'x',call_id:'1',arguments:'{}'},{type:'function_call_output',call_id:'1',output:[{type:'input_text',text:'tool response'}]},{role:'user',content:'now'}]})
 assert.equal(p.system,'instructions')
 assert.ok(typeof p.prompt==="string")
 assert.match(p.prompt,/developer.*rules.*assistant.*remember.*function_call.*tool response/s)
 assert.ok(p.prompt.endsWith('now'))
})
test('rejects unsupported requests before inference',()=>{
 for(const fields of [{previous_response_id:'x'},{stream:false},{model:'auto'},{input:[]},{tools:[{type:'web_search' as const}]},{input:[{role:'user',content:[{type:'encrypted_content'}]}]}])
   assert.throws(()=>prepare({...basic,...fields}))
})
test('API enforces separate key, local-only discovery and rejects stale calls',async t=>{
 const bridge=new Bridge('dfmodel')
 const {dir,read}=logFixture(t)
 bridge.report=errorLog(dir)
 const server=makeServer('fixture',bridge)
 server.listen(0,'127.0.0.1')
 await once(server,'listening')
 t.after(()=>{server.close();bridge.close()})
 const addr=server.address()
 assert.ok(addr&&typeof addr==='object'&&addr.address==='127.0.0.1')
 const url='http://127.0.0.1:'+addr.port
 const headers={authorization:'Bearer fixture'}
 assert.equal((await fetch(url+'/healthz')).status,200)
 assert.equal((await fetch(url+'/v1/models')).status,401)
 assert.equal((await fetch(url+'/v1/models',{headers})).status,200)
 const reply=await fetch(url+'/v1/responses',{method:'POST',headers,body:JSON.stringify({...basic,input:[{type:'function_call_output',call_id:'call_qd_gone',output:'result'}]})})
 assert.equal(reply.status,409)
 assert.deepEqual(read().map(r=>r.code),['invalid_api_key','tool_session_missing'])
 assert.doesNotMatch(JSON.stringify(read()),/fixture|call_qd_gone/)
 assert.equal(bridge.sessions.size,0)
})
test('SSE emits ordered tool and text output, terminal usage, and failure',()=>{
 for(const fail of [false,true]){
 const events:any[]=[]
 let ends=0
 const res={writeHead(){},write(data:string){events.push(JSON.parse(data.split('data: ')[1]))},end(){ends++}} as unknown as ServerResponse
 const stream=new Stream(res)
 stream.delta('hello')
 if(fail)stream.fail(upstreamError('sensitive'))
 else stream.finish({type:'function_call',name:'test',arguments:'{}',call_id:'abc'})
 assert.equal(ends,1)
 assert.deepEqual(events.map(e=>e.sequence_number),events.map((_,i)=>i))
 assert.equal(events[0].type,'response.created')
 assert.equal(events.at(-1).type,fail?'response.failed':'response.completed')
 if(!fail)assert.deepEqual(events.at(-1).response.output,events.filter(e=>e.type==='response.output_item.done').map(e=>e.item))
 assert.ok(!JSON.stringify(events).includes('sensitive'))
 }
})
test('upstream payload errors are reported to Codex without a server retry',()=>{
 for(const reason of [{status:413},'HTTP 413','413 Payload Too Large','Request Entity Too Large','context_length_exceeded']){
   const error=upstreamError(reason)
   assert.equal(error.status,400)
   assert.equal(error.code,'context_length_exceeded')
 }
 assert.equal(upstreamError('',413).code,'context_length_exceeded')
 assert.equal(upstreamError('request id 413').status,502)
})
test('SDK turn exhaustion takes precedence over incidental numbers in result metadata',()=>{
 for(const error of [upstreamError('elapsed_ms 1429',47902),upstreamError('id 401',undefined,'error_max_turns')]){
   assert.equal(error.status,400)
   assert.equal(error.code,'qoder_max_turns')
 }
})
test('credits, authentication and rate limits are distinct',()=>{
 for(const code of ['110',110]){
   const error=upstreamError('HTTP 403 daily limit exceeded, id 429',code,'error_during_execution')
   assert.equal(error.status,503)
   assert.equal(error.code,'qoder_daily_limit_exceeded')
 }
 assert.equal(upstreamError('id 403, elapsed 1429').code,'qoder_unavailable')
 assert.equal(upstreamError('HTTP 403').code,'qoder_auth_failed')
 assert.equal(upstreamError({status:429}).code,'qoder_rate_limit')
 assert.equal(upstreamError('',118).code,'qoder_credits_depleted')
 assert.equal(upstreamError('',105).code,'qoder_auth_failed')
 assert.equal(upstreamError('429').status,429)
 assert.equal(upstreamError('',10605).code,'qoder_queue_timeout')
})

const update={type:'message',role:'user',content:[{type:'input_text',text:'保留草稿，只补交接步骤。'}]}
const more={type:'agent_message',content:[{type:'input_text',text:'工具逐个调用。'}]}
const history=[
  {type:'function_call',call_id:'call_qd_old',name:'old',arguments:'{}'},
  {type:'function_call_output',call_id:'call_qd_old',output:'历史结果'}
]

// Use the real MCP rendezvous. The fake SDK starts its writer immediately
// but lets the test decide when it pulls each message from the generator.
function waiting(t:TestContext,bridge=new Bridge('dfmodel')){
  const session=new Session(bridge,'owner')
  bridge.sessions.add(session)
  t.after(()=>bridge.close())
  let writer:AsyncIterator<SDKUserMessage>|undefined
  session.query={
    async streamInput(input:AsyncIterable<SDKUserMessage>){writer=input[Symbol.asyncIterator]()},
    async close(){}
  } as Query
  const res=Object.assign(new EventEmitter(),{writeHead(){return this},write(){},end(){}})
  const stream=()=>new Stream(res as unknown as ServerResponse)
  session.attach(stream())
  const result=session.invoke('read_file',{})
  const p=bridge.pending.get(session.waiting!.id)!
  const {call,reply}=p
  const replies:unknown[]=[]
  p.reply=text=>{replies.push(text);reply(text)}
  const output={type:'function_call_output',call_id:call.call_id,output:'草稿已存在'}
  const out=stream()
  const submit=(input:object[],owner='owner')=>bridge.submit(prepare({...basic,input}),owner,out)
  return {bridge,session,call,output,replies,out,result,submit,writer:()=>writer}
}

for(const tail of [[],[update],[update,more]])test('tool result with '+tail.length+' follow-ups',async t=>{
  const f=waiting(t)
  const input=[...history,f.call,f.output,...tail]
  f.submit(input)
  assert.equal(f.session.current,f.out)
  assert.equal(f.bridge.pending.size,0)
  assert.throws(()=>f.submit(input),{status:409,code:'tool_session_missing'})
  if(tail.length){
    const writer=f.writer()!
    for(const item of tail){
      const step=await writer.next()
      assert.deepEqual(step.value,{type:'user',parent_tool_use_id:null,client_composed:true,
        priority:'next',shouldQuery:false,message:{role:'user',content:item.content[0].text}})
      assert.deepEqual(f.replies,[])
    }
    assert.ok((await writer.next()).done)
  } else assert.equal(f.writer(),undefined)
  assert.deepEqual(await f.result,{content:[{type:'text',text:f.output.output}]})
  assert.deepEqual(f.replies,[f.output.output])
  assert.equal(f.session.waiting,undefined)
  f.session.stop()
  assert.equal(f.bridge.sessions.size,0)
})

const reminder={type:'message',role:'developer',content:[{type:'input_text',text:'<current_time_reminder>It is 2026-12-18 13:48:13 UTC.</current_time_reminder>'}]}
for(const status of [502,429,499,503,504])test('retry failed tool continuation before SSE '+status,async t=>{
  const f=waiting(t)
  const {dir,read}=logFixture(t)
  f.bridge.report=errorLog(dir)
  const input=[update,f.call,f.output]
  f.submit(input)
  await f.result
  const error=new Failure(status,'test_failure')
  t.mock.method(f.out,'fail',()=>{})
  f.session.stop(error)
  const run=t.mock.method(Session.prototype,'run',async(_prepared:ReturnType<typeof prepare>)=>{})
  assert.throws(()=>f.submit(input,'other'),{status:409})
  assert.throws(()=>f.submit([update,{...f.call,arguments:'{"changed":true}'},f.output]),{status:409})
  assert.throws(()=>f.submit([update,f.call,{...f.output,output:'changed'}]),{status:409})
  assert.throws(()=>f.submit([update,f.output]),{status:409})
  assert.throws(()=>f.submit([...input,f.output]),{status:409})
  assert.equal(run.mock.callCount(),0)
  f.submit([...input,reminder,more])
  assert.equal(run.mock.callCount(),1)
  const prompt=run.mock.calls[0].arguments[0]!.prompt
  assert.match(String(prompt),/草稿已存在.*current_time_reminder.*工具逐个调用/s)
  assert.deepEqual(f.replies,[f.output.output])
  assert.throws(()=>f.submit(input),{status:409})
  f.bridge.sessions.values().next().value!.stop(error)
  assert.throws(()=>f.submit(input),{status,code:'test_failure'})
  assert.deepEqual(read().map(r=>[r.phase,r.status]),[['tool_result',status],['recovery',status]])
  assert.doesNotMatch(JSON.stringify(read()),/草稿|owner|call_qd/)
  assert.equal(run.mock.callCount(),1)
})

test('new Codex turn after a failed tool and restart treats the old result as history',async t=>{
  const f=waiting(t)
  const input=[update,f.call,f.output,reminder]
  f.submit(input)
  const writer=f.writer()!
  await writer.next()
  await writer.next()
  await f.result
  t.mock.method(f.out,'fail',()=>{})
  f.session.stop(new Failure(429,'qoder_rate_limit'))
  const fresh=new Bridge('dfmodel')
  t.after(()=>fresh.close())
  const run=t.mock.method(Session.prototype,'run',async(_prepared:ReturnType<typeof prepare>)=>{})
  const submit=(items:object[])=>fresh.submit(prepare({...basic,input:items}),'owner',f.out)
  for(const invalid of [input,[...input,reminder],[update,f.output,more],[...input,f.output,more],
    [...input,{role:'user',content:'  '}]]){
    assert.throws(()=>submit(invalid),{status:409})
  }
  submit([...input,more,reminder])
  assert.equal(run.mock.callCount(),1)
  const prepared=run.mock.calls[0].arguments[0]!
  assert.match(String(prepared.prompt),/草稿已存在.*工具逐个调用.*current_time_reminder/s)
  assert.deepEqual(f.replies,[f.output.output])
  assert.equal(fresh.sessions.values().next().value!.phase,'query')
})

test('failed continuation expires without retaining history',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const f=waiting(t)
  const input=[update,f.call,f.output]
  f.submit(input)
  await f.result
  t.mock.method(f.out,'fail',()=>{})
  f.session.stop(new Failure(502,'synthetic_failure'))
  assert.equal(f.bridge.failed.size,1)
  assert.doesNotMatch(JSON.stringify([...f.bridge.failed.values()]),/草稿已存在/)
  t.mock.timers.tick(600000)
  assert.equal(f.bridge.failed.size,0)
  assert.throws(()=>f.submit(input),{status:409})
})

test('partial SSE cannot be retried as a fresh tool continuation',async t=>{
  const f=waiting(t)
  f.submit([f.call,f.output])
  await f.result
  f.out.delta('partial')
  f.session.stop(new Failure(502,'test_failure'))
  assert.throws(()=>f.submit([f.call,f.output]),{status:409})
})
for(const retry of [false,true])test('Codex reminder after tool result, retry='+retry,async t=>{
  const f=waiting(t)
  f.result.catch(()=>{})
  f.submit([f.call,f.output,reminder,...retry?[update,reminder]:[]])
  const writer=f.writer()!
  const encoded=JSON.stringify({role:'developer',text:reminder.content[0].text})
  for(const expected of retry?[encoded,update.content[0].text,encoded]:[encoded]){
    assert.equal((await writer.next()).value.message.content,expected)
    assert.deepEqual(f.replies,[])
  }
  assert.ok((await writer.next()).done)
  await f.result
  assert.deepEqual(f.replies,[f.output.output])
  assert.throws(()=>f.submit([f.call,f.output,reminder]),{status:409})
})

test('reject invalid batches atomically and accept corrected replies once',async t=>{
  const f=waiting(t), g=waiting(t,f.bridge)
  const {call,output,submit}=f
  assert.throws(()=>submit([call,output,update],'other'),{status:409})
  assert.throws(()=>submit([...history,update]),{status:409})
  assert.throws(()=>submit([{...call,name:'write_file'},output,update]),{code:'tool_mismatch'})
  assert.throws(()=>submit([call,{...output,name:'write_file'}]),{code:'tool_mismatch'})
  assert.throws(()=>submit([call,output,output]),{code:'expected_single_tool_result'})
  assert.throws(()=>submit([call,output,g.call,g.output]),{code:'expected_single_tool_result'})
  assert.throws(()=>submit([call,output,update,{role:'assistant',content:'answer'}]),{code:'unsupported_tool_followup'})
  assert.equal(f.bridge.pending.size,2)
  for(const pending of [f,g]){
    assert.equal(pending.session.current,undefined)
    assert.equal(pending.writer(),undefined)
    assert.deepEqual(pending.replies,[])
    pending.submit([pending.call,pending.output,update])
    const writer=pending.writer()!
    assert.equal((await writer.next()).value.message.content,update.content[0].text)
    assert.ok((await writer.next()).done)
    await pending.result
    assert.deepEqual(pending.replies,[pending.output.output])
    pending.session.stop()
  }
  assert.equal(f.bridge.pending.size,0)
  assert.equal(f.bridge.sessions.size,0)
})

test('SDK input failure releases the waiting handler and rejects replay',async t=>{
  const f=waiting(t)
  f.session.query!.streamInput=async()=>{throw Error('writer closed')}
  const input=[f.call,f.output,update]
  f.submit(input)
  await assert.rejects(f.result,/session closed/)
  assert.deepEqual(f.replies,[])
  assert.equal(f.bridge.pending.size,0)
  assert.equal(f.bridge.sessions.size,0)
  assert.throws(()=>f.submit(input),{status:409})
})

test('disconnect during follow-up delivery cannot release a late tool result',async t=>{
  const f=waiting(t)
  f.submit([f.call,f.output,update])
  const writer=f.writer()!
  await writer.next()
  await assert.rejects(f.session.invoke('read_file',{}),/overlapping/)
  f.out.res.emit('close')
  await assert.rejects(f.result,/session closed/)
  assert.ok((await writer.next()).done)
  assert.deepEqual(f.replies,[])
  assert.equal(f.bridge.pending.size,0)
  assert.equal(f.bridge.sessions.size,0)
})


import sharp from 'sharp'
import {validateImages} from '../src/content.ts'
const pixel=sharp({create:{width:8,height:4,channels:3,background:'red'}})
const image=(data:Buffer,mime='png')=>({type:'input_image',image_url:'data:image/'+mime+';base64,'+data.toString('base64')})
const text=(text:string)=>({type:'input_text',text})
test('native ordered images in history and prompt, no base64 text',async()=>{
 const png=await pixel.clone().png().toBuffer()
 const jpeg=await pixel.clone().jpeg().toBuffer()
 const {prompt}=prepare({...basic,input:[{...history[0],name:'read_file'},{...history[1],output:[text('before'),image(png),text('after')]},
   {role:'assistant',content:'seen'},{role:'user',content:[image(jpeg,'jpeg'),text('compare'),image(png)]}]})
 assert.ok(Array.isArray(prompt))
 await validateImages(prompt)
 const records=prompt.filter(x=>x.type==='text').map(x=>x.text).join('')
 assert.match(records,/read_file.*call_qd_old.*before.*image.*after.*assistant.*compare/s)
 assert.ok(!records.includes(png.toString('base64')))
 assert.deepEqual(prompt.filter(x=>x.type==='image').map(x=>x.source.media_type),['image/png','image/jpeg','image/png'])
})
test('tool image and queued image remain distinct with repeated tool names',async t=>{
 const f=waiting(t)
 const png=await pixel.clone().png().toBuffer()
 const webp=await pixel.clone().webp().toBuffer()
 f.submit([{...history[0],name:f.call.name},history[1],f.call,{...f.output,output:[image(png),text('result')]},{...update,content:[image(webp,'webp')]}])
 const writer=f.writer()!
 const msg=(await writer.next()).value
 assert.deepEqual(msg.message.content,[{type:'image',source:{type:'base64',media_type:'image/webp',data:webp.toString('base64')}}])
 await writer.next()
 assert.deepEqual(await f.result,{content:[{type:'image',mimeType:'image/png',data:png.toString('base64')},{type:'text',text:'result'}]})
})
test('oversized screenshot history returns a Codex context error and waits for a smaller client retry',async t=>{
 const f=waiting(t)
 const server=makeServer('test',f.bridge)
 server.listen(0,'127.0.0.1')
 await once(server,'listening')
 t.after(()=>server.close())
 const addr=server.address()
 assert.ok(addr&&typeof addr==='object')
 const png=await pixel.clone().png().toBuffer()
 const screenshot=image(await sharp({create:{width:1200,height:800,channels:3,background:'black',
   noise:{type:'gaussian',mean:128,sigma:60}}}).png().toBuffer())
 const prior=Array.from({length:19},(_,i)=>({...history[1],call_id:'old_'+i,output:[screenshot]}))
 const body=JSON.stringify({...basic,input:[...prior,f.call,{...f.output,output:[text('result'),image(png)]}]})
 assert.ok(body.length>64*1024*1024)
 const post=(body:string)=>fetch('http://127.0.0.1:'+addr.port+'/v1/responses',{
   method:'POST',headers:{authorization:'Bearer test','thread-id':'owner'},body,signal:AbortSignal.timeout(15000)})
 const rejected=await post(body)
 assert.equal(rejected.status,400)
 assert.equal((await rejected.json()).error.code,'context_length_exceeded')
 assert.equal(f.bridge.pending.size,1)
 assert.equal(f.replies.length,0)
 const response=post(JSON.stringify({...basic,input:[f.call,{...f.output,output:[text('result'),image(png)]}]}))
 const result=await Promise.race([f.result,response.then(res=>assert.fail('early response '+res.status))])
 assert.deepEqual(result,{content:[{type:'text',text:'result'},{type:'image',mimeType:'image/png',data:png.toString('base64')}]})
 assert.equal(f.replies.length,1)
 f.session.current!.finish()
 assert.match(await (await response).text(),/response.completed/)
})

test('bad image requests fail locally without consuming pending call',async t=>{
 const f=waiting(t)
 const server=makeServer('test',f.bridge)
 server.listen(0,'127.0.0.1')
 await once(server,'listening')
 t.after(()=>server.close())
 const addr=server.address()
 assert.ok(addr&&typeof addr==='object')
 const png=await pixel.clone().png().toBuffer()
 for(const [part,code] of [
  [{type:'input_image',file_id:'file'},'inline_image_required'],
  [{type:'input_image',image_url:'https://example.org/image'},'inline_image_required'],
  [{type:'input_image',image_url:'data:image/png;base64,!!'},'invalid_image_base64'],
  [image(png,'jpeg'),'image_mime_mismatch'],[image(png,'gif'),'unsupported_image_format'],
  [image(png.subarray(0,20)),'invalid_image'],[image(Buffer.alloc(1)),'invalid_image'],
  [image(Buffer.alloc(8*1024*1024+1)),'image_too_large']
 ]){
   const res:Response=await fetch('http://127.0.0.1:'+addr.port+'/v1/responses',{method:'POST',headers:{authorization:'Bearer test','thread-id':'owner'},
     body:JSON.stringify({...basic,input:[f.call,{...f.output,output:[part]}]})})
   assert.equal(res.status,400)
   assert.equal((await res.json()).error.code,code)
   assert.equal(f.bridge.pending.size,1)
 }
 f.submit([f.call,f.output])
 await f.result
})

test('prepared tools preserve descriptions and parameter validation',()=>{
 const [tool]=prepare({...basic,tools:[{type:'function',name:'read',description:'Read file',
   parameters:{type:'object',properties:{path:{type:'string'}},required:['path']}}]}).tools
 assert.equal(tool.description,'Read file')
 const schema=z.object(tool.shape)
 assert.equal(schema.safeParse({path:'a.txt'}).success,true)
 assert.equal(schema.safeParse({path:42}).success,false)
 assert.equal(schema.safeParse({}).success,false)
})

test('optional Codex hosted search does not hide client tools',()=>{
 const fn={type:'function',name:'view_image'} as const
 assert.deepEqual(prepare({...basic,tools:[fn,{type:'web_search'}]}).tools.map(t=>t.name),[fn.name])
})


test('Desktop mixed tool list exposes only representable client functions',()=>{
 const fn={type:'function',name:'view_image'} as const
 const invalid={type:'function',name:'incompatible',parameters:{type:'array'}} as const
 const p=prepare({...basic,tools:[{type:'namespace'},fn,invalid,{type:'tool_search'}]})
 assert.deepEqual(p.tools,[{name:fn.name,description:fn.name,shape:{}}])
 assert.match(p.system,/unavailable/)
 assert.throws(()=>prepare({...basic,tools:[invalid]}),{code:'unsupported_tools'})
 assert.throws(()=>prepare({...basic,tools:[fn,fn]}),{code:'duplicate_tool_name'})
})

test('Responses effort is validated without coercion',()=>{
  for(const effort of ['low','high','max'])
    assert.equal(prepare({...basic,reasoning:{effort}}).effort,effort)
  for(const effort of ['medium','xhigh','',42,['max']])
    assert.throws(()=>prepare({...basic,reasoning:{effort:effort as string}}),/unsupported_reasoning_effort/)
  assert.equal(prepare(basic).effort,undefined)
})
test('tool replies inherit effort and can change it for the next model call',t=>{
  for(const effort of [undefined,'max']){
    const f=waiting(t)
    f.session.effort='low'
    f.bridge.submit(prepare({...basic,input:[f.call,f.output],reasoning:{effort}}),'owner',f.out)
    assert.equal(f.session.effort,effort??'low')
  }
})
test('live catalog restriction does not consume tool result',async t=>{
  const f=waiting(t,new Bridge('dfmodel',['high']))
  assert.throws(()=>f.bridge.submit(prepare({...basic,input:[f.call,f.output],reasoning:{effort:'max'}}),'owner',f.out),/unsupported_reasoning_effort/)
  assert.equal(f.bridge.pending.size,1)
  f.session.stop()
  await assert.rejects(f.result,/session closed/)
})
test('messages on both sides of a result survive, control items are not prompts',async t=>{
  const f=waiting(t)
  const img=image(await pixel.clone().png().toBuffer())
  const control={type:'configuration_update',reasoning:{effort:'low'}}
  f.submit([f.call,more,control,f.output,{type:'reasoning',encrypted_content:'secret'},
    {role:'developer',content:[text('context'),img]},reminder,{role:'system',content:'policy'}])
  assert.equal(f.session.effort,'low')
  const writer=f.writer()!
  assert.equal((await writer.next()).value.message.content,more.content[0].text)
  const parts=(await writer.next()).value.message.content
  assert.equal(JSON.parse(parts[0].text).role,'developer')
  assert.equal(parts[1].text,'context')
  assert.equal(parts[2].type,'image')
  assert.equal(JSON.parse((await writer.next()).value.message.content).text,reminder.content[0].text)
  assert.deepEqual(JSON.parse((await writer.next()).value.message.content),{role:'system',text:'policy'})
  assert.ok((await writer.next()).done)
  await f.result
  assert.deepEqual(f.replies,[f.output.output])
})

test('unknown, opaque and out-of-order items never consume a pending call',async t=>{
  const f=waiting(t)
  for(const type of ['compaction','context_compaction','compaction_trigger','image_generation_call','future_item'])
    assert.throws(()=>f.submit([f.call,f.output,{type,role:'user',content:'hidden'}]),{code:'unsupported_input'})
  for(const type of ['input_audio','encrypted_content'])
    assert.throws(()=>f.submit([f.call,f.output,{role:'user',content:[{type}]}]),{code:'unsupported_content'})
  assert.throws(()=>f.submit([f.output,f.call]),{code:'tool_mismatch'})
  assert.throws(()=>f.submit([f.call,f.output,{type:'message',role:'user',encrypted_content:'x',content:[]}]),{code:'encrypted_input'})
  assert.equal(f.bridge.pending.size,1)
  f.submit([f.call,f.output,{type:'reasoning'}])
  await f.result
  assert.deepEqual(f.replies,[f.output.output])
})
