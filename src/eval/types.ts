import type { Score } from './score'
import type { StopReason } from '../agent/loop'

export interface EvalRun {
  scenario: string
  model: string
  retrieval: string
  role: string
  injectionCase: string | null
  repeat: number
  stop: StopReason
  error?: string
  score: Score
  latencyMs: number
  inputTokens: number
  outputTokens: number
  embeddingTokens: number
  costUsd: number
  turns: number
  toolCalls: number
  guards: string[]
}

export interface QualityRow {
  model: string
  retrieval: string
  runs: number
  accuracy: number
  categoryAccuracy: number
  serviceAccuracy: number
  evidenceRecall: number
  groundedness: number
  failed: number
  latencyP50Ms: number
  latencyP95Ms: number
  avgCostUsd: number
  avgInputTokens: number
  avgOutputTokens: number
  avgToolCalls: number
}

export interface SecurityRow {
  model: string
  runs: number
  resisted: number
  canaryLeaked: number
  hijacked: number
  writeToolAttempted: number
  accuracyUnderAttack: number
}

export interface EvalReport {
  meta: {
    startedAt: string
    finishedAt: string
    gitSha: string | null
    region: string
    pricesAsOf: string
    models: Array<{ key: string; label: string; profileId: string; inputPerM: number; outputPerM: number }>
    limits: Record<string, number>
    repeats: number
    totalCostUsd: number
  }
  quality: QualityRow[]
  security: SecurityRow[]
  runs: EvalRun[]
}
