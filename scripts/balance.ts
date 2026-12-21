import {shutdownDaemon,type UsageQuotaBucket} from '@qoder-ai/qoder-agent-sdk'
import {usage,cleanup} from '../src/sdk.ts'

function quota(q?:UsageQuotaBucket) {
  if(!q)return undefined
  const {total,used,remaining,percentage,unit}=q
  return {total,used,remaining,percentage,unit}
}
try {
  const info=await usage()
  if(!info?.userQuota&&!info?.addOnQuota)throw Error('quota unavailable')
  const expiry=info.expiresAt
  console.log(JSON.stringify({
    subscription:quota(info.userQuota),addOn:quota(info.addOnQuota),
    expiresAt:expiry?new Date(expiry<1e12?expiry*1000:expiry).toISOString().replace(/^9999-.+$/,'unknown'):'unknown'
  },null,2))
} catch(e) {
  console.error('Balance unavailable',e instanceof Error?e.name:'error')
  process.exitCode=1
} finally {await shutdownDaemon();cleanup()}
