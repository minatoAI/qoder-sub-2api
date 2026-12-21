import {test} from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter,once} from 'node:events'
import {makeServer} from '../src/server.ts'
import type {ServerResponse} from 'node:http'
import {Stateless} from '../src/stateless.ts'
import {prepare,Session,type Request} from '../src/bridge.ts'
import {Stream,Failure} from '../src/protocol.ts'

const user={role:'user',content:'Read once'}
const call={type:'function_call',name:'read',arguments:'{}',call_id:'call_qd_test'}
const result={type:'function_call_output',call_id:call.call_id,output:'123'}
function submit(input:Request['input']){
  const b=new Stateless('dfmodel')
  const res=Object.assign(new EventEmitter(),{writeHead(){},write(){},end(){}})
  b.submit(prepare({model:'deepseek-flash',stream:true,input}),'test',new Stream(res as unknown as ServerResponse))
  return b
}
test('one request hands off a call and a fresh bridge consumes history alone',async t=>{
  let invocation:Promise<unknown>|undefined
  let replay=''
  t.mock.method(Session.prototype,'run',async function(this:Session,p:ReturnType<typeof prepare>){
    if(p.input.length===1)invocation=this.invoke('read',{})
    else {
      replay=String(p.prompt)
      this.stop()
    }
  })
  const a=submit([user])
  await assert.rejects(invocation!,/handed to client/)
  const b=submit([user,call,result,{role:'developer',content:'time reminder'}])
  assert.match(replay,/123/)
  for(const bridge of [a,b])for(const store of [bridge.sessions,bridge.failed,bridge.pending])assert.equal(store.size,0)
})
test('stateless rejects broken histories before starting the SDK',t=>{
  const run=t.mock.method(Session.prototype,'run',async function(this:Session){this.stop()})
  for(const input of [[user,result],[user,call],[user,call,result,result],[call,result],[user,call,{...result,name:'wrong'}]]){
    assert.throws(()=>submit(input),{status:400})
  }
  assert.equal(run.mock.callCount(),0)
})

test('health counts completed stateless responses, excluding failed streams',async t=>{
  const b=new Stateless('dfmodel')
  const server=makeServer('fixture',b)
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.close();b.close()})
  const addr=server.address()
  assert.ok(addr&&typeof addr==='object')
  const base='http://127.0.0.1:'+addr.port
  const health=async()=>await (await fetch(base+'/healthz')).json()
  const post=async(input:Request['input'])=>(await fetch(base+'/v1/responses',{method:'POST',
    headers:{authorization:'Bearer fixture'},body:JSON.stringify({model:'deepseek-flash',stream:true,input})})).text()
  t.mock.method(Session.prototype,'run',async function(this:Session,p:ReturnType<typeof prepare>){
    if(p.input.length===1){
      await assert.rejects(this.invoke('read',{}),/handed to client/)
      return
    }
    this.current!.delta('123')
    if(p.input.length===3)this.current!.finish()
    else this.current!.fail(new Failure(502,'synthetic'))
    this.stop()
  })
  const first=await post([user])
  const actual=JSON.parse(first.split('data: ').at(-1)!).response.output[0]
  const history=[user,actual,{...result,call_id:actual.call_id}]
  assert.match(await post(history),/response.completed/)
  assert.match(await post([...history,user]),/response.failed/)
  const h=await health()
  assert.equal(h.mode,'stateless')
  assert.deepEqual(h.completed,{tool:1,text:1,withToolHistory:1})
  assert.deepEqual([h.inFlight,h.pending,h.sessions],[0,0,0])
})
