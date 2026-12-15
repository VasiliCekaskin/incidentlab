/**
 * Models under evaluation. One registry is shared by the agent, the eval
 * harness, the web UI and the CDK stack (which creates a tagged application
 * inference profile per model, so Bedrock spend is attributable to this
 * project in Cost Explorer and AWS Budgets).
 *
 * IDs are EU cross-region inference profiles: requests stay inside EU regions.
 * Run `pnpm models:check` with AWS credentials before deploying: it compares
 * these IDs against `ListInferenceProfiles` in the deploy region.
 *
 * PRICES: USD per 1M tokens, on-demand list prices as entered on PRICES_AS_OF.
 * They are only used to *estimate* cost per run (tokens x price) for the
 * comparison table and the budget guard. Verify them against
 * https://aws.amazon.com/bedrock/pricing/ (EU price can differ from us-east-1)
 * and update PRICES_AS_OF when you do.
 */
export const PRICES_AS_OF = 'unverified (entered 2026-12-15 from list prices, check before publishing numbers)'

export interface ModelDef {
  key: string
  label: string
  provider: 'Anthropic' | 'Amazon' | 'Mistral AI'
  /** System-defined cross-region inference profile id. */
  profileId: string
  /** Foundation model id behind the profile (needed for IAM resource ARNs). */
  foundationModelId: string
  inputPerM: number
  outputPerM: number
  /** Some models reject toolChoice "any"; we then fall back to "auto". */
  supportsToolChoiceAny: boolean
  /**
   * Visitors may run it in the live demo. Others show as "Waiting for
   * approval" and are refused by the API; the eval harness can still use them.
   */
  liveDemo: boolean
}

export const MODELS: ModelDef[] = [
  {
    key: 'claude-sonnet-4.5',
    label: 'Claude Sonnet 4.5',
    provider: 'Anthropic',
    profileId: 'eu.anthropic.claude-sonnet-4-5-20250929-v1:0',
    foundationModelId: 'anthropic.claude-sonnet-4-5-20250929-v1:0',
    inputPerM: 3.0,
    outputPerM: 15.0,
    supportsToolChoiceAny: true,
    liveDemo: false,
  },
  {
    key: 'claude-haiku-4.5',
    label: 'Claude Haiku 4.5',
    provider: 'Anthropic',
    profileId: 'eu.anthropic.claude-haiku-4-5-20251001-v1:0',
    foundationModelId: 'anthropic.claude-haiku-4-5-20251001-v1:0',
    inputPerM: 1.0,
    outputPerM: 5.0,
    supportsToolChoiceAny: true,
    liveDemo: false,
  },
  {
    key: 'nova-pro',
    label: 'Amazon Nova Pro',
    provider: 'Amazon',
    profileId: 'eu.amazon.nova-pro-v1:0',
    foundationModelId: 'amazon.nova-pro-v1:0',
    inputPerM: 0.8,
    outputPerM: 3.2,
    supportsToolChoiceAny: true,
    liveDemo: false,
  },
  {
    key: 'nova-lite',
    label: 'Amazon Nova Lite',
    provider: 'Amazon',
    profileId: 'eu.amazon.nova-lite-v1:0',
    foundationModelId: 'amazon.nova-lite-v1:0',
    inputPerM: 0.06,
    outputPerM: 0.24,
    supportsToolChoiceAny: true,
    liveDemo: true,
  },
  {
    key: 'nova-micro',
    label: 'Amazon Nova Micro',
    provider: 'Amazon',
    profileId: 'eu.amazon.nova-micro-v1:0',
    foundationModelId: 'amazon.nova-micro-v1:0',
    inputPerM: 0.035,
    outputPerM: 0.14,
    supportsToolChoiceAny: true,
    liveDemo: false,
  },
  {
    key: 'pixtral-large',
    label: 'Mistral Pixtral Large',
    provider: 'Mistral AI',
    profileId: 'eu.mistral.pixtral-large-2502-v1:0',
    foundationModelId: 'mistral.pixtral-large-2502-v1:0',
    inputPerM: 2.0,
    outputPerM: 6.0,
    supportsToolChoiceAny: true,
    liveDemo: false,
  },
]

export const EMBEDDING_MODEL = {
  id: 'amazon.titan-embed-text-v2:0',
  dimensions: 512,
  inputPerM: 0.02,
}

export const DEFAULT_MODEL_KEY = 'nova-lite'

export function isLiveDemoModel(key: string | undefined): boolean {
  return MODELS.some((m) => m.key === key && m.liveDemo)
}

export function getModel(key: string): ModelDef {
  const m = MODELS.find((x) => x.key === key)
  if (!m) throw new Error(`unknown model: ${key}`)
  return m
}

export function costUsd(model: ModelDef, inputTokens: number, outputTokens: number): number {
  return (inputTokens * model.inputPerM + outputTokens * model.outputPerM) / 1_000_000
}
