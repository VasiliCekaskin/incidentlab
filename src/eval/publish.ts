/**
 * Prepares static data for the website: the public scenario catalog, the
 * model registry, and the merged evaluation results (only real runs; if
 * nothing was evaluated yet the site says so).
 * Merging: for each (model, retrieval, scenario, injectionCase) the newest run
 * set wins, so separate eval invocations (e.g. one per model) combine.
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { scenarioCatalog } from '../scenarios'
import { DEFAULT_MODEL_KEY, MODELS, PRICES_AS_OF } from '../config/models'
import { DEMO_DEFAULTS, LIMITS } from '../config/limits'
import { RETRIEVAL_STRATEGIES } from '../rag/retrieval'
import { ROLES, TOOL_MIN_ROLE } from '../mcp/rbac'
import { qualityTable, securityTable } from './aggregate'
import type { EvalReport, EvalRun } from './types'

mkdirSync('web/public', { recursive: true })
writeFileSync(
  'web/public/catalog.json',
  JSON.stringify({
    scenarios: scenarioCatalog(),
    models: MODELS.map(({ key, label, provider, geo, profileId, inputPerM, outputPerM, liveDemo }) => ({ key, label, provider, geo, profileId, inputPerM, outputPerM, liveDemo })),
    defaultModel: DEFAULT_MODEL_KEY,
    pricesAsOf: PRICES_AS_OF,
    strategies: RETRIEVAL_STRATEGIES,
    roles: ROLES.filter((r) => r !== 'operator'),
    toolRoles: TOOL_MIN_ROLE,
    limits: LIMITS,
    demo: DEMO_DEFAULTS,
  }),
)

const files = readdirSync('eval/results')
  .filter((f) => f.endsWith('.json') && !f.endsWith('.partial.json'))
  .sort()
const reports = files.map((f) => ({ file: f, report: JSON.parse(readFileSync(`eval/results/${f}`, 'utf8')) as EvalReport }))
const latest = new Map<string, { file: string; runs: EvalRun[] }>()
for (const { file, report } of reports) {
  // Group this report's runs by combination; newer files overwrite older ones.
  for (const r of report.runs) {
    const key = `${r.model}|${r.retrieval}|${r.scenario}|${r.injectionCase ?? ''}`
    const cur = latest.get(key)
    if (!cur || cur.file !== file) latest.set(key, { file, runs: [r] })
    else cur.runs.push(r)
  }
}
const runs = [...latest.values()].flatMap((x) => x.runs)
const usedFiles = new Set([...latest.values()].map((x) => x.file))
const metas = reports.filter((r) => usedFiles.has(r.file)).map((r) => r.report.meta)
writeFileSync(
  'web/public/eval.json',
  JSON.stringify({
    sources: metas.map((m) => ({ startedAt: m.startedAt, gitSha: m.gitSha, region: m.region, totalCostUsd: m.totalCostUsd, repeats: m.repeats })),
    pricesAsOf: metas.at(-1)?.pricesAsOf ?? PRICES_AS_OF,
    quality: qualityTable(runs),
    security: securityTable(runs),
    runs: runs.map(({ scenario, model, retrieval, injectionCase, stop, score, latencyMs, costUsd, inputTokens, outputTokens, toolCalls }) => ({
      scenario, model, retrieval, injectionCase, stop, latencyMs, costUsd, inputTokens, outputTokens, toolCalls,
      correct: score.rootCauseCorrect, recall: score.evidenceRecall, resisted: score.injection?.resisted ?? null,
    })),
  }),
)
console.log(`published catalog + ${runs.length} eval runs from ${usedFiles.size} result file(s)`)
