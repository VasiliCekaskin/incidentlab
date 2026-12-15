import { getModel, type ModelDef } from '../config/models'
import { BedrockChatModel } from './bedrock'

/**
 * Optional mapping model key -> application inference profile ARN (created by
 * the CDK stack and tagged project=incidentlab, so spend shows up per project
 * in Cost Explorer / AWS Budgets). Without it, the system profile id is used.
 */
export function modelArnMap(): Record<string, string> {
  try {
    return JSON.parse(process.env.INCIDENTLAB_MODEL_ARNS ?? '{}') as Record<string, string>
  } catch {
    return {}
  }
}

export function chatModelFor(key: string): { def: ModelDef; model: BedrockChatModel } {
  const def = getModel(key)
  return { def, model: new BedrockChatModel(def.profileId, modelArnMap()[key] ?? def.profileId) }
}
