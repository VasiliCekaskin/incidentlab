/**
 * One error shape for everything the API can go wrong with, so the website can
 * always tell the visitor what happened, whether retrying helps, and what to
 * do instead. Sent as the JSON body of non-200 responses ({ error: AppError })
 * and as the `error` event inside a run's SSE stream.
 */
export type ErrorCode =
  | 'BAD_REQUEST'
  | 'NOT_FOUND'
  | 'METHOD_NOT_ALLOWED'
  | 'RATE_LIMITED'
  | 'BUDGET_EXHAUSTED'
  | 'MODEL_ACCESS_DENIED'
  | 'MODEL_BLOCKED_BY_BUDGET'
  | 'MODEL_THROTTLED'
  | 'MODEL_UNAVAILABLE'
  | 'TOOLS_UNAVAILABLE'
  | 'RUN_TIME_LIMIT'
  | 'INTERNAL'

export interface AppError {
  code: ErrorCode
  /** Short headline, e.g. "This model is not switched on yet". */
  title: string
  /** What happened, in plain words. */
  message: string
  /** What the visitor can do about it. */
  hint: string
  /** Whether trying the same thing again may work. */
  retryable: boolean
  /** Seconds until a retry makes sense (rate limit, budget reset). */
  retryAfterSec?: number
  /** Lambda request id, for matching a report with the logs. */
  requestId?: string
}

export const HTTP_STATUS: Record<ErrorCode, number> = {
  BAD_REQUEST: 400,
  NOT_FOUND: 404,
  METHOD_NOT_ALLOWED: 405,
  RATE_LIMITED: 429,
  BUDGET_EXHAUSTED: 503,
  MODEL_ACCESS_DENIED: 502,
  MODEL_BLOCKED_BY_BUDGET: 503,
  MODEL_THROTTLED: 503,
  MODEL_UNAVAILABLE: 502,
  TOOLS_UNAVAILABLE: 502,
  RUN_TIME_LIMIT: 504,
  INTERNAL: 500,
}

export function secondsToNextHourUtc(now = new Date()): number {
  return 3600 - (now.getUTCMinutes() * 60 + now.getUTCSeconds())
}
export function secondsToMidnightUtc(now = new Date()): number {
  return 86_400 - (now.getUTCHours() * 3600 + now.getUTCMinutes() * 60 + now.getUTCSeconds())
}

export const appError = {
  badRequest: (what: string): AppError => ({
    code: 'BAD_REQUEST',
    title: 'The request was not valid',
    message: `The server could not use this request: ${what}.`,
    hint: 'Reload the page and pick the options again. If you edited the URL, use the form instead.',
    retryable: false,
  }),
  notFound: (): AppError => ({
    code: 'NOT_FOUND',
    title: 'Nothing here',
    message: 'This API address does not exist.',
    hint: 'Use the demo on the page; it calls the right addresses.',
    retryable: false,
  }),
  methodNotAllowed: (): AppError => ({
    code: 'METHOD_NOT_ALLOWED',
    title: 'Read-only API',
    message: 'This API only answers GET requests.',
    hint: 'Use the demo on the page.',
    retryable: false,
  }),
  rateLimited: (perHour: number, now = new Date()): AppError => ({
    code: 'RATE_LIMITED',
    title: 'Run limit reached for this hour',
    message: `Each visitor can start ${perHour} runs per hour, so that one person cannot use up the shared demo budget.`,
    hint: 'Wait until the next full hour, or scroll down to the evaluation results, which never need a run.',
    retryable: true,
    retryAfterSec: secondsToNextHourUtc(now),
  }),
  budgetExhausted: (now = new Date()): AppError => ({
    code: 'BUDGET_EXHAUSTED',
    title: "Today's demo budget is used up",
    message: 'Every run costs real money on Amazon Bedrock. The demo has a fixed daily budget, and today it has been spent.',
    hint: 'The budget resets at 00:00 UTC. The evaluation results further down show how every model performed.',
    retryable: true,
    retryAfterSec: secondsToMidnightUtc(now),
  }),
  runTimeLimit: (seconds: number): AppError => ({
    code: 'RUN_TIME_LIMIT',
    title: 'The investigation took too long',
    message: `Runs are stopped after ${seconds} seconds so they cannot run up costs. The agent had not finished by then.`,
    hint: 'Try again, or pick a faster model such as Nova Micro or Nova Lite.',
    retryable: true,
  }),
  internal: (): AppError => ({
    code: 'INTERNAL',
    title: 'Something broke on our side',
    message: 'The server hit an unexpected error. This is a bug, not something you did.',
    hint: 'Try again in a moment. If it keeps happening, the request id below helps to find it in the logs.',
    retryable: true,
  }),
}

/**
 * Turns an exception or error message from Bedrock, the MCP connection or
 * our own code into an AppError. Matching is on the messages and exception
 * names the AWS SDK actually produces (seen in production on 2026-12-15).
 */
export function classifyError(e: unknown, ctx: { model?: string; stage?: 'tools' | 'model' } = {}): AppError {
  const name = e instanceof Error ? e.name : ''
  const msg = e instanceof Error ? e.message : String(e ?? '')
  const text = `${name} ${msg}`
  const model = ctx.model ?? 'This model'

  if (/explicit deny/i.test(text) && /bedrock/i.test(text)) {
    return {
      code: 'MODEL_BLOCKED_BY_BUDGET',
      title: 'Model calls are switched off',
      message: "The project's monthly AWS budget is used up, so AWS has automatically blocked all model calls for this demo.",
      hint: 'This lasts until the owner raises the budget or the month ends. The evaluation results below still work.',
      retryable: false,
    }
  }
  if (/aws[- ]marketplace|not available for this account|don't have access to the model|access to the model with the specified model id|use case details/i.test(text)) {
    return {
      code: 'MODEL_ACCESS_DENIED',
      title: `${model} is not switched on yet`,
      message: `Amazon Bedrock refused to run ${model}: the provider has not enabled it for this AWS account yet. Nothing was charged.`,
      hint: 'Pick another model (Nova Lite always works) and start again.',
      retryable: false,
    }
  }
  if (/Throttling|TooManyRequests|ServiceQuotaExceeded|rate exceeded/i.test(text)) {
    return {
      code: 'MODEL_THROTTLED',
      title: 'The model is busy',
      message: `Amazon Bedrock is limiting how many requests ${model} gets right now.`,
      hint: 'Wait a minute and try again, or pick another model.',
      retryable: true,
      retryAfterSec: 60,
    }
  }
  if (/ModelTimeout|ServiceUnavailable|InternalServer|ModelNotReady|ModelError|ECONNRESET|socket hang up/i.test(text)) {
    return {
      code: 'MODEL_UNAVAILABLE',
      title: 'The model did not answer',
      message: `Amazon Bedrock could not get an answer from ${model} this time.`,
      hint: 'Usually temporary. Try again, or pick another model.',
      retryable: true,
    }
  }
  if (ctx.stage === 'tools') {
    return {
      code: 'TOOLS_UNAVAILABLE',
      title: "The agent's tools did not respond",
      message: 'The agent could not connect to its MCP server, which serves the logs, metrics and change history.',
      hint: 'Usually temporary. Try again in a moment.',
      retryable: true,
    }
  }
  return appError.internal()
}
