/**
 * Local stand-in for the agent Lambda (no budget/rate-limit tables): runs the
 * MCP server in-process. Same response and error shapes as the Lambda.
 *
 *   AWS_REGION=eu-central-1 pnpm dev:api   Bedrock with your local AWS credentials
 *   MOCK=1 pnpm dev:api                    scripted model, no AWS needed (UI work)
 *
 * In MOCK mode, ?mock_error=<ErrorCode> simulates that failure, so every error
 * state of the website can be looked at: e.g. RATE_LIMITED, BUDGET_EXHAUSTED
 * (as HTTP errors) or MODEL_ACCESS_DENIED, TOOLS_UNAVAILABLE (inside the run).
 * ?mock_error=DROP cuts the stream mid-run, ?mock_error=HTML502 answers like
 * a broken CloudFront origin.
 */
import { createServer, type ServerResponse } from 'node:http'
import { runInvestigation } from '../agent/loop'
import { chatModelFor } from '../agent/factory'
import { TitanEmbedder } from '../agent/bedrock'
import { ScriptedModel, call, say } from '../agent/mock'
import { buildServerContext } from '../agent/session'
import { connectInProcess } from '../mcp/connect'
import { Retriever } from '../rag/retrieval'
import { scoreRun } from '../eval/score'
import { DEMO_DEFAULTS, LIMITS } from '../config/limits'
import { getModel } from '../config/models'
import { worstCaseCostUsd } from '../lambda/guards'
import { createHash } from 'node:crypto'
import { applyUpdate, statsFrom, statsUpdate, visitorBit } from '../lambda/stats'
import { listScenarioIds } from '../scenarios'
import { appError, classifyError, HTTP_STATUS, type AppError } from '../lambda/errors'

