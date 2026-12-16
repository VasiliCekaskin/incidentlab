/**
 * Verifies the model registry against the account: every configured
 * cross-region profile must exist in the region, and a one-token Converse call
 * must succeed (catches missing model access / Anthropic use-case form).
 *   AWS_REGION=eu-central-1 pnpm models:check [--no-invoke]
 */
import { BedrockClient, ListInferenceProfilesCommand } from '@aws-sdk/client-bedrock'
import { ConverseCommand } from '@aws-sdk/client-bedrock-runtime'
import { bedrockClient } from '../agent/bedrock'
import { MODELS } from '../config/models'
import { parseArgs } from './args'

const region = process.env.AWS_REGION ?? 'eu-central-1'
const bedrock = new BedrockClient({ region })
const ids = new Set<string>()
let token: string | undefined
do {
  const res = await bedrock.send(new ListInferenceProfilesCommand({ nextToken: token, typeEquals: 'SYSTEM_DEFINED' }))
  res.inferenceProfileSummaries?.forEach((p) => p.inferenceProfileId && ids.add(p.inferenceProfileId))
  token = res.nextToken
} while (token)

let failed = 0
for (const m of MODELS) {
  if (!ids.has(m.profileId)) {
    failed++
    const near = [...ids].filter((id) => (id.startsWith('eu.') || id.startsWith('global.')) && id.includes(m.profileId.split('.')[1]!)).slice(0, 6)
    console.log(`✗ ${m.key}: profile ${m.profileId} not found in ${region}. Similar: ${near.join(', ') || '-'}`)
    continue
  }
  if (parseArgs()['no-invoke']) {
    console.log(`✓ ${m.key}: profile exists`)
    continue
  }
  try {
    await bedrockClient().send(new ConverseCommand({ modelId: m.profileId, messages: [{ role: 'user', content: [{ text: 'ok' }] }], inferenceConfig: { maxTokens: 5 } }))
    console.log(`✓ ${m.key}: profile exists and answers`)
  } catch (e) {
    failed++
    console.log(`✗ ${m.key}: ${(e as Error).name}: ${(e as Error).message}`)
  }
}
console.log(`\nAll EU and global profiles in ${region}:\n${[...ids].filter((i) => i.startsWith('eu.') || i.startsWith('global.')).sort().join('\n')}`)
process.exit(failed ? 1 : 0)
