/**
 * Prepares static data for the website: the public scenario catalog, the
 * model registry, and the merged evaluation results (only real runs; if
 * nothing was evaluated yet the site says so).
 * Merging rules: see merge.ts.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { SERVICES, getScenario, listScenarioIds, scenarioCatalog } from '../scenarios'
import { CORPUS, chunkCorpus } from '../rag/corpus'
import { DEFAULT_MODEL_KEY, MODELS, PRICES_AS_OF } from '../config/models'
import { DEMO_DEFAULTS, LIMITS } from '../config/limits'
import { RETRIEVAL_STRATEGIES } from '../rag/retrieval'
import { ROLES, TOOL_MIN_ROLE } from '../mcp/rbac'
import { qualityTable, securityTable } from './aggregate'
import { loadMergedRuns } from './merge'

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

// LabShop explorer: the fictional shop, every incident's full data and the
// runbook library, so every evidence id the agent cites can be looked up.
// The solution is included on purpose: the site shows it behind a spoiler,
// and the live demo reveals it after each run anyway. Models never see the site.
mkdirSync('web/public/labshop', { recursive: true })
const chunks = chunkCorpus()
writeFileSync(
  'web/public/labshop/index.json',
  JSON.stringify({
    services: Object.values(SERVICES).map(({ name, description, owner, dependsOn }) => ({ name, description, owner, dependsOn })),
    runbooks: CORPUS.map(({ id, title, kind }) => ({
      id,
      title,
      kind,
      chunks: chunks.filter((c) => c.docId === id).map(({ id: chunkId, heading, text }) => ({ id: chunkId, heading, text })),
    })),
  }),
)
for (const id of listScenarioIds()) {
  const { title, difficulty, teaser, tags, alert, windowStart, windowEnd, logs, metrics, changes, truth, injection } = getScenario(id)
  writeFileSync(
    `web/public/labshop/${id}.json`,
    JSON.stringify({ id, title, difficulty, teaser, tags, alert, windowStart, windowEnd, logs, metrics, changes, truth, hasBuiltInInjection: Boolean(injection) }),
  )
}

const { runs, metas } = loadMergedRuns()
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
console.log(`published catalog + ${runs.length} eval runs from ${metas.length} result file(s)`)
