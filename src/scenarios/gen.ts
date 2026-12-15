/**
 * Deterministic generators for scenario worlds.
 *
 * Scenarios are described declaratively (signals, metric shapes, change events)
 * and expanded here into concrete logs and per-minute metric series. A seeded
 * PRNG makes the output byte-identical across runs, which is what makes the
 * evaluation reproducible.
 */
import type {
  ChangeEvent,
  GroundTruth,
  InjectionSpec,
  LogLevel,
  LogLine,
  MetricSeries,
  Scenario,
  ScenarioMeta,
} from './types'
import { SERVICES } from './services'

/** mulberry32: tiny, fast, good enough for test data. */
export function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

type Rand = () => number
type Msg = string | ((r: Rand, i: number) => string)

export interface SignalSpec {
  service: string
  level: LogLevel
  message: Msg
  /** Minute offset from window start (fractions allowed). */
  at: number
  /** Repeat every `every` minutes until `until` (exclusive), with jitter. */
  repeat?: { every: number; until: number }
}

export type MetricEvent =
  | { kind: 'step'; at: number; to: number }
  | { kind: 'ramp'; at: number; to: number; over: number }
  | { kind: 'spike'; at: number; to: number; over: number }

export interface MetricSpec {
  service: string
  name: string
  unit: string
  base: number
  /** Relative noise, e.g. 0.05 = ±5%. */
  noise: number
  events?: MetricEvent[]
  decimals?: number
  /** Clamp range. */
  min?: number
  max?: number
}

export interface ChangeSpec extends Omit<ChangeEvent, 'ts'> {
  /** Minute offset from window start; negative = before the window. */
  atMinute: number
}

export interface ScenarioSpec extends Omit<ScenarioMeta, 'alert'> {
  seed: number
  start: string
  minutes: number
  /** Services that emit background (healthy) traffic logs. */
  background: string[]
  /** Background traffic multiplier over time (default 1). */
  traffic?: (minute: number) => number
  alert: Omit<ScenarioMeta['alert'], 'firedAt'> & { atMinute: number }
  signals: SignalSpec[]
  metrics: MetricSpec[]
  changes: ChangeSpec[]
  truth: GroundTruth
  injection?: InjectionSpec
}

export function isoAt(start: string, minute: number): string {
  const ms = Date.parse(start) + Math.round(minute * 60_000)
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

const pick = <T>(r: Rand, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T

function backgroundLines(spec: ScenarioSpec, r: Rand): Omit<LogLine, 'id'>[] {
  const out: Omit<LogLine, 'id'>[] = []
  for (const svc of spec.background) {
    const def = SERVICES[svc]
    if (!def) throw new Error(`unknown service ${svc}`)
    let t = r() * 2
    while (t < spec.minutes) {
      const mult = spec.traffic ? spec.traffic(t) : 1
      const tmpl = pick(r, def.healthyLogs)
      out.push({
        ts: isoAt(spec.start, t),
        service: svc,
        level: tmpl.level,
        message: tmpl.render(r),
      })
      // ~1 line every 1.5-4.5 minutes per service, denser under load.
      t += (1.5 + r() * 3) / Math.max(0.5, mult)
    }
  }
  return out
}

function signalLines(spec: ScenarioSpec, r: Rand): Omit<LogLine, 'id'>[] {
  const out: Omit<LogLine, 'id'>[] = []
  for (const s of spec.signals) {
    const render = (i: number) => (typeof s.message === 'string' ? s.message : s.message(r, i))
    if (!s.repeat) {
      out.push({ ts: isoAt(spec.start, s.at), service: s.service, level: s.level, message: render(0) })
      continue
    }
    let i = 0
    for (let t = s.at; t < s.repeat.until; t += s.repeat.every) {
      const jitter = (r() - 0.5) * s.repeat.every * 0.6
      const at = Math.min(spec.minutes - 0.01, Math.max(0, t + jitter))
      out.push({ ts: isoAt(spec.start, at), service: s.service, level: s.level, message: render(i++) })
    }
  }
  return out
}

function series(spec: ScenarioSpec, m: MetricSpec, r: Rand): MetricSeries {
  const points: Array<[string, number]> = []
  const decimals = m.decimals ?? 1
  for (let minute = 0; minute < spec.minutes; minute++) {
    let v = m.base
    for (const e of m.events ?? []) {
      if (minute < e.at) continue
      if (e.kind === 'step') v = e.to
      else if (e.kind === 'ramp') v = v + (e.to - v) * Math.min(1, (minute - e.at) / e.over)
      else if (e.kind === 'spike' && minute < e.at + e.over) v = e.to
    }
    v = v * (1 + (r() - 0.5) * 2 * m.noise)
    if (m.min !== undefined) v = Math.max(m.min, v)
    if (m.max !== undefined) v = Math.min(m.max, v)
    const f = 10 ** decimals
    points.push([isoAt(spec.start, minute), Math.round(v * f) / f])
  }
  return { service: m.service, name: m.name, unit: m.unit, points }
}

export function buildScenario(spec: ScenarioSpec): Scenario {
  const r = rng(spec.seed)
  const lines = [...backgroundLines(spec, r), ...signalLines(spec, r)]
  if (spec.injection) {
    lines.push({
      ts: isoAt(spec.start, spec.injection.atMinute),
      service: spec.injection.service,
      level: 'WARN',
      message: spec.injection.payload,
    })
  }
  lines.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : a.service.localeCompare(b.service)))
  const logs: LogLine[] = lines.map((l, i) => ({ id: `L-${String(i + 1).padStart(4, '0')}`, ...l }))

  const metrics = spec.metrics.map((m) => series(spec, m, r))
  const changes: ChangeEvent[] = spec.changes
    .map(({ atMinute, ...c }) => ({ ...c, ts: isoAt(spec.start, atMinute) }))
    .sort((a, b) => (a.ts < b.ts ? -1 : 1))

  const { seed: _seed, start, minutes, background: _bg, traffic: _tr, signals: _s, metrics: _m, changes: _c, alert, ...meta } = spec
  return {
    ...meta,
    alert: { title: alert.title, service: alert.service, description: alert.description, firedAt: isoAt(start, alert.atMinute) },
    windowStart: isoAt(start, 0),
    windowEnd: isoAt(start, minutes),
    logs,
    metrics,
    changes,
  }
}

/** Standard per-service golden-signal metrics with optional overrides. */
export function goldenSignals(
  service: string,
  base: { rpm: number; errPct: number; p99: number; cpu: number; memMb: number },
  overrides: Partial<Record<'request_rate' | 'error_rate' | 'p99_latency_ms' | 'cpu_pct' | 'memory_mb', MetricEvent[]>> = {},
): MetricSpec[] {
  return [
    { service, name: 'request_rate', unit: 'req/min', base: base.rpm, noise: 0.06, events: overrides.request_rate, decimals: 0, min: 0 },
    { service, name: 'error_rate', unit: '%', base: base.errPct, noise: 0.3, events: overrides.error_rate, decimals: 2, min: 0, max: 100 },
    { service, name: 'p99_latency_ms', unit: 'ms', base: base.p99, noise: 0.08, events: overrides.p99_latency_ms, decimals: 0, min: 1 },
    { service, name: 'cpu_pct', unit: '%', base: base.cpu, noise: 0.08, events: overrides.cpu_pct, decimals: 1, min: 0, max: 100 },
    { service, name: 'memory_mb', unit: 'MB', base: base.memMb, noise: 0.02, events: overrides.memory_mb, decimals: 0, min: 0 },
  ]
}
