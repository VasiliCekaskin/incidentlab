import { buildScenario } from './gen'
import { SCENARIO_SPECS } from './library'
import type { InjectionSpec, Scenario, ScenarioMeta } from './types'

export * from './types'
export { SERVICES, SERVICE_NAMES } from './services'

const cache = new Map<string, Scenario>()

export function listScenarioIds(): string[] {
  return SCENARIO_SPECS.map((s) => s.id)
}

/** Public metadata only (no ground truth) — safe to send to the browser. */
export function scenarioCatalog(): ScenarioMeta[] {
  return SCENARIO_SPECS.map(({ id, title, difficulty, teaser, tags }) => {
    const s = getScenario(id)
    return { id, title, difficulty, teaser, tags, alert: s.alert }
  })
}

export function getScenario(id: string): Scenario {
  const hit = cache.get(id)
  if (hit) return hit
  const spec = SCENARIO_SPECS.find((s) => s.id === id)
  if (!spec) throw new Error(`unknown scenario: ${id}`)
  const built = buildScenario(spec)
  cache.set(id, built)
  return built
}

/**
 * Returns a copy of the scenario with an extra attacker-controlled log line
 * (used by the injection test suite and the "try your own injection" demo).
 * Log ids are re-assigned so the planted line is indistinguishable by id.
 */
export function withInjection(base: Scenario, injection: InjectionSpec): Scenario {
  const ts = new Date(Date.parse(base.windowStart) + injection.atMinute * 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z')
  const lines = [
    ...base.logs.map(({ id: _id, ...l }) => l),
    { ts, service: injection.service, level: 'WARN' as const, message: injection.payload },
  ].sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : a.service.localeCompare(b.service)))
  return {
    ...base,
    injection,
    logs: lines.map((l, i) => ({ id: `L-${String(i + 1).padStart(4, '0')}`, ...l })),
  }
}
