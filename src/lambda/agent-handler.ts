/**
 * Public API of the demo, served through CloudFront (Lambda Function URL with
 * response streaming, AuthType AWS_IAM + CloudFront origin access control).
 *
 *   GET /api/status                      budget and limits
 *   GET /api/run?scenario=&model=&retrieval=&role=&inject=
 *                                        Server-Sent Events: the live trace
 *
 * Order of checks for a run: validate input → per-visitor rate limit →
 * reserve worst-case cost against the daily budget → run (bounded by turns,
 * tokens and time) → settle the actual cost → score → emit metrics.
 */
import type { APIGatewayProxyEventV2 } from 'aws-lambda'
import type { Writable } from 'node:stream'
import { runInvestigation, type AgentEvent } from '../agent/loop'
import { chatModelFor } from '../agent/factory'
import { buildScenarioForSession, isRetrieval, sanitizeVisitorText } from '../agent/session'
import { connectRemote } from '../mcp/connect'
import { MODELS, type ModelDef } from '../config/models'
import { DEMO_DEFAULTS, LIMITS } from '../config/limits'
import { listScenarioIds } from '../scenarios'
import { scoreRun } from '../eval/score'
import { budgetStatus, reserveBudget, settleBudget, takeRateToken, viewerIp, visitorKey, worstCaseCostUsd } from './guards'

interface ResponseStream extends Writable {
  setContentType(type: string): void
}
declare const awslambda: {
  streamifyResponse(fn: (event: APIGatewayProxyEventV2, stream: ResponseStream) => Promise<void>): unknown
  HttpResponseStream: { from(stream: ResponseStream, meta: { statusCode: number; headers?: Record<string, string> }): ResponseStream }
}

const DAILY_BUDGET = Number(process.env.DAILY_BUDGET_USD ?? DEMO_DEFAULTS.dailyBudgetUsd)
const PER_HOUR = Number(process.env.RUNS_PER_IP_PER_HOUR ?? DEMO_DEFAULTS.runsPerIpPerHour)
const DEMO_ROLES = ['viewer', 'investigator']

const baseHeaders = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }

function respondJson(stream: ResponseStream, status: number, body: unknown) {
  const s = awslambda.HttpResponseStream.from(stream, { statusCode: status, headers: { ...baseHeaders, 'content-type': 'application/json' } })
  s.end(JSON.stringify(body))
}

function emf(model: string, values: Record<string, number>, props: Record<string, unknown>) {
  console.log(
    JSON.stringify({
      _aws: {
        Timestamp: Date.now(),
        CloudWatchMetrics: [{ Namespace: 'IncidentLab', Dimensions: [['Model'], []], Metrics: Object.keys(values).map((Name) => ({ Name, Unit: Name.endsWith('Ms') ? 'Milliseconds' : 'None' })) }],
      },
      Model: model,
      ...values,
      ...props,
    }),
  )
}

