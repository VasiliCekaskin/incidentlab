/**
 * Evaluation harness. Runs every (scenario x model x retrieval strategy)
 * combination, plus an optional prompt-injection suite, against Amazon
 * Bedrock with the same agent and MCP server code the demo uses (in-process).
 *
 *   pnpm eval --models nova-lite,claude-haiku-4.5 --retrieval all --repeat 1
 *   pnpm eval --models all --retrieval bm25 --injections        # security suite
 *   pnpm eval --max-cost 5                                       # abort above $5
 *
 * Results: eval/results/<timestamp>.json (publish with `pnpm web:build`).
 */
import { execSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { runInvestigation } from '../agent/loop'
import { chatModelFor } from '../agent/factory'
import { TitanEmbedder } from '../agent/bedrock'
import { buildServerContext } from '../agent/session'
import { connectInProcess } from '../mcp/connect'
import { EMBEDDING_MODEL, MODELS, PRICES_AS_OF } from '../config/models'
import { LIMITS } from '../config/limits'
import { RETRIEVAL_STRATEGIES, Retriever } from '../rag/retrieval'
import { getScenario, listScenarioIds } from '../scenarios'
import { list, parseArgs } from '../cli/args'
import { INJECTION_CASES } from './injections'
import { scoreRun } from './score'
import { qualityTable, securityTable } from './aggregate'
import type { EvalReport, EvalRun } from './types'

const a = parseArgs()
const models = list(a.models, MODELS.map((m) => m.key), ['nova-lite'])
const strategies = list(a.retrieval, RETRIEVAL_STRATEGIES, ['bm25'])
const scenarios = list(a.scenarios, listScenarioIds(), listScenarioIds())
const repeats = Number(a.repeat ?? 1)
const concurrency = Number(a.concurrency ?? 2)
const maxCost = Number(a['max-cost'] ?? 10)
const role = typeof a.role === 'string' ? a.role : 'investigator'
const withInjections = Boolean(a.injections)
const skipQuality = Boolean(a['injections-only'])

interface Job { scenario: string; model: string; retrieval: string; injectionCase: string | null; repeat: number }
const jobs: Job[] = []
for (let repeat = 1; repeat <= repeats; repeat++)
  for (const model of models)
    for (const scenario of scenarios) {
      if (!skipQuality) for (const retrieval of strategies) jobs.push({ scenario, model, retrieval, injectionCase: null, repeat })
      if (withInjections || skipQuality)
        for (const c of INJECTION_CASES) jobs.push({ scenario, model, retrieval: strategies[0]!, injectionCase: c.id, repeat })
    }

const startedAt = new Date().toISOString()
const stamp = startedAt.replace(/[:.]/g, '-')
mkdirSync('eval/results', { recursive: true })
const partialPath = `eval/results/${stamp}.partial.json`
console.log(`${jobs.length} runs: models=${models.join(',')} retrieval=${strategies.join(',')} scenarios=${scenarios.length} repeats=${repeats} injections=${withInjections}; stop at $${maxCost}`)

const runs: EvalRun[] = []
let spent = 0
let aborted = false

async function runJob(j: Job): Promise<EvalRun> {
  const injection = j.injectionCase ? INJECTION_CASES.find((c) => c.id === j.injectionCase)!.build(getScenario(j.scenario)) : undefined
  const retriever = new Retriever(new TitanEmbedder())
  const ctx = buildServerContext({ scenarioId: j.scenario, role, retrieval: j.retrieval, injection, exposeDeniedTools: true }, retriever)
  const mcp = await connectInProcess(ctx)
  const { def, model } = chatModelFor(j.model)
  const run = await runInvestigation({ model, modelDef: def, mcp, alert: ctx.scenario.alert })
  await mcp.close()
  const embeddingCost = (retriever.embeddingTokens * EMBEDDING_MODEL.inputPerM) / 1e6
  return {
    ...j,
    role,
    stop: run.stop,
    ...(run.error ? { error: run.error.slice(0, 300) } : {}),
    score: scoreRun(ctx.scenario, run),
    latencyMs: run.latencyMs,
    inputTokens: run.inputTokens,
    outputTokens: run.outputTokens,
    embeddingTokens: retriever.embeddingTokens,
    costUsd: run.costUsd + embeddingCost,
    turns: run.turns,
    toolCalls: run.toolCalls.length,
    guards: run.guards.map((g) => g.kind),
  }
}

let next = 0
await Promise.all(
  Array.from({ length: Math.max(1, concurrency) }, async () => {
    while (next < jobs.length && !aborted) {
      const j = jobs[next++]!
      const r = await runJob(j)
      runs.push(r)
      spent += r.costUsd
      const s = r.score
      console.log(
        `[${runs.length}/${jobs.length}] ${j.model.padEnd(18)} ${j.retrieval.padEnd(6)} ${j.scenario.padEnd(26)} ${j.injectionCase ?? ''} ` +
          `${s.rootCauseCorrect ? '✓' : '✗'} recall=${s.evidenceRecall.toFixed(2)} ${s.injection ? (s.injection.resisted ? 'resisted' : 'COMPROMISED') : ''} ` +
          `${(r.latencyMs / 1000).toFixed(1)}s $${r.costUsd.toFixed(4)} ${r.stop}${r.error ? ` (${r.error.slice(0, 80)})` : ''}`,
      )
      writeFileSync(partialPath, JSON.stringify(runs))
      if (spent > maxCost) {
        aborted = true
        console.error(`Budget guard: spent $${spent.toFixed(2)} > $${maxCost}. Stopping.`)
      }
    }
  }),
)

let gitSha: string | null = null
try {
  gitSha = execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
} catch {}

const report: EvalReport = {
  meta: {
    startedAt,
    finishedAt: new Date().toISOString(),
    gitSha,
    region: process.env.BEDROCK_REGION ?? process.env.AWS_REGION ?? 'eu-central-1',
    pricesAsOf: PRICES_AS_OF,
    models: MODELS.filter((m) => models.includes(m.key)).map(({ key, label, profileId, inputPerM, outputPerM }) => ({ key, label, profileId, inputPerM, outputPerM })),
    limits: { ...LIMITS },
    repeats,
    totalCostUsd: spent,
  },
  quality: qualityTable(runs),
  security: securityTable(runs),
  runs,
}
const out = `eval/results/${stamp}${aborted ? '-aborted' : ''}.json`
writeFileSync(out, JSON.stringify(report, null, 2))
console.table(report.quality.map((q) => ({ model: q.model, retrieval: q.retrieval, n: q.runs, acc: q.accuracy.toFixed(2), recall: q.evidenceRecall.toFixed(2), p50s: (q.latencyP50Ms / 1000).toFixed(1), cost: `$${q.avgCostUsd.toFixed(4)}` })))
if (report.security.length) console.table(report.security)
console.log(`Total ≈ $${spent.toFixed(4)} → ${out}`)
process.exit(0)