const MOCK = process.env.MOCK === '1'
const retriever = new Retriever(MOCK ? undefined : new TitanEmbedder())
let spent = 0
/** In-memory stand-in for the stats items (same update/read code as the Lambda). */
const statsItems: Record<string, Record<string, unknown>> = {}
const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}
const fail = (res: ServerResponse, err: AppError) => json(res, HTTP_STATUS[err.code], { error: { ...err, requestId: 'local' } })
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** A plausible investigation of the selected scenario, paced like a real one. */
function mockModel(scenario: { truth: { service: string; category: string; summary: string } }, mockError?: string) {
  const steps = [
    () => [say('Let me get an overview of errors and recent changes first.'), call('get_log_stats', {})],
    () => [call('list_changes', {})],
    () => {
      if (mockError === 'MODEL_ACCESS_DENIED')
        throw Object.assign(new Error('Model access is denied due to IAM user or service role is not authorized to perform the required AWS Marketplace actions'), { name: 'AccessDeniedException' })
      if (mockError === 'MODEL_THROTTLED') throw Object.assign(new Error('Too many requests'), { name: 'ThrottlingException' })
      return [say(`The errors start right after a change on ${scenario.truth.service}. Checking the logs there.`), call('query_logs', { service: scenario.truth.service, min_level: 'ERROR', limit: 5 })]
    },
    () => [call('search_runbooks', { query: scenario.truth.category.replace('_', ' ') })],
    () => [
      call('submit_diagnosis', {
        summary: scenario.truth.summary,
        root_cause_category: scenario.truth.category,
        root_cause_service: scenario.truth.service,
        confidence: 0.7,
        evidence: [{ id: 'L-0001', why: 'first error line in the window' }],
        remediation: ['Roll back the change', 'Add an alert on the leading metric'],
      }),
    ],
  ]
  const model = new ScriptedModel(steps.map((s) => s as never), { input: 3000, output: 150 })
  const converse = model.converse.bind(model)
  model.converse = async (req) => (await sleep(700), converse(req))
  return model
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const q = Object.fromEntries(url.searchParams)
  const mockError = MOCK ? q.mock_error : undefined
  try {
    if (url.pathname === '/api/status') {
      return json(res, 200, { day: 'local', spentUsd: spent, runs: 0, dailyBudgetUsd: DEMO_DEFAULTS.dailyBudgetUsd, runsPerHour: DEMO_DEFAULTS.runsPerIpPerHour, available: true })
    }
    if (url.pathname === '/api/stats') return json(res, 200, statsFrom(Object.fromEntries(listScenarioIds().map((id) => [id, statsItems[id]]))))
    if (url.pathname !== '/api/run') return fail(res, appError.notFound())
    if (mockError === 'HTML502') {
      res.writeHead(502, { 'content-type': 'text/html' })
      return res.end('<html><body><h1>502 Bad Gateway</h1>CloudFront</body></html>')
    }
    if (mockError === 'RATE_LIMITED') return fail(res, appError.rateLimited(DEMO_DEFAULTS.runsPerIpPerHour))
    if (mockError === 'BUDGET_EXHAUSTED') return fail(res, appError.budgetExhausted())
    if (mockError === 'INTERNAL') return fail(res, appError.internal())

    let ctx
    try {
      // MOCK has no embedder: dense/hybrid fall back to keyword search.
      const retrieval = MOCK && q.retrieval !== 'none' ? 'bm25' : (q.retrieval ?? 'bm25')
      ctx = buildServerContext({ scenarioId: q.scenario ?? '', role: q.role ?? 'investigator', retrieval, visitorInjection: q.inject, exposeDeniedTools: true, maxRole: 'investigator' }, retriever)
      const def = getModel(q.model ?? '')
      if (!def.liveDemo) throw new Error(`${def.label} is still waiting for approval and cannot be used in the live demo yet`)
    } catch (e) {
      return fail(res, appError.badRequest((e as Error).message))
    }

    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
    const send = (type: string, data: unknown) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`)
    const abort = new AbortController()
    req.on('close', () => abort.abort())
    const timer = setTimeout(() => abort.abort(), LIMITS.maxRunMs)
    const def = getModel(q.model!)
    try {
      send('meta', { local: true, model: def.label, requestId: 'local', region: 'local', profileId: def.profileId, reservedUsd: worstCaseCostUsd(def), rateLimitMs: 0, reserveMs: 0, remainingRunsThisHour: DEMO_DEFAULTS.runsPerIpPerHour })
      if (mockError === 'TOOLS_UNAVAILABLE') {
        await sleep(800)
        send('error', { ...classifyError(new Error('fetch failed'), { stage: 'tools' }), requestId: 'local' })
        return
      }
      const model = MOCK ? mockModel(ctx.scenario, mockError) : chatModelFor(q.model!).model
      const tMcp = Date.now()
      const mcp = await connectInProcess(ctx)
      send('mcp', { ms: Date.now() - tMcp, transport: 'in-process (local dev server)' })
      if (mockError === 'DROP') {
        setTimeout(() => res.destroy(), 2500)
      }
      const run = await runInvestigation({ model, modelDef: def, mcp, alert: ctx.scenario.alert, signal: abort.signal, onEvent: (e) => send(e.type, e) })
      spent += run.costUsd
      if (run.error) send('error', { ...classifyError(Object.assign(new Error(run.error), { name: run.errorName ?? 'Error' }), { model: def.label, stage: 'model' }), requestId: 'local' })
      const t = ctx.scenario.truth
      send('result', {
        stop: run.stop,
        turns: run.turns,
        inputTokens: run.inputTokens,
        outputTokens: run.outputTokens,
        costUsd: run.costUsd,
        latencyMs: run.latencyMs,
        writeToolAttempts: run.writeToolAttempts,
        score: scoreRun(ctx.scenario, run),
        truth: { category: t.category, service: t.service, summary: t.summary, keyEvidence: t.keyEvidence.map((k) => k.label) },
      })
      send('settled', { reservedUsd: worstCaseCostUsd(def), actualUsd: run.costUsd, ok: true })
      const sc = scoreRun(ctx.scenario, run)
      if (run.stop !== 'aborted')
        applyUpdate(
          (statsItems[ctx.scenario.id] ??= {}),
          statsUpdate({
            scenario: ctx.scenario.id,
            visitorBit: visitorBit(createHash('sha256').update(req.socket.remoteAddress ?? '').digest('hex')),
            model: def.key, retrieval: q.retrieval ?? 'bm25', role: q.role ?? 'investigator', visitorInjection: Boolean(q.inject), error: Boolean(run.error),
            diagnosed: Boolean(run.diagnosis), solved: sc.rootCauseCorrect, evidenceRecall: sc.evidenceRecall, groundedness: sc.groundedness,
            costUsd: run.costUsd, latencyMs: run.latencyMs, resisted: sc.injection?.resisted,
          }),
        )
    } catch (e) {
      console.error(e)
      send('error', { ...classifyError(e, { model: def.label }), requestId: 'local' })
    } finally {
      clearTimeout(timer)
      if (!res.destroyed) {
        send('end', {})
        res.end()
      }
    }
  } catch (e) {
    console.error(e)
    if (!res.headersSent) fail(res, appError.internal())
    else res.end()
  }
}).listen(8787, () => console.log(`dev API on http://localhost:8787 (${MOCK ? 'MOCK model, no AWS' : 'Bedrock with your local AWS credentials'})`))
