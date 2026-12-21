import { shutdownDaemon } from '@qoder-ai/qoder-agent-sdk'
import { catalog, cleanup } from '../src/sdk.ts'
try {
  const m=await catalog()
  const {value,displayName,modelId,source,priceFactor,isFree,isReasoning,isVl,efforts,defaultEffort,availableContextWindows,defaultContextWindow,maxInputTokens,serverScene}=m
  console.log({value,displayName,modelId,source,priceFactor,isFree,isReasoning,isVl,efforts,defaultEffort,availableContextWindows,defaultContextWindow,maxInputTokens,serverScene})
} catch(e) {
  console.error('catalog failed', e instanceof Error ? e.name : 'error')
  process.exitCode=1
} finally { await shutdownDaemon(); cleanup() }
