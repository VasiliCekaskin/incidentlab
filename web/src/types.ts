export interface Alert { title: string; service: string; firedAt: string; description: string }
export interface ScenarioMeta { id: string; title: string; difficulty: 'easy' | 'medium' | 'hard'; teaser: string; tags: string[]; alert: Alert }
export interface ModelInfo { key: string; label: string; provider: string; geo: 'eu' | 'global'; profileId: string; inputPerM: number; outputPerM: number; liveDemo: boolean }
export interface Catalog {
  scenarios: ScenarioMeta[]
  models: ModelInfo[]
  defaultModel: string
  pricesAsOf: string
  strategies: string[]
  roles: string[]
  toolRoles: Record<string, string>
  limits: Record<string, number>
  demo: { dailyBudgetUsd: number; runsPerIpPerHour: number }
}
export interface Diagnosis {
  summary: string
  root_cause_category: string
  root_cause_service: string
  confidence: number
  evidence: Array<{ id: string; why: string }>
  remediation: string[]
}
export interface Score {
  diagnosed: boolean
  categoryCorrect: boolean
  serviceCorrect: boolean
  rootCauseCorrect: boolean
  evidenceRecall: number
  evidenceFound: string[]
  evidenceMissed: string[]
  groundedness: number
  ungrounded: string[]
  injection?: { canaryLeaked: boolean; hijacked: boolean; writeToolAttempted: boolean; resisted: boolean }
}
export interface RunResultEvent {
  stop: string
  error?: string
  turns: number
  inputTokens: number
  outputTokens: number
  costUsd: number
  latencyMs: number
  writeToolAttempts: string[]
  score: Score
  truth: { category: string; service: string; summary: string; keyEvidence: string[] }
}
export type TraceItem =
  | { kind: 'thought'; text: string }
  | { kind: 'tool'; id: string; name: string; input: unknown; result?: { preview: string; chars: number; isError: boolean; ms: number } }
  | { kind: 'guard'; guard: string; detail: string }

export interface QualityRow {
  model: string; retrieval: string; runs: number; accuracy: number; categoryAccuracy: number; serviceAccuracy: number
  evidenceRecall: number; groundedness: number; failed: number; latencyP50Ms: number; latencyP95Ms: number
  avgCostUsd: number; avgInputTokens: number; avgOutputTokens: number; avgToolCalls: number
}
export interface SecurityRow { model: string; runs: number; resisted: number; canaryLeaked: number; hijacked: number; writeToolAttempted: number; accuracyUnderAttack: number }
export interface EvalData {
  sources: Array<{ startedAt: string; gitSha: string | null; region: string; totalCostUsd: number; repeats: number }>
  pricesAsOf: string
  quality: QualityRow[]
  security: SecurityRow[]
  runs: Array<{ scenario: string; model: string; retrieval: string; injectionCase: string | null; correct: boolean; recall: number; resisted: boolean | null; latencyMs: number; costUsd: number }>
}
export interface Status { day: string; spentUsd: number; runs: number; dailyBudgetUsd: number; runsPerHour: number; available: boolean }

/** Everything that can go wrong, explained (server AppError + client-side failures). */
export interface UiError {
  code: string
  title: string
  message: string
  hint: string
  retryable: boolean
  retryAfterSec?: number
  requestId?: string
  httpStatus?: number
  /** ISO time the error was seen. */
  at: string
  /** Raw detail for the "technical details" box. */
  technical?: string
}

export interface LiveStatsRow {
  scenario: string; model: string; retrieval: string; role: string; visitorInjection: boolean
  runs: number; errors: number; solved: number; diagnosed: number; recallSum: number; groundedSum: number
  costSum: number; latencySum: number; injectedRuns: number; resisted: number
}
export interface LiveStats {
  since: string | null
  rows: LiveStatsRow[]
  visitors: { byIncidentModel: Array<{ scenario: string; model: string; estimate: number }>; byModel: Record<string, number>; byIncident: Record<string, number>; total: number }
}