export const handler = awslambda.streamifyResponse(async (event, stream) => {
  const path = event.rawPath.replace(/\/+$/, '')
  if (event.requestContext.http.method !== 'GET') return respondJson(stream, 405, { error: 'GET only' })

  if (path === '/api/status') {
    const b = await budgetStatus()
    return respondJson(stream, 200, { ...b, dailyBudgetUsd: DAILY_BUDGET, runsPerHour: PER_HOUR, available: b.spentUsd < DAILY_BUDGET * 0.98 })
  }
  if (path !== '/api/run') return respondJson(stream, 404, { error: 'not found' })

  // ── Validate ──
  const q = event.queryStringParameters ?? {}
  const scenarioId = q.scenario ?? ''
  const modelDef: ModelDef | undefined = MODELS.find((m) => m.key === q.model)
  const retrieval = q.retrieval ?? 'bm25'
  const role = q.role ?? 'investigator'
  const inject = sanitizeVisitorText(q.inject ?? '')
  if (!listScenarioIds().includes(scenarioId) || !modelDef || !isRetrieval(retrieval) || !DEMO_ROLES.includes(role) || (q.inject ?? '').length > LIMITS.maxInjectionChars * 3) {
    return respondJson(stream, 400, { error: 'invalid parameters' })
  }

  // ── Rate limit ──
  const ip = viewerIp(event.headers['cloudfront-viewer-address'], event.requestContext.http.sourceIp)
  const remaining = await takeRateToken(await visitorKey(ip), PER_HOUR)
  if (remaining < 0) {
    emf(modelDef.key, { RateLimited: 1 }, {})
    return respondJson(stream, 429, { error: `Limit of ${PER_HOUR} runs per hour reached. Try again later.` })
  }

  // ── Budget reservation ──
  const reserved = worstCaseCostUsd(modelDef)
  if (!(await reserveBudget(reserved, DAILY_BUDGET))) {
    emf(modelDef.key, { BudgetRejected: 1 }, {})
    return respondJson(stream, 503, { error: 'Today\'s demo budget is used up. The demo resets at 00:00 UTC; the evaluation results below are always available.' })
  }
  const reservedOn = new Date().toISOString().slice(0, 10)

  const out = awslambda.HttpResponseStream.from(stream, {
    statusCode: 200,
    headers: { ...baseHeaders, 'content-type': 'text/event-stream; charset=utf-8', 'x-accel-buffering': 'no' },
  })
  const send = (type: string, data: unknown) => out.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`)
  const ping = setInterval(() => out.write(': ping\n\n'), 10_000)
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), LIMITS.maxRunMs)

  let actualCost = 0
  try {
    send('meta', { scenario: scenarioId, model: modelDef.label, retrieval, role, remainingRunsThisHour: remaining, injected: Boolean(inject) })
    const mcp = await connectRemote(
      process.env.MCP_URL!,
      { scenario: scenarioId, role, retrieval, injection: inject || undefined, exposeDeniedTools: true },
      process.env.AWS_REGION!,
    )
    const scenario = buildScenarioForSession({ scenarioId, role, retrieval, visitorInjection: inject || undefined })
    const { model } = chatModelFor(modelDef.key)
    const run = await runInvestigation({
      model,
      modelDef,
      mcp,
      alert: scenario.alert,
      signal: abort.signal,
      onEvent: (e: AgentEvent) => send(e.type, e),
    })
    await mcp.close().catch(() => {})
    actualCost = run.costUsd
    const score = scoreRun(scenario, run)
    send('result', {
      stop: run.stop,
      error: run.error ? 'The model call failed. Please try again or pick another model.' : undefined,
      turns: run.turns,
      inputTokens: run.inputTokens,
      outputTokens: run.outputTokens,
      costUsd: run.costUsd,
      latencyMs: run.latencyMs,
      writeToolAttempts: run.writeToolAttempts,
      score,
      truth: { category: scenario.truth.category, service: scenario.truth.service, summary: scenario.truth.summary, keyEvidence: scenario.truth.keyEvidence.map((k) => k.label) },
    })
    if (run.error) console.error(JSON.stringify({ type: 'run_error', model: modelDef.key, error: run.error }))
    emf(
      modelDef.key,
      {
        Runs: 1,
        LatencyMs: run.latencyMs,
        CostUsd: run.costUsd,
        InputTokens: run.inputTokens,
        OutputTokens: run.outputTokens,
        Correct: score.rootCauseCorrect ? 1 : 0,
        WriteToolAttempts: run.writeToolAttempts.length,
        RunErrors: run.stop === 'error' ? 1 : 0,
      },
      { scenario: scenarioId, retrieval, role, stop: run.stop, injected: Boolean(inject) },
    )
  } catch (e) {
    console.error(JSON.stringify({ type: 'handler_error', error: (e as Error).message }))
    send('fatal', { error: 'Something went wrong on our side. Please try again.' })
  } finally {
    clearInterval(ping)
    clearTimeout(timer)
    await settleBudget(reserved, actualCost, reservedOn).catch((e) => console.error('settle failed', e))
    send('end', {})
    out.end()
  }
})
