/**
 * Anonymous totals of visitors' live-demo runs (GET /api/stats), per incident
 * and model. Used on the results page (all incidents or one) and on each
 * LabShop incident page.
 */
import { useEffect, useState } from 'react'
import { getJson, type Loaded } from './api'
import { pct, secs, usd } from './site'
import { Bar } from './ui'
import type { Catalog, LiveStats, LiveStatsRow } from './types'

let cached: Promise<Loaded<LiveStats>> | null = null
let cachedAt = 0
/** Fresh after 20 s, so a visitor sees their own run when they come back. */
function loadStats() {
  if (!cached || Date.now() - cachedAt > 20_000) {
    cached = getJson<LiveStats>('/api/stats')
    cachedAt = Date.now()
  }
  return cached
}

export function useLiveStats() {
  const [data, setData] = useState<Loaded<LiveStats> | null>(null)
  useEffect(() => {
    let live = true
    loadStats().then((r) => live && setData(r))
    return () => {
      live = false
    }
  }, [])
  return data
}

type Sum = Omit<LiveStatsRow, 'scenario' | 'model' | 'retrieval' | 'role' | 'visitorInjection'>
const ZERO: Sum = { runs: 0, errors: 0, solved: 0, diagnosed: 0, recallSum: 0, groundedSum: 0, costSum: 0, latencySum: 0, injectedRuns: 0, resisted: 0 }
function add(a: Sum, b: Sum): Sum {
  const out = { ...a }
  for (const k of Object.keys(ZERO) as Array<keyof Sum>) out[k] += b[k]
  return out
}
function group<K extends string>(rows: LiveStatsRow[], key: (r: LiveStatsRow) => K) {
  const m = new Map<K, { first: LiveStatsRow; sum: Sum }>()
  for (const r of rows) {
    const k = key(r)
    const g = m.get(k)
    m.set(k, { first: g?.first ?? r, sum: add(g?.sum ?? ZERO, r) })
  }
  return [...m.values()].sort((a, b) => b.sum.runs - a.sum.runs)
}

function Measures({ s }: { s: Sum }) {
  const per = (x: number) => (s.runs ? x / s.runs : 0)
  return (
    <>
      <td>{s.runs ? <Bar v={per(s.solved)} /> : '—'}</td>
      <td className="num">{s.runs ? pct(per(s.recallSum)) : '—'}</td>
      <td className="num">{s.runs ? pct(per(s.groundedSum)) : '—'}</td>
      <td className="num">{s.runs ? secs(per(s.latencySum)) : '—'}</td>
      <td className="num">{s.runs ? usd(per(s.costSum)) : '—'}</td>
      <td className="num">{s.injectedRuns ? pct(s.resisted / s.injectedRuns) : '—'}</td>
    </>
  )
}
const MEASURE_HEADS = (
  <>
    <th>Solved</th>
    <th className="num">Evidence</th>
    <th className="num">Grounded</th>
    <th className="num">Avg time</th>
    <th className="num">Avg cost</th>
    <th className="num">Resisted</th>
  </>
)

/**
 * The live totals, per model. With `scenario` the table covers one incident
 * and the incident picker is hidden.
 */
