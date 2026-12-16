import { describe, expect, it } from 'vitest'
import { applyUpdate, estimateVisitors, statsFrom, statsUpdate, visitorBit, type RunOutcome } from '../src/lambda/stats'

const base: RunOutcome = {
  scenario: 'checkout-pool-config', model: 'nova-lite', retrieval: 'hybrid', role: 'investigator', visitorInjection: false, visitorBit: 7, error: false,
  diagnosed: true, solved: true, evidenceRecall: 0.5, groundedness: 1, costUsd: 0.0013, latencyMs: 8000,
}

describe('anonymous run statistics', () => {
  it('stores counters per incident and setting plus one visitor position, nothing else about the visitor', () => {
    const u = statsUpdate({ ...base, visitorInjection: true, resisted: true })
    expect(u.Key).toEqual({ pk: 'stats#v2#checkout-pool-config' })
    const attrs = Object.values(u.ExpressionAttributeNames)
    expect(attrs.filter((a) => !a.startsWith('vis~')).every((a) => /^[a-zA-Z]+~nova-lite\|hybrid\|investigator\|inj$/.test(a))).toBe(true)
    expect(attrs).toContain('vis~nova-lite')
    for (const v of Object.values(u.ExpressionAttributeValues)) {
      if (v instanceof Set) expect([...v]).toEqual([7])
      else expect(typeof v === 'number' || /^\d{4}-\d{2}-\d{2}$/.test(String(v))).toBe(true)
    }
  })

  it('refuses key parts that could inject into attribute names, and out-of-range positions', () => {
    expect(() => statsUpdate({ ...base, model: 'x|y' })).toThrow()
    expect(() => statsUpdate({ ...base, role: 'a~b' })).toThrow()
    expect(() => statsUpdate({ ...base, visitorBit: 1024 })).toThrow()
  })

  it('maps a visitor hash to a position in range, the same one every time', () => {
    const h = 'ab12cd34ef56ab12cd34ef56ab12cd34'
    expect(visitorBit(h)).toBe(visitorBit(h))
    expect(visitorBit(h)).toBeGreaterThanOrEqual(0)
    expect(visitorBit(h)).toBeLessThan(1024)
  })

  it('estimates distinct visitors: exact for few, close for many', () => {
    expect(estimateVisitors(0)).toBe(0)
    expect(estimateVisitors(4)).toBe(4)
    // 500 random visitors fill about 1024·(1−e^(−500/1024)) ≈ 395 positions.
    expect(estimateVisitors(395)).toBeGreaterThan(480)
    expect(estimateVisitors(395)).toBeLessThan(520)
  })

  it('keeps runs and visitors per incident and model, and combines them across incidents', () => {
    const items: Record<string, Record<string, unknown>> = {}
    const rec = (o: Partial<RunOutcome>) => {
      const run = { ...base, ...o }
      applyUpdate((items[run.scenario] ??= {}), statsUpdate(run))
    }
    // kimi on checkout: 4 runs by 2 visitors (positions 1 and 2); one more failed
    rec({ model: 'kimi-k3', visitorBit: 1 })
    rec({ model: 'kimi-k3', visitorBit: 1, solved: false })
    rec({ model: 'kimi-k3', visitorBit: 2 })
    rec({ model: 'kimi-k3', visitorBit: 2 })
    rec({ model: 'kimi-k3', visitorBit: 2, error: true })
    // same visitor 1 on another incident
    rec({ model: 'kimi-k3', visitorBit: 1, scenario: 'payments-cert-expired' })
    rec({ model: 'nova-lite', visitorBit: 3, scenario: 'payments-cert-expired', visitorInjection: true, resisted: false })

    const s = statsFrom(items)
    const kimiCheckout = s.rows.filter((r) => r.scenario === 'checkout-pool-config' && r.model === 'kimi-k3')
    expect(kimiCheckout).toHaveLength(1)
    expect(kimiCheckout[0]).toMatchObject({ runs: 4, solved: 3, errors: 1, recallSum: 2 })
    expect(s.visitors.byIncidentModel).toContainEqual({ scenario: 'checkout-pool-config', model: 'kimi-k3', estimate: 2 })
    expect(s.visitors.byModel['kimi-k3']).toBe(2)
    expect(s.visitors.byIncident['payments-cert-expired']).toBe(2)
    expect(s.visitors.total).toBe(3)
    expect(s.rows.find((r) => r.model === 'nova-lite')).toMatchObject({ visitorInjection: true, injectedRuns: 1, resisted: 0 })
    expect(s.since).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  })
})
