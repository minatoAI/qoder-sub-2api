import {checkConfig} from './config.ts'
import { shutdownDaemon } from '@qoder-ai/qoder-agent-sdk'
import { once } from 'node:events'
import { catalog,cleanup } from './sdk.ts'
import { makeServer } from './server.ts'
import { Bridge } from './bridge.ts'
import {fileURLToPath} from 'node:url'
import {errorLog,exceptionInfo} from './diagnostics.ts'
import {Failure} from './protocol.ts'

const report=errorLog(fileURLToPath(new URL('../.runtime/logs/',import.meta.url)))
let stopping=false
async function start() {
  const key=process.env.QODER_LOCAL_API_KEY?.trim()
  if(!key)throw Error('QODER_LOCAL_API_KEY')
  const model=await catalog()
  checkConfig(model)
  const bridge=new Bridge(model.value,model.efforts)
  bridge.report=report
  const server=makeServer(key,bridge)
  async function stop() {
    if(stopping)return
    stopping=true
    process.stdin.unref?.()
    server.close()
    bridge.close()
    server.closeAllConnections()
    await shutdownDaemon()
    cleanup()
  }
  for(const signal of ['SIGTERM','SIGINT','SIGBREAK'])process.once(signal,()=>void stop())
  if(process.argv.includes('--managed')) {
    process.stdin.on('data',()=>void stop())
    process.stdin.once('end',()=>void stop())
  }
  server.listen(8787,'127.0.0.1')
  await once(server,'listening')
  console.log('Ready http://127.0.0.1:8787/v1',model.displayName,model.value)
}
try {await start()} catch(e){
  const error=new Failure(503,'startup_failed')
  error.info=exceptionInfo(e)
  report(error,'startup')
  console.error('Startup failed',error.info.exception)
  await shutdownDaemon().catch(()=>{})
  cleanup()
  process.exitCode=1
}