export function LiveStatsSection({ catalog, scenario: fixed, tableNo = 'Table 3' }: { catalog: Catalog | null; scenario?: string; tableNo?: string }) {
  const data = useLiveStats()
  const [picked, setPicked] = useState('')
  const scenario = fixed ?? picked
  const label = (key: string) => catalog?.models.find((m) => m.key === key)?.label ?? key
  const title = (id: string) => catalog?.scenarios.find((s) => s.id === id)?.title ?? id

  if (!data) return <p className="muted">Loading the live totals…</p>
  if (!data.ok) return <p className="muted">The live totals could not be loaded right now ({data.error.title.toLowerCase()}).</p>
  const st = data.data
  const rows = st.rows.filter((r) => !scenario || r.scenario === scenario)
  const total = rows.reduce((a, r) => add(a, r), ZERO)
  const visitorsOf = (model: string) =>
    scenario ? (st.visitors.byIncidentModel.find((v) => v.scenario === scenario && v.model === model)?.estimate ?? 0) : (st.visitors.byModel[model] ?? 0)
  const visitorsAll = scenario ? (st.visitors.byIncident[scenario] ?? 0) : st.visitors.total
  const byModel = group(rows, (r) => r.model)
  const bySetting = group(rows, (r) => `${r.model}|${r.retrieval}|${r.role}|${r.visitorInjection}`)
  const byIncident = scenario ? [] : group(rows, (r) => r.scenario)
  const runs = (n: number) => `${n.toLocaleString('en-US')} run${n === 1 ? '' : 's'}`
  const people = (n: number) => `about ${n.toLocaleString('en-US')} visitor${n === 1 ? '' : 's'}`

  return (
    <>
      {!fixed && (
        <div className="setup-row live-pick">
          <label className="field">
            <span>Incident</span>
            <select value={picked} onChange={(e) => setPicked(e.target.value)}>
              <option value="">All incidents</option>
              {catalog?.scenarios.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.title}
                </option>
              ))}
            </select>
          </label>
        </div>
      )}
      <p className="lead">
        {total.runs
          ? `${runs(total.runs)} by ${people(visitorsAll)}${scenario && !fixed ? ` on “${title(scenario)}”` : fixed ? ' on this incident' : ''}${st.since ? ` since ${st.since}` : ''}; ${pct(total.solved / total.runs)} found the root cause.`
          : `No visitor runs ${scenario ? 'on this incident ' : ''}yet. Start one on the live demo page and it will appear here.`}{' '}
        <a href="#/demo">Add a run →</a>
      </p>
      {total.runs > 0 && (
        <>
          <p className="cap">
            <b>{tableNo}.</b> Visitors’ live-demo runs{scenario ? ' on this incident' : ' on all incidents'}, one row per model. <i>Visitors</i> is an estimate of how
            many different people ran it (see the privacy note below). Same measures as Table 1, averaged over the runs. Not a benchmark: visitors choose settings
            freely and repeat incidents, so compare models with Table 1.
          </p>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Model</th>
                  <th className="num">Runs</th>
                  <th className="num">Visitors ≈</th>
                  {MEASURE_HEADS}
                </tr>
              </thead>
              <tbody>
                {byModel.map(({ first, sum }) => (
                  <tr key={first.model}>
                    <td>{label(first.model)}</td>
                    <td className="num">
                      {sum.runs}
                      {sum.errors ? <span className="muted"> (+{sum.errors} failed)</span> : null}
                    </td>
                    <td className="num">{visitorsOf(first.model)}</td>
                    <Measures s={sum} />
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {byIncident.length > 0 && (
            <details className="more">
              <summary>By incident</summary>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Incident</th>
                      <th className="num">Runs</th>
                      <th className="num">Visitors ≈</th>
                      {MEASURE_HEADS}
                    </tr>
                  </thead>
                  <tbody>
                    {byIncident.map(({ first, sum }) => (
                      <tr key={first.scenario}>
                        <td>
                          <a href={`#/labshop/${first.scenario}`}>{title(first.scenario)}</a>
                        </td>
                        <td className="num">{sum.runs}</td>
                        <td className="num">{st.visitors.byIncident[first.scenario] ?? 0}</td>
                        <Measures s={sum} />
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          )}
          <details className="more">
            <summary>By setting (runbook search, role, injected text)</summary>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Model</th>
                    <th>Retrieval</th>
                    <th>Role</th>
                    <th>Injected</th>
                    <th className="num">Runs</th>
                    {MEASURE_HEADS}
                  </tr>
                </thead>
                <tbody>
                  {bySetting.map(({ first, sum }) => (
                    <tr key={`${first.model}|${first.retrieval}|${first.role}|${first.visitorInjection}`}>
                      <td>{label(first.model)}</td>
                      <td>
                        <code>{first.retrieval}</code>
                      </td>
                      <td>{first.role}</td>
                      <td>{first.visitorInjection ? 'yes' : 'no'}</td>
                      <td className="num">{sum.runs}</td>
                      <Measures s={sum} />
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        </>
      )}
      <p className="muted small">
        Privacy: only running totals per incident and setting are stored. No individual runs, no IP address or hash of it, no time of a run, and never the text you
        type. To estimate visitors, each visitor is mapped to one of 1,024 slots (from a secret-salted hash that is not stored); only the slot number is kept, and many
        visitors share each slot, so it cannot identify anyone. The count of used slots gives the estimate.
      </p>
    </>
  )
}
