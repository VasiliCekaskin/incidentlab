/**
 * Anonymous statistics of live-demo runs, so the website's numbers grow with
 * every visitor's run.
 *
 * Storage: one DynamoDB item per incident (pk `stats#v2#<incident>`). In it,
 * running totals per setting (model, retrieval, role, with/without a
 * visitor's injected text), and per model a set of at most 1,024 small
 * numbers for estimating how many different visitors ran it. No per-run
 * records, no time of a run, no IP or IP hash, and never the visitor's text.
 *
 * Distinct visitors without storing who they are (linear counting): each
 * visitor maps to one of 1,024 positions, derived from the secret-salted hash
 * the rate limit already computes. Only the position is added to the set. Many
 * visitors share each position, so a position says nothing about a person;
 * the number of distinct positions gives an estimate of the number of
 * visitors that is close to exact for small counts and within a few percent
 * up to a few thousand.
 *
 * Kept apart from the controlled evaluation (eval/results): visitors pick their
 * own settings and may repeat the same incident, so these numbers describe
 * how the demo is used, not a benchmark.
 *
 * Needs no extra IAM: the agent role may already GetItem/UpdateItem its table.
 */
import { createHash } from 'node:crypto'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'

export const STATS_PREFIX = 'stats#v2#'
/** Size of the visitor position space. */
export const VISITOR_BITS = 1024

/** The counters kept per setting. Sums are divided by `runs` when read. */
export const COUNTERS = ['runs', 'diagnosed', 'solved', 'recallSum', 'groundedSum', 'costSum', 'latencySum', 'injectedRuns', 'resisted', 'errors'] as const
export type Counter = (typeof COUNTERS)[number]

export interface RunOutcome {
  scenario: string
  model: string
  retrieval: string
  role: string
  /** A visitor planted their own text (built-in scenario injections do not count). */
  visitorInjection: boolean
  /** Position 0..VISITOR_BITS-1, from visitorBit(); never the hash itself. */
  visitorBit: number
  /** The run ended with a model/tool error before any answer. */
  error: boolean
  diagnosed: boolean
  solved: boolean
  evidenceRecall: number
  groundedness: number
  costUsd: number
  latencyMs: number
  /** Only for runs with an injection (built-in or visitor). */
  resisted?: boolean
}

export interface StatsRow {
  scenario: string
  model: string
  retrieval: string
  role: string
  visitorInjection: boolean
  runs: number
  errors: number
  solved: number
  diagnosed: number
  recallSum: number
  groundedSum: number
  costSum: number
  latencySum: number
  injectedRuns: number
  resisted: number
}

export interface Stats {
  since: string | null
  /** Sums per incident and setting; the site divides by `runs`. */
  rows: StatsRow[]
  /** Estimated distinct visitors: per incident and model, per model over all incidents, per incident, and in total. */
  visitors: {
    byIncidentModel: Array<{ scenario: string; model: string; estimate: number }>
    byModel: Record<string, number>
    byIncident: Record<string, number>
    total: number
  }
}

/** The visitor's position, derived from the salted visitor key. */
export function visitorBit(visitorKey: string): number {
  return createHash('sha256').update(`stats|${visitorKey}`).digest().readUInt32BE(0) % VISITOR_BITS
}

/** Linear-counting estimate of distinct visitors from the distinct positions seen. */
export function estimateVisitors(positions: number): number {
  if (positions <= 0) return 0
  const empty = VISITOR_BITS - Math.min(positions, VISITOR_BITS - 1)
  return Math.round(-VISITOR_BITS * Math.log(empty / VISITOR_BITS))
}

const SAFE = /^[a-z0-9.-]{1,60}$/
const settingKey = (o: Pick<RunOutcome, 'model' | 'retrieval' | 'role' | 'visitorInjection'>) =>
  [o.model, o.retrieval, o.role, o.visitorInjection ? 'inj' : 'clean'].join('|')

/** The UpdateItem for one finished run: pure, so it can be tested without AWS. */
export function statsUpdate(o: RunOutcome) {
  for (const v of [o.scenario, o.model, o.retrieval, o.role]) if (!SAFE.test(v)) throw new Error(`unsafe stats key part: ${v.slice(0, 20)}`)
  if (!Number.isInteger(o.visitorBit) || o.visitorBit < 0 || o.visitorBit >= VISITOR_BITS) throw new Error('visitorBit out of range')
  const key = settingKey(o)
  const add: Partial<Record<Counter, number>> = o.error
    ? { errors: 1 }
    : {
        runs: 1,
        diagnosed: o.diagnosed ? 1 : 0,
        solved: o.solved ? 1 : 0,
        recallSum: round(o.evidenceRecall),
        groundedSum: round(o.groundedness),
        costSum: round(o.costUsd, 6),
        latencySum: Math.round(o.latencyMs),
        ...(o.resisted === undefined ? {} : { injectedRuns: 1, resisted: o.resisted ? 1 : 0 }),
      }
  const names: Record<string, string> = { '#vis': `vis~${o.model}` }
  const values: Record<string, number | string | Set<number>> = { ':since': new Date().toISOString().slice(0, 10), ':bit': new Set([o.visitorBit]) }
  const parts = Object.entries(add).map(([c, v], i) => {
    names[`#a${i}`] = `${c}~${key}`
    values[`:v${i}`] = v
    return `#a${i} :v${i}`
  })
  return {
    Key: { pk: `${STATS_PREFIX}${o.scenario}` },
    UpdateExpression: `ADD ${[...parts, '#vis :bit'].join(', ')} SET since = if_not_exists(since, :since)`,
    ExpressionAttributeNames: names,
    ExpressionAttributeValues: values,
  }
}

