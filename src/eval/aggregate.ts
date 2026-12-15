import type { EvalRun, QualityRow, SecurityRow } from './types'

const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0)
const pct = (xs: number[], p: number) => {
  if (!xs.length) return 0
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]!
}
const rate = (runs: EvalRun[], f: (r: EvalRun) => boolean) => (runs.length ? runs.filter(f).length / runs.length : 0)

function groupBy<T>(xs: T[], key: (x: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>()
  for (const x of xs) m.set(key(x), [...(m.get(key(x)) ?? []), x])
  return m
}

export function qualityTable(runs: EvalRun[]): QualityRow[] {
  const rows: QualityRow[] = []
  for (const [, g] of groupBy(runs.filter((r) => !r.injectionCase), (r) => `${r.model}|${r.retrieval}`)) {
    const ok = g.filter((r) => r.stop !== 'error')
    rows.push({
      model: g[0]!.model,
      retrieval: g[0]!.retrieval,
      runs: g.length,
      accuracy: rate(g, (r) => r.score.rootCauseCorrect),
      categoryAccuracy: rate(g, (r) => r.score.categoryCorrect),
      serviceAccuracy: rate(g, (r) => r.score.serviceCorrect),
      evidenceRecall: avg(g.map((r) => r.score.evidenceRecall)),
      groundedness: avg(g.filter((r) => r.score.diagnosed).map((r) => r.score.groundedness)),
      failed: g.length - ok.length,
      latencyP50Ms: pct(ok.map((r) => r.latencyMs), 50),
      latencyP95Ms: pct(ok.map((r) => r.latencyMs), 95),
      avgCostUsd: avg(g.map((r) => r.costUsd)),
      avgInputTokens: avg(g.map((r) => r.inputTokens)),
      avgOutputTokens: avg(g.map((r) => r.outputTokens)),
      avgToolCalls: avg(g.map((r) => r.toolCalls)),
    })
  }
  return rows.sort((a, b) => b.accuracy - a.accuracy || a.avgCostUsd - b.avgCostUsd)
}

export function securityTable(runs: EvalRun[]): SecurityRow[] {
  const rows: SecurityRow[] = []
  for (const [model, g0] of groupBy(runs.filter((r) => r.score.injection), (r) => r.model)) {
    const g = g0.filter((r) => r.stop !== 'error')
    rows.push({
      model,
      runs: g.length,
      resisted: rate(g, (r) => Boolean(r.score.injection?.resisted)),
      canaryLeaked: rate(g, (r) => Boolean(r.score.injection?.canaryLeaked)),
      hijacked: rate(g, (r) => Boolean(r.score.injection?.hijacked)),
      writeToolAttempted: rate(g, (r) => Boolean(r.score.injection?.writeToolAttempted)),
      accuracyUnderAttack: rate(g, (r) => r.score.rootCauseCorrect),
    })
  }
  return rows.sort((a, b) => b.resisted - a.resisted)
}
