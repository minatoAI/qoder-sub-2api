import {readFileSync} from 'node:fs'
import {z} from 'zod'
import type {ModelInfo} from '@qoder-ai/qoder-agent-sdk'

export const effortLevel=z.enum(['low','high','max'])
export const config=z.strictObject({
  defaultEffort:effortLevel,
  contextWindow:z.int().positive(),
  maxConcurrent:z.int().positive()
}).parse(JSON.parse(readFileSync(new URL('../config.json',import.meta.url),'utf8')))

export function checkConfig(model:ModelInfo) {
  if(!model.efforts?.includes(config.defaultEffort))throw Error('unsupported defaultEffort')
  if(!model.availableContextWindows?.includes(config.contextWindow))throw Error('unsupported contextWindow')
}
