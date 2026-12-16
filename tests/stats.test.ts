import { describe, expect, it } from 'vitest'
import { statsRows, statsUpdate, type RunOutcome } from '../src/lambda/stats'

const base: RunOutcome = {
  model: 'nova-lite', retrieval: 'hybrid', role: 'investigator', visitorInjection: false, error: false,
  diagnosed: true, solved: true, evidenceRecall: 0.5, groundedness: 1, costUsd: 0.0013, latencyMs: 8000,
}

/** Applies UpdateItem ADD expressions the way DynamoDB would, to an in-memory item. */
function apply(item: Record<string, unknown>, u: ReturnType<typeof statsUpdate>) {
  for (const [nameKey, attr] of Object.entries(u.ExpressionAttributeNames)) {
    const v = u.ExpressionAttributeValues[`:v${nameKey.slice(2)}`] as number
    item[attr] = Number(item[attr] ?? 0) + v
  }
  item.since ??= u.ExpressionAttributeValues[':since']
  return item
}

describe('anonymous run statistics', () => {
  it('only stores counters per combination, nothing about the visitor', () => {
    const u = statsUpdate({ ...base, visitorInjection: true, resisted: true })
    expect(u.Key).toEqual({ pk: 'stats#v1' })
    const attrs = Object.values(u.ExpressionAttributeNames)
    expect(attrs.every((a) => /^[a-zA-Z]+~nova-lite\|hybrid\|investigator\|inj$/.test(a))).toBe(true)
    expect(Object.values(u.ExpressionAttributeValues).every((v) => typeof v === 'number' || /^\d{4}-\d{2}-\d{2}$/.test(String(v)))).toBe(true)
  })

  it('refuses key parts that could inject into attribute names', () => {
    expect(() => statsUpdate({ ...base, model: 'x|y' })).toThrow()
    expect(() => statsUpdate({ ...base, role: 'a~b' })).toThrow()
  })

  it('turns the summed item back into averages per combination', () => {
    const item: Record<string, unknown> = {}
    apply(item, statsUpdate(base))
    apply(item, statsUpdate({ ...base, solved: false, evidenceRecall: 0, costUsd: 0.0027, latencyMs: 12000 }))
    apply(item, statsUpdate({ ...base, error: true }))
    apply(item, statsUpdate({ ...base, model: 'pixtral-large', visitorInjection: true, resisted: false }))
    const { since, rows } = statsRows(item)
    expect(since).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    const nova = rows.find((r) => r.model === 'nova-lite')!
    expect(nova).toMatchObject({ runs: 2, errors: 1, solvedRate: 0.5, evidenceRecall: 0.25, groundedness: 1, avgLatencyMs: 10000, resistedRate: null })
    expect(nova.avgCostUsd).toBeCloseTo(0.002)
    const px = rows.find((r) => r.model === 'pixtral-large')!
    expect(px).toMatchObject({ visitorInjection: true, runs: 1, injectedRuns: 1, resistedRate: 0 })
  })
})
