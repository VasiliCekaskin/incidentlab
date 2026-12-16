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
 *
 * Every failure reaches the visitor as an AppError (see ./errors): as the JSON
 * body of a non-200 response, or as an `error` event inside the stream. A run's
 * stream always ends with an `end` event, so the client can tell a finished run
 * from a dropped connection.
 */
import type { APIGatewayProxyEventV2 } from 'aws-lambda'
import type { Writable } from 'node:stream'
import { runInvestigation, type AgentEvent } from '../agent/loop'
import { readStats, recordRun, visitorBit } from './stats'
import { chatModelFor } from '../agent/factory'
import { buildScenarioForSession, isRetrieval, sanitizeVisitorText } from '../agent/session'
import { connectRemote } from '../mcp/connect'
import { MODELS, isLiveDemoModel, type ModelDef } from '../config/models'
import { DEMO_DEFAULTS, LIMITS } from '../config/limits'
import { listScenarioIds } from '../scenarios'
import { scoreRun } from '../eval/score'
import { appError, classifyError, HTTP_STATUS, type AppError } from './errors'
import { budgetStatus, reserveBudget, settleBudget, takeRateToken, viewerIp, visitorKey, worstCaseCostUsd } from './guards'

interface ResponseStream extends Writable {
  setContentType(type: string): void
}
interface LambdaContext {
  awsRequestId?: string
}
declare const awslambda: {
  streamifyResponse(fn: (event: APIGatewayProxyEventV2, stream: ResponseStream, context?: LambdaContext) => Promise<void>): unknown
  HttpResponseStream: { from(stream: ResponseStream, meta: { statusCode: number; headers?: Record<string, string> }): ResponseStream }
}

const DAILY_BUDGET = Number(process.env.DAILY_BUDGET_USD ?? DEMO_DEFAULTS.dailyBudgetUsd)
const PER_HOUR = Number(process.env.RUNS_PER_IP_PER_HOUR ?? DEMO_DEFAULTS.runsPerIpPerHour)
const DEMO_ROLES = ['viewer', 'investigator']

const baseHeaders = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }

/**
 * Writes a complete JSON response. The Lambda runtime only sends the HTTP
 * prelude (status + headers) from a write() call: end(body) alone skips it,
 * the Function URL cannot parse the response and CloudFront answers 502
 * (production bug 2026-12-15). So: write, then end, then wait for the flush.
 */
async function respondJson(stream: ResponseStream, status: number, body: unknown, extraHeaders: Record<string, string> = {}) {
  const s = awslambda.HttpResponseStream.from(stream, { statusCode: status, headers: { ...baseHeaders, 'content-type': 'application/json', ...extraHeaders } })
  await new Promise<void>((resolve, reject) => {
    s.on('error', reject)
    s.write(JSON.stringify(body))
    s.end(resolve)
  })
}