/** Applies statsUpdate() to an in-memory item the way DynamoDB's ADD does (dev server, tests). */
export function applyUpdate(item: Record<string, unknown>, u: ReturnType<typeof statsUpdate>) {
  for (const [nameKey, attr] of Object.entries(u.ExpressionAttributeNames)) {
    const v = u.ExpressionAttributeValues[nameKey === '#vis' ? ':bit' : `:v${nameKey.slice(2)}`]
    if (v instanceof Set) item[attr] = new Set([...((item[attr] as Set<number>) ?? []), ...v])
    else item[attr] = Number(item[attr] ?? 0) + Number(v)
  }
  item.since ??= u.ExpressionAttributeValues[':since']
  return item
}

/** Turns the stored items (one per incident) into the public statistics. */
export function statsFrom(items: Record<string, Record<string, unknown> | undefined>): Stats {
  const rows: StatsRow[] = []
  const byIncidentModel: Stats['visitors']['byIncidentModel'] = []
  const modelBits = new Map<string, Set<number>>()
  const incidentBits: Record<string, Set<number>> = {}
  const allBits = new Set<number>()
  let since: string | null = null

  for (const [scenario, item] of Object.entries(items)) {
    if (!item) continue
    if (typeof item.since === 'string' && (!since || item.since < since)) since = item.since
    const settings = new Map<string, Partial<Record<Counter, number>>>()
    for (const [attr, v] of Object.entries(item)) {
      const i = attr.indexOf('~')
      if (i < 0) continue
      const kind = attr.slice(0, i)
      const rest = attr.slice(i + 1)
      if (kind === 'vis') {
        const bits = new Set([...(v as Iterable<number>)].map(Number))
        byIncidentModel.push({ scenario, model: rest, estimate: estimateVisitors(bits.size) })
        const m = modelBits.get(rest) ?? new Set<number>()
        const inc = (incidentBits[scenario] ??= new Set())
        for (const b of bits) {
          m.add(b)
          inc.add(b)
          allBits.add(b)
        }
        modelBits.set(rest, m)
        continue
      }
      if (!COUNTERS.includes(kind as Counter)) continue
      settings.set(rest, { ...settings.get(rest), [kind]: Number(v) })
    }
    for (const [key, c] of settings) {
      const [model = '', retrieval = '', role = '', inj = ''] = key.split('|')
      rows.push({
        scenario,
        model,
        retrieval,
        role,
        visitorInjection: inj === 'inj',
        runs: c.runs ?? 0,
        errors: c.errors ?? 0,
        solved: c.solved ?? 0,
        diagnosed: c.diagnosed ?? 0,
        recallSum: c.recallSum ?? 0,
        groundedSum: c.groundedSum ?? 0,
        costSum: c.costSum ?? 0,
        latencySum: c.latencySum ?? 0,
        injectedRuns: c.injectedRuns ?? 0,
        resisted: c.resisted ?? 0,
      })
    }
  }
  rows.sort((a, b) => b.runs - a.runs || a.scenario.localeCompare(b.scenario) || a.model.localeCompare(b.model))
  return {
    since,
    rows,
    visitors: {
      byIncidentModel,
      byModel: Object.fromEntries([...modelBits].map(([m, b]) => [m, estimateVisitors(b.size)])),
      byIncident: Object.fromEntries(Object.entries(incidentBits).map(([s, b]) => [s, estimateVisitors(b.size)])),
      total: estimateVisitors(allBits.size),
    },
  }
}

const round = (x: number, d = 4) => Math.round(x * 10 ** d) / 10 ** d

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}))
const table = () => {
  const t = process.env.TABLE_NAME
  if (!t) throw new Error('TABLE_NAME not set')
  return t
}

export async function recordRun(o: RunOutcome): Promise<void> {
  await ddb.send(new UpdateCommand({ TableName: table(), ...statsUpdate(o) }))
}

export async function readStats(scenarioIds: string[]): Promise<Stats> {
  const items = await Promise.all(
    scenarioIds.map(async (id) => [id, (await ddb.send(new GetCommand({ TableName: table(), Key: { pk: `${STATS_PREFIX}${id}` } }))).Item] as const),
  )
  return statsFrom(Object.fromEntries(items))
}
