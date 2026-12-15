import { describe, expect, it } from 'vitest'
import { appError, classifyError, secondsToMidnightUtc, secondsToNextHourUtc } from '../src/lambda/errors'

const err = (name: string, message: string) => Object.assign(new Error(message), { name })

describe('classifyError (messages as Bedrock sent them in production)', () => {
  it('Marketplace subscription missing → model not switched on', () => {
    const e = classifyError(
      err('AccessDeniedException', 'Model access is denied due to IAM user or service role is not authorized to perform the required AWS Marketplace actions (aws-marketplace:ViewSubscriptions, aws-marketplace:Subscribe) to enable access to this model.'),
      { model: 'Claude Sonnet 4.5' },
    )
    expect(e).toMatchObject({ code: 'MODEL_ACCESS_DENIED', retryable: false })
    expect(e.title).toBe('Claude Sonnet 4.5 is not switched on yet')
  })
  it('model not offered to the account → model not switched on', () => {
    expect(classifyError(err('AccessDeniedException', 'anthropic.claude-haiku-5-5 is not available for this account.')).code).toBe('MODEL_ACCESS_DENIED')
  })
  it('budget kill switch (explicit deny) → blocked by budget, not retryable', () => {
    const e = classifyError(err('AccessDeniedException', 'User: arn:aws:sts::1:assumed-role/x is not authorized to perform: bedrock:InvokeModel with an explicit deny in an identity-based policy'))
    expect(e).toMatchObject({ code: 'MODEL_BLOCKED_BY_BUDGET', retryable: false })
  })
  it('throttling → busy, retry in a minute', () => {
    expect(classifyError(err('ThrottlingException', 'Too many requests, please wait before trying again.'))).toMatchObject({ code: 'MODEL_THROTTLED', retryAfterSec: 60 })
  })
  it('service hiccups → model unavailable, retryable', () => {
    expect(classifyError(err('ModelTimeoutException', 'Model has timed out in processing the request.')).code).toBe('MODEL_UNAVAILABLE')
    expect(classifyError(err('ServiceUnavailableException', 'Service unavailable')).code).toBe('MODEL_UNAVAILABLE')
  })
  it('unknown failure while connecting tools → tools unavailable; otherwise internal', () => {
    expect(classifyError(new Error('fetch failed'), { stage: 'tools' }).code).toBe('TOOLS_UNAVAILABLE')
    expect(classifyError(new Error('boom')).code).toBe('INTERNAL')
    expect(classifyError(undefined).code).toBe('INTERNAL')
  })
})

describe('retry times', () => {
  const at = new Date('2026-12-15T16:35:50Z')
  it('rate limit resets at the next full hour, budget at midnight UTC', () => {
    expect(secondsToNextHourUtc(at)).toBe(24 * 60 + 10)
    expect(secondsToMidnightUtc(at)).toBe(7 * 3600 + 24 * 60 + 10)
    expect(appError.rateLimited(6, at).retryAfterSec).toBe(1450)
  })
  it('recognizes the Marketplace refusal however it is spelled', () => {
    const e = Object.assign(new Error('Model access is denied due to IAM user or service role is not authorized to perform the required AWS Marketplace actions'), { name: 'AccessDeniedException' })
    expect(classifyError(e, { model: 'Claude Sonnet 4.5' }).code).toBe('MODEL_ACCESS_DENIED')
  })
})