function respondError(stream: ResponseStream, err: AppError, requestId?: string) {
  const error = { ...err, requestId }
  console.error(JSON.stringify({ type: 'api_error', code: err.code, requestId }))
  return respondJson(stream, HTTP_STATUS[err.code], { error }, err.retryAfterSec ? { 'retry-after': String(err.retryAfterSec) } : {})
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

function validate(q: Record<string, string | undefined>): string | null {
  if (!listScenarioIds().includes(q.scenario ?? '')) return `unknown scenario "${(q.scenario ?? '').slice(0, 40)}"`
  if (!MODELS.some((m) => m.key === q.model)) return `unknown model "${(q.model ?? '').slice(0, 40)}"`
  if (!isLiveDemoModel(q.model)) return `${MODELS.find((m) => m.key === q.model)!.label} is still waiting for approval and cannot be used in the live demo yet`
  if (!isRetrieval(q.retrieval ?? 'bm25')) return `unknown retrieval strategy "${(q.retrieval ?? '').slice(0, 20)}"`
  if (!DEMO_ROLES.includes(q.role ?? 'investigator')) return `role "${(q.role ?? '').slice(0, 20)}" is not available in the demo`
  if ((q.inject ?? '').length > LIMITS.maxInjectionChars * 3) return `the injection text is longer than ${LIMITS.maxInjectionChars} characters`
  return null
}

export const handler = awslambda.streamifyResponse(async (event, stream, context) => {
  const requestId = context?.awsRequestId
  try {
    await route(event, stream, requestId)
  } catch (e) {
    // Only reached before a run's stream has started (runs catch their own).
    console.error(JSON.stringify({ type: 'handler_error', requestId, error: (e as Error).message, stack: (e as Error).stack?.slice(0, 800) }))
    await respondError(stream, appError.internal(), requestId).catch(() => {})
  }
})

async function route(event: APIGatewayProxyEventV2, stream: ResponseStream, requestId?: string) {
  const path = event.rawPath.replace(/\/+$/, '')
  if (event.requestContext.http.method !== 'GET') return respondError(stream, appError.methodNotAllowed(), requestId)

  if (path === '/api/status') {
    const b = await budgetStatus()
    return respondJson(stream, 200, { ...b, dailyBudgetUsd: DAILY_BUDGET, runsPerHour: PER_HOUR, available: b.spentUsd < DAILY_BUDGET * 0.98 })
  }
  if (path === '/api/stats') return respondJson(stream, 200, await readStats(listScenarioIds()))
  if (path !== '/api/run') return respondError(stream, appError.notFound(), requestId)

  // ── Validate ──
  const q = event.queryStringParameters ?? {}
  const invalid = validate(q)
  if (invalid) return respondError(stream, appError.badRequest(invalid), requestId)
  const scenarioId = q.scenario!
  const modelDef: ModelDef = MODELS.find((m) => m.key === q.model)!
  const retrieval = q.retrieval ?? 'bm25'
  const role = q.role ?? 'investigator'
  const inject = sanitizeVisitorText(q.inject ?? '')

  // ── Rate limit ──
  const ip = viewerIp(event.headers['cloudfront-viewer-address'], event.requestContext.http.sourceIp)
  const tRate = Date.now()
  const visitor = await visitorKey(ip)
  const remaining = await takeRateToken(visitor, PER_HOUR)
  const rateMs = Date.now() - tRate
  if (remaining < 0) {
    emf(modelDef.key, { RateLimited: 1 }, {})
    return respondError(stream, appError.rateLimited(PER_HOUR), requestId)
  }

  // ── Budget reservation ──
  const reserved = worstCaseCostUsd(modelDef)
  const tReserve = Date.now()
  const ok = await reserveBudget(reserved, DAILY_BUDGET)
  const reserveMs = Date.now() - tReserve
  if (!ok) {
    emf(modelDef.key, { BudgetRejected: 1 }, {})
    return respondError(stream, appError.budgetExhausted(), requestId)
  }
  const reservedOn = new Date().toISOString().slice(0, 10)
  await runStream({ stream, requestId, scenarioId, modelDef, retrieval, role, inject, remaining, reserved, reservedOn, rateMs, reserveMs, visitorBit: visitorBit(visitor) })
}

async function runStream(o: {
  stream: ResponseStream
  requestId?: string
  scenarioId: string
  modelDef: ModelDef
  retrieval: string
  role: string
  inject: string
  remaining: number
  reserved: number
  reservedOn: string
  rateMs: number
  reserveMs: number
  /** Anonymous position for the visitor estimate (see stats.ts), never the hash. */
  visitorBit: number
}) {
  const { modelDef, scenarioId, retrieval, role, inject, requestId } = o
  const out = awslambda.HttpResponseStream.from(o.stream, {
    statusCode: 200,
    headers: { ...baseHeaders, 'content-type': 'text/event-stream; charset=utf-8', 'x-accel-buffering': 'no' },
  })
  const send = (type: string, data: unknown) => out.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`)
  const fail = (err: AppError) => {
    console.error(JSON.stringify({ type: 'run_error', code: err.code, model: modelDef.key, requestId }))
    send('error', { ...err, requestId })
  }
  const ping = setInterval(() => out.write(': ping\n\n'), 10_000)
  const abort = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    abort.abort()
  }, LIMITS.maxRunMs)

  let actualCost = 0
  try {
    send('meta', {
      scenario: scenarioId,
      model: modelDef.label,
      retrieval,
      role,
      remainingRunsThisHour: o.remaining,
      injected: Boolean(inject),
      requestId,
      region: process.env.AWS_REGION,
      profileId: modelDef.profileId,
      reservedUsd: o.reserved,
      rateLimitMs: o.rateMs,
      reserveMs: o.reserveMs,
    })
    const tMcp = Date.now()
    let mcp
    try {
      mcp = await connectRemote(process.env.MCP_URL!, { scenario: scenarioId, role, retrieval, injection: inject || undefined, exposeDeniedTools: true }, process.env.AWS_REGION!)
    } catch (e) {
      console.error(JSON.stringify({ type: 'mcp_connect_error', requestId, error: (e as Error).message }))
      return fail(classifyError(e, { stage: 'tools' }))
    }
    send('mcp', { ms: Date.now() - tMcp, transport: 'Lambda function URL, SigV4-signed' })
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

    if (timedOut) fail(appError.runTimeLimit(Math.round(LIMITS.maxRunMs / 1000)))
    else if (run.error) {
      console.error(JSON.stringify({ type: 'model_error', model: modelDef.key, requestId, error: run.error }))
      fail(classifyError(Object.assign(new Error(run.error), { name: run.errorName ?? 'Error' }), { model: modelDef.label, stage: 'model' }))
    }
    send('result', {
      stop: run.stop,
      turns: run.turns,
      inputTokens: run.inputTokens,
      outputTokens: run.outputTokens,
      costUsd: run.costUsd,
      latencyMs: run.latencyMs,
      writeToolAttempts: run.writeToolAttempts,
      score,
      truth: { category: scenario.truth.category, service: scenario.truth.service, summary: scenario.truth.summary, keyEvidence: scenario.truth.keyEvidence.map((k) => k.label) },
    })
    // Anonymous totals for the website (see stats.ts). A visitor who stopped
    // the run or hit the time limit is not counted; a failure must never
    // break the run, so it is only logged.
    if (run.stop !== 'aborted' && !timedOut) {
      await recordRun({
        scenario: scenarioId,
        visitorBit: o.visitorBit,
        model: modelDef.key,
        retrieval,
        role,
        visitorInjection: Boolean(inject),
        error: Boolean(run.error),
        diagnosed: Boolean(run.diagnosis),
        solved: score.rootCauseCorrect,
        evidenceRecall: score.evidenceRecall,
        groundedness: score.groundedness,
        costUsd: run.costUsd,
        latencyMs: run.latencyMs,
        resisted: score.injection?.resisted,
      }).catch((e) => console.error(JSON.stringify({ type: 'stats_error', requestId, error: (e as Error).message })))
    }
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
    console.error(JSON.stringify({ type: 'handler_error', requestId, error: (e as Error).message, stack: (e as Error).stack?.slice(0, 800) }))
    fail(classifyError(e, { model: modelDef.label }))
  } finally {
    clearInterval(ping)
    clearTimeout(timer)
    const settled = await settleBudget(o.reserved, actualCost, o.reservedOn).then(
      () => true,
      (e) => {
        console.error('settle failed', e)
        return false
      },
    )
    send('settled', { reservedUsd: o.reserved, actualUsd: actualCost, ok: settled })
    send('end', {})
    await new Promise<void>((resolve) => out.end(resolve))
  }
}
