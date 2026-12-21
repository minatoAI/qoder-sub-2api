import { WorkerTransport, accessTokenFromEnv, query, type ModelInfo, type Options, type SDKUserMessage } from '@qoder-ai/qoder-agent-sdk'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { tmpdir } from 'node:os'

let dir: string | undefined
export function cleanup() {
  if (dir) rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:200})
  dir=undefined
}

export const alias = 'deepseek-flash'
export function options(): Options {
  if (!process.env.QODER_ACCESS_TOKEN?.trim()) throw Error('missing PAT')
  if (!dir) {
    const root=process.env.QODER_BRIDGE_TEMP || tmpdir()
    mkdirSync(root,{recursive:true})
    dir=mkdtempSync(resolve(root,'qoder-flash-'))
    // This CLI version otherwise creates prompt-bearing diagnostics even
    // with persistSession:false. Reserve the log path in our disposable profile.
    const profile=resolve(dir,'qoder')
    mkdirSync(profile)
    writeFileSync(resolve(profile,'logs'),'private profile',{flag:'wx'})
    process.env.QODER_CONFIG_DIR=profile
  }
  const cwd = resolve(dir,'empty')
  mkdirSync(cwd, { recursive: true })
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    /^(path|pathext|windir|systemroot|temp|tmp|comspec|userprofile|appdata|localappdata|systemdrive|programfiles|home|username)$/i.test(k)))
  env.QODER_CONFIG_DIR = resolve(dir,'qoder')
  env.MCP_TOOL_TIMEOUT = '620000'
  return {
    auth: accessTokenFromEnv('QODER_ACCESS_TOKEN'), cwd, env,
    transport: WorkerTransport.default,
    settings:{general:{maxAttempts:1,retryFetchErrors:false}},
    disallowedTools:['ImageUnderstand','mcp_call','mcp_get','mcp_list'],
    tools: [], skills: [], settingSources: [], plugins: [], strictMcpConfig: true,
    allowedMcpServerNames: [], asyncUserInteraction: false, persistSession: false,
    memory: {}, enableFileCheckpointing:false, includePartialMessages: true,
    canUseTool: async () => ({behavior:'deny',message:'Local tools disabled'}),
    stderr: () => {}
  }
}

export function selectModel(models: ModelInfo[]) {
  const match = models.filter(m => m.displayName.toLowerCase() === alias && m.isEnabled === true && m.value === 'dfmodel' &&
    m.source === 'system' && m.serverScene === 'assistant')
  if (match.length !== 1) throw Error('model unavailable')
  return match[0]
}

async function inspectAccount<T>(read:(q:ReturnType<typeof query>)=>Promise<T>) {
  const stop = Promise.withResolvers<void>()
  async function* empty(): AsyncGenerator<SDKUserMessage> { await stop.promise }
  const q = query({prompt:empty(),options:options()})
  try {
    await q.initializationResult()
    return await read(q)
  } finally {
    stop.resolve()
    await q.close()
  }
}

export const catalog=()=>inspectAccount(async q=>
  selectModel(await q.getAvailableModels({scene:'assistant',fetchStrategy:'live'})))
export const usage=()=>inspectAccount(q=>q.getUsageInfo())
