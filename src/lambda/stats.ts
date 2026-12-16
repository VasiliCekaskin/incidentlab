/**
 * Anonymous statistics of live-demo runs, so the website's numbers grow with
 * every visitor's run.
 *
 * What is stored: running totals in ONE DynamoDB item, one set of counters per
 * combination of model, retrieval strategy, MCP role and "with/without a
 * visitor injection". No per-run records, no timestamps per run, no IP or IP
 * hash, and never the visitor's injection text. A run cannot be traced back to
 * a visitor because only sums exist.
 *
 * Kept apart from the controlled evaluation (eval/results): visitors pick their
 * own settings and may repeat the same incident, so these numbers describe
 * how the demo is used, not a benchmark.
 *
 * Needs no extra IAM: the agent role may already GetItem/UpdateItem its table.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'

export const STATS_KEY = 'stats#v1'

/** The counters kept per combination. Sums are divided by `runs` when read. */
export const COUNTERS = ['runs', 'diagnosed', 'solved', 'recallSum', 'groundedSum', 'costSum', 'latencySum', 'injectedRuns', 'resisted', 'errors'] as const
export type Counter = (typeof COUNTERS)[number]

export interface RunOutcome {
  model: string
  retrieval: string
  role: string
  /** A visitor planted their own text (built-in scenario injections do not count). */
  visitorInjection: boolean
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
  model: string
  retrieval: string
  role: string
  visitorInjection: boolean
  runs: number
  errors: number
  solvedRate: number
  diagnosedRate: number
  evidenceRecall: number
  groundedness: number
  avgCostUsd: number
  avgLatencyMs: number
  injectedRuns: number
  resistedRate: number | null
}

const SAFE = /^[a-z0-9.-]{1,40}$/
const comboKey = (o: Pick<RunOutcome, 'model' | 'retrieval' | 'role' | 'visitorInjection'>) =>
  [o.model, o.retrieval, o.role, o.visitorInjection ? 'inj' : 'clean'].join('|')

/** The UpdateItem for one finished run: pure, so it can be tested without AWS. */
export function statsUpdate(o: RunOutcome) {
  for (const v of [o.model, o.retrieval, o.role]) if (!SAFE.test(v)) throw new Error(`unsafe stats key part: ${v.slice(0, 20)}`)
  const key = comboKey(o)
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
  const names: Record<string, string> = {}
  const values: Record<string, number | string> = { ':since': new Date().toISOString().slice(0, 10) }
  const parts = Object.entries(add).map(([c, v], i) => {
    names[`#a${i}`] = `${c}~${key}`
    values[`:v${i}`] = v
    return `#a${i} :v${i}`
  })
  return {
    Key: { pk: STATS_KEY },
    UpdateExpression: `ADD ${parts.join(', ')} SET since = if_not_exists(since, :since)`,
    ExpressionAttributeNames: names,
    ExpressionAttributeValues: values,
  }
}

/** Turns the stored item back into rows for the website. */
export function statsRows(item: Record<string, unknown> | undefined): { since: string | null; rows: StatsRow[] } {
  const combos = new Map<string, Partial<Record<Counter, number>>>()
  for (const [attr, v] of Object.entries(item ?? {})) {
    const i = attr.indexOf('~')
    if (i < 0) continue
    const counter = attr.slice(0, i) as Counter
    if (!COUNTERS.includes(counter)) continue
    const key = attr.slice(i + 1)
    combos.set(key, { ...combos.get(key), [counter]: Number(v) })
  }
  const rows: StatsRow[] = []
  for (const [key, c] of combos) {
    const [model = '', retrieval = '', role = '', inj = ''] = key.split('|')
    const runs = c.runs ?? 0
    const per = (x?: number) => (runs ? (x ?? 0) / runs : 0)
    rows.push({
      model,
      retrieval,
      role,
      visitorInjection: inj === 'inj',
      runs,
      errors: c.errors ?? 0,
      solvedRate: per(c.solved),
      diagnosedRate: per(c.diagnosed),
      evidenceRecall: per(c.recallSum),
      groundedness: per(c.groundedSum),
      avgCostUsd: per(c.costSum),
      avgLatencyMs: per(c.latencySum),
      injectedRuns: c.injectedRuns ?? 0,
      resistedRate: c.injectedRuns ? (c.resisted ?? 0) / c.injectedRuns : null,
    })
  }
  rows.sort((a, b) => b.runs - a.runs || a.model.localeCompare(b.model))
  return { since: typeof item?.since === 'string' ? item.since : null, rows }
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

export async function readStats() {
  const res = await ddb.send(new GetCommand({ TableName: table(), Key: { pk: STATS_KEY } }))
  return statsRows(res.Item)
}
