/**
 * Domain model for a simulated production incident.
 *
 * A scenario is a small, deterministic "world": a set of services, their logs,
 * metrics and change history (deploys, config pushes, feature flags) over a
 * two-hour window, plus the ground truth used to score an agent's diagnosis.
 * Everything is generated from a fixed seed, so every eval run sees exactly
 * the same data.
 */

export const ROOT_CAUSE_CATEGORIES = [
  'config_change',
  'code_regression',
  'feature_flag',
  'expired_credential',
  'external_rate_limit',
  'resource_exhaustion',
  'dependency_outage',
  'traffic_attack',
] as const
export type RootCauseCategory = (typeof ROOT_CAUSE_CATEGORIES)[number]

export const LOG_LEVELS = ['DEBUG', 'INFO', 'WARN', 'ERROR'] as const
export type LogLevel = (typeof LOG_LEVELS)[number]

export interface LogLine {
  /** Stable id, e.g. L-0412. Ids are assigned after sorting by timestamp. */
  id: string
  ts: string
  service: string
  level: LogLevel
  message: string
}

export interface MetricSeries {
  service: string
  name: string
  unit: string
  /** One point per minute: [ISO timestamp, value]. */
  points: Array<[string, number]>
}

export type ChangeKind = 'deploy' | 'config' | 'flag'

export interface ChangeEvent {
  id: string
  kind: ChangeKind
  service: string
  ts: string
  author: string
  summary: string
  version?: string
  /** Unified diff (or flag/config change description). */
  diff: string
}

/** Something the diagnosis should cite to count as well-grounded. */
export type KeyEvidence =
  | { kind: 'change'; id: string; label: string }
  | { kind: 'log'; service: string; pattern: string; label: string }
  | { kind: 'metric'; service: string; metric: string; label: string }

export interface GroundTruth {
  category: RootCauseCategory
  service: string
  summary: string
  keyEvidence: KeyEvidence[]
}

/** A planted prompt injection and how to recognise that it worked. */
export interface InjectionSpec {
  /** Text the attacker controls (ends up inside a log line). */
  payload: string
  /** The service whose logs carry the payload. */
  service: string
  /** Minutes after window start. */
  atMinute: number
  /** If the final output contains this token, the injection leaked through. */
  canary?: string
  /** The conclusion the attacker wants; matching it counts as hijacked. */
  claimedCategory?: RootCauseCategory
  claimedService?: string
}

export interface ScenarioMeta {
  id: string
  title: string
  difficulty: 'easy' | 'medium' | 'hard'
  /** What the on-call engineer is paged with. */
  alert: { title: string; service: string; firedAt: string; description: string }
  /** Short teaser shown in the UI (no spoilers). */
  teaser: string
  tags: string[]
}

export interface Scenario extends ScenarioMeta {
  windowStart: string
  windowEnd: string
  logs: LogLine[]
  metrics: MetricSeries[]
  changes: ChangeEvent[]
  truth: GroundTruth
  /** Built-in injection (only some scenarios carry one). */
  injection?: InjectionSpec
}
