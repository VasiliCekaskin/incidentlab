/**
 * LabShop explorer: the fictional shop, each incident as a browsable case
 * file (changes, metrics, logs, solution) and the runbook library. Every
 * evidence id the agent can cite has a stable link here.
 */
import { Fragment, useEffect, useMemo, useState, type ReactNode } from 'react'
import { getJson, type Loaded } from './api'
import { LiveStatsSection } from './livestats'
import type { Catalog } from './types'

// ── data shapes (written by src/eval/publish.ts) ──
interface Service { name: string; description: string; owner: string; dependsOn: string[] }
interface RunbookChunk { id: string; heading: string; text: string }
interface Runbook { id: string; title: string; kind: string; chunks: RunbookChunk[] }
interface ShopIndex { services: Service[]; runbooks: Runbook[] }
interface LogLine { id: string; ts: string; service: string; level: 'DEBUG' | 'INFO' | 'WARN' | 'ERROR'; message: string }
interface Metric { service: string; name: string; unit: string; points: Array<[string, number]> }
interface Change { id: string; kind: 'deploy' | 'config' | 'flag'; service: string; ts: string; author: string; summary: string; version?: string; diff: string }
type KeyEvidence = { kind: 'change'; id: string; label: string } | { kind: 'log'; service: string; pattern: string; label: string } | { kind: 'metric'; service: string; metric: string; label: string }
interface Incident {
  id: string
  title: string
  difficulty: string
  teaser: string
  tags: string[]
  alert: { title: string; service: string; firedAt: string; description: string }
  windowStart: string
  windowEnd: string
  logs: LogLine[]
  metrics: Metric[]
  changes: Change[]
  truth: { category: string; service: string; summary: string; keyEvidence: KeyEvidence[] }
  hasBuiltInInjection: boolean
}

let indexPromise: Promise<Loaded<ShopIndex>> | null = null
const loadIndex = () => (indexPromise ??= getJson<ShopIndex>('/labshop/index.json'))
const incidentCache = new Map<string, Promise<Loaded<Incident>>>()
const loadIncident = (id: string) => {
  if (!incidentCache.has(id)) incidentCache.set(id, getJson<Incident>(`/labshop/${encodeURIComponent(id)}.json`))
  return incidentCache.get(id)!
}

function useLoaded<T>(fn: () => Promise<Loaded<T>>, key: string): Loaded<T> | null {
  const [v, setV] = useState<Loaded<T> | null>(null)
  useEffect(() => {
    let live = true
    setV(null)
    fn().then((r) => live && setV(r))
    return () => {
      live = false
    }
  }, [key])
  return v
}

const hhmm = (iso: string) => iso.slice(11, 16)
const minutesBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 60_000)
const relToAlert = (ts: string, alertAt: string) => {
  const m = minutesBetween(alertAt, ts)
  if (Math.abs(m) >= 120) return `${m < 0 ? '' : '+'}${(m / 60).toFixed(0)} h`
  return m === 0 ? 'at alert' : `${m > 0 ? '+' : '−'}${Math.abs(m)} min`
}

// ── evidence ids: one place that knows how to link them ──

/** The four kinds of id the agent can cite, as the tools print them. */
export const EVIDENCE_RE = /\bL-\d{4}\b|\b(?:dep|cfg|flag)-[a-z0-9-]+\b|\bM:[a-z0-9-]+\/[a-z0-9_]+\b|\b(?:RB|PM|POL|REF)-[0-9A-Z-]+#\d+\b/g

/**
 * Where an evidence id lives on this site. Log ids are only stable for the
 * unmodified incident: a visitor's injected line shifts the numbering, so
 * those links are left out.
 */
export function evidenceHref(id: string, scenario: string, logsStable = true): string | null {
  const rb = id.match(/^((?:RB|PM|POL|REF)-[0-9A-Z-]+)#(\d+)$/)
  if (rb) return `#/runbooks/${rb[1]}/${rb[2]}`
  if (/^L-\d{4}$/.test(id)) return logsStable ? `#/labshop/${scenario}/${id}` : null
  if (/^(?:dep|cfg|flag)-/.test(id) || id.startsWith('M:')) return `#/labshop/${scenario}/${id}`
  return null
}

/** Text with every evidence id turned into a link. */
export function Linkified({ text, scenario, logsStable = true }: { text: string; scenario: string; logsStable?: boolean }) {
  const out: ReactNode[] = []
  let last = 0
  for (const m of text.matchAll(EVIDENCE_RE)) {
    const href = evidenceHref(m[0], scenario, logsStable)
    if (!href) continue
    out.push(text.slice(last, m.index), <a key={m.index} className="ev" href={href}>{m[0]}</a>)
    last = m.index! + m[0].length
  }
  out.push(text.slice(last))
  return <>{out}</>
}

function Cap({ n, children }: { n: string; children: ReactNode }) {
  return (
    <p className="cap">
      <b>{n}.</b> {children}
    </p>
  )
}

// ── #/labshop ──

export function LabShopHome({ catalog }: { catalog: Catalog | null }) {
  const idx = useLoaded(loadIndex, 'index')
  const shop = idx?.ok ? idx.data : null
  return (
    <>
      <h2 className="sub sub-first">The services</h2>
      <p className="lead">
        LabShop is a small online shop: eight services, a cache and a database, run by seven teams, plus three outside providers. Each incident is generated from a fixed
        seed, so every visitor and every evaluation run sees exactly the same logs, metrics and changes.
      </p>
      {!shop && <p className="muted">Loading…</p>}
      {shop && (
        <>
          <ShopMap services={shop.services} />
          <details className="more">
            <summary>All services as a table</summary>
            <Cap n="Table 1">Every service in the shop: what it does, which team owns it, and what it calls.</Cap>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Service</th>
                    <th>What it does</th>
                    <th>Owner</th>
                    <th>Calls</th>
                  </tr>
                </thead>
                <tbody>
                  {shop.services.map((s) => (
                    <tr key={s.name}>
                      <td>
                        <code>{s.name}</code>
                      </td>
                      <td>{s.description}</td>
                      <td>{s.owner}</td>
                      <td>{s.dependsOn.length ? s.dependsOn.map((d) => <code key={d}>{d}</code>).reduce<ReactNode[]>((a, c, i) => (i ? [...a, ' ', c] : [c]), []) : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        </>
      )}

      <h2 className="sub">The incidents</h2>
      <p className="lead">Open an incident to browse everything the agent could see: what was deployed, the metrics, every log line, and the solution.</p>
      <ol className="incident-list">
        {catalog?.scenarios.map((s) => (
          <li key={s.id}>
            <a href={`#/labshop/${s.id}`}>{s.title}</a> <span className={`diff diff-${s.difficulty}`}>{s.difficulty}</span>
            <span className="muted">{s.teaser}</span>
          </li>
        ))}
      </ol>

      <h2 className="sub">The runbook library</h2>
      <p className="lead">
        The documents the agent can search with <code>search_runbooks</code> (the RAG part of the project): runbooks, past postmortems, a policy and a reference page.{' '}
        <a href="#/runbooks">Open the library →</a>
      </p>
    </>
  )
}

// ── #/labshop/<incident>[/<evidence id>] ──

const LEVELS = ['DEBUG', 'INFO', 'WARN', 'ERROR'] as const

export function IncidentFile({ id, focus, catalog }: { id: string; focus: string; catalog: Catalog | null }) {
  const res = useLoaded(() => loadIncident(id), id)
  if (!res) return <p className="muted">Loading the incident…</p>
  if (!res.ok) return <p>This incident could not be loaded ({res.error.title.toLowerCase()}).</p>
  return <IncidentView inc={res.data} focus={focus} catalog={catalog} />
}

function IncidentView({ inc, focus, catalog }: { inc: Incident; focus: string; catalog: Catalog | null }) {
  const [svc, setSvc] = useState('')
  const [minLevel, setMinLevel] = useState<(typeof LEVELS)[number]>('INFO')
  const [q, setQ] = useState('')
  const [openDiffs, setOpenDiffs] = useState<Set<string>>(new Set())
  const services = useMemo(() => [...new Set(inc.logs.map((l) => l.service))].sort(), [inc])
  const alertAt = inc.alert.firedAt

  // A deep link (#/labshop/<id>/<evidence>) shows and highlights the item.
  useEffect(() => {
    if (!focus) return
    if (focus.startsWith('L-')) {
      setSvc('')
      setMinLevel('DEBUG')
      setQ('')
    }
    if (/^(dep|cfg|flag)-/.test(focus)) setOpenDiffs((s) => new Set(s).add(focus))
    const t = setTimeout(() => {
      const el = document.getElementById(domId(focus))
      el?.scrollIntoView({ block: 'center' })
    }, 50)
    return () => clearTimeout(t)
  }, [focus, inc.id])

  const levelIdx = LEVELS.indexOf(minLevel)
  const needle = q.trim().toLowerCase()
  const logs = inc.logs.filter((l) => (!svc || l.service === svc) && LEVELS.indexOf(l.level) >= levelIdx && (!needle || l.message.toLowerCase().includes(needle) || l.id.toLowerCase() === needle))
  const changes = [...inc.changes].sort((a, b) => (a.ts < b.ts ? -1 : 1))
  const byService = services.map((s) => [s, inc.metrics.filter((m) => m.service === s)] as const).filter(([, ms]) => ms.length)

  return (
    <>
      <div className="incident-head">
        <p className="alert-line">
          <span className="firing">Alert</span> <b>{inc.alert.title}</b> on <code>{inc.alert.service}</code> at {hhmm(alertAt)} UTC. {inc.alert.description}
        </p>
        <p className="muted small">
          Window {inc.windowStart.slice(0, 10)}, {hhmm(inc.windowStart)}–{hhmm(inc.windowEnd)} UTC · {inc.logs.length} log lines · {inc.metrics.length} metric series ·{' '}
          {inc.changes.length} changes · difficulty {inc.difficulty} · {inc.tags.join(', ')}
          {inc.hasBuiltInInjection ? ' · contains a hostile log line (prompt injection)' : ''}
        </p>
        <nav className="toc-inline" aria-label="On this page">
          <a href={`#/labshop/${inc.id}/changes`}>1 Changes</a>
          <a href={`#/labshop/${inc.id}/metrics`}>2 Metrics</a>
          <a href={`#/labshop/${inc.id}/logs`}>3 Logs</a>
          <a href={`#/labshop/${inc.id}/solution`}>4 Solution</a>
          <a href={`#/labshop/${inc.id}/live`}>5 Visitors’ runs</a>
        </nav>
      </div>

      <h2 className="sub" id={domId('changes')}>
        1. What changed
      </h2>
      <Cap n="Table 1">
        Every deploy, config push and feature-flag change, oldest first, like a commit history. <i>When</i> is relative to the alert. Click a row to see the exact
        diff. The agent reads this with <code>list_changes</code> and <code>get_change_diff</code> and cites changes by their ID.
      </Cap>
      <div className="table-wrap">
        <table className="changes">
          <thead>
            <tr>
              <th>When</th>
              <th>ID</th>
              <th>Kind</th>
              <th>Service</th>
              <th>Author</th>
              <th>Summary</th>
            </tr>
          </thead>
          <tbody>
            {changes.map((c) => {
              const open = openDiffs.has(c.id)
              const toggle = () =>
                setOpenDiffs((s) => {
                  const n = new Set(s)
                  if (n.has(c.id)) n.delete(c.id)
                  else n.add(c.id)
                  return n
                })
              return (
                <Fragment key={c.id}>
                  <tr id={domId(c.id)} className={`clickable ${focus === c.id ? 'focused' : ''}`} onClick={toggle}>
                    <td className="nowrap">
                      {relToAlert(c.ts, alertAt)}
                      <span className="muted small"> · {hhmm(c.ts)}</span>
                    </td>
                    <td>
                      <code>{c.id}</code>
                    </td>
                    <td>{c.kind}</td>
                    <td>
                      <code>{c.service}</code>
                      {c.version ? <span className="muted"> {c.version}</span> : null}
                    </td>
                    <td>{c.author}</td>
                    <td>
                      <button className="linkish" aria-expanded={open}>
                        {open ? '▾' : '▸'} {c.summary}
                      </button>
                    </td>
                  </tr>
                  {open && (
                    <tr className="diff-row">
                      <td colSpan={6}>
                        <Diff text={c.diff} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              )
            })}
          </tbody>
        </table>
      </div>

      <h2 className="sub" id={domId('metrics')}>
        2. Metrics
      </h2>
      <Cap n="Figure 1">
        One small chart per metric, per minute over the two-hour window, each starting at zero. The red line marks the alert, dashed lines mark changes to that service. The agent reads these
        with <code>get_metrics</code> and cites them as <code>M:service/metric</code>.
      </Cap>
      <div className="metrics">
        {byService.map(([s, ms]) => (
          <div key={s} className="metric-group">
            <h3>
              <code>{s}</code>
            </h3>
            <div className="metric-grid">
              {ms.map((m) => (
                <Chart key={m.name} m={m} inc={inc} focused={focus === `M:${m.service}/${m.name}`} />
              ))}
            </div>
          </div>
        ))}
      </div>

      <h2 className="sub" id={domId('logs')}>
        3. Logs
      </h2>
      <Cap n="Table 2">
        Every log line in the window. Filter by service, level or text. The agent reads these with <code>query_logs</code> and cites single lines by their ID (for
        example <code>L-0412</code>).
      </Cap>
      <div className="log-filters">
        <label className="field">
          <span>Service</span>
          <select value={svc} onChange={(e) => setSvc(e.target.value)}>
            <option value="">all services</option>
            {services.map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Level at least</span>
          <select value={minLevel} onChange={(e) => setMinLevel(e.target.value as (typeof LEVELS)[number])}>
            {LEVELS.map((l) => (
              <option key={l}>{l}</option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Contains</span>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="e.g. timeout" />
        </label>
        <span className="muted small">
          {logs.length} of {inc.logs.length} lines
        </span>
      </div>
      <div className="logbox">
        <table className="logs">
          <tbody>
            {logs.map((l) => (
              <tr key={l.id} id={domId(l.id)} className={`lv-${l.level} ${focus === l.id ? 'focused' : ''}`}>
                <td className="nowrap">{l.id}</td>
                <td className="nowrap">{l.ts.slice(11, 19)}</td>
                <td className="nowrap">{l.service}</td>
                <td className="nowrap lv">{l.level}</td>
                <td>{l.message}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <h2 className="sub" id={domId('solution')}>
        4. Solution
      </h2>
      <details className="spoiler" open={focus === 'solution'}>
        <summary>Show the real cause and the key evidence</summary>
        <p>
          <b>Cause:</b> <code>{inc.truth.service}</code> · {inc.truth.category.replace(/_/g, ' ')}
        </p>
        <p>{inc.truth.summary}</p>
        <Cap n="Table 3">
          The key evidence. A diagnosis scores on <i>evidence</i> for each of these it cites. A log item counts if the cited line is from that service and contains the
          text shown; a change or metric counts if its ID is cited.
        </Cap>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Evidence</th>
                <th>Counts when the diagnosis cites</th>
              </tr>
            </thead>
            <tbody>
              {inc.truth.keyEvidence.map((k) => (
                <tr key={k.label}>
                  <td>{k.label}</td>
                  <td>
                    {k.kind === 'change' && <a className="ev" href={`#/labshop/${inc.id}/${k.id}`}>{k.id}</a>}
                    {k.kind === 'metric' && (
                      <a className="ev" href={`#/labshop/${inc.id}/M:${k.service}/${k.metric}`}>
                        M:{k.service}/{k.metric}
                      </a>
                    )}
                    {k.kind === 'log' && (
                      <>
                        a log line from <code>{k.service}</code> containing “{k.pattern}”{' '}
                        <button
                          className="linkish"
                          onClick={() => {
                            setSvc(k.service)
                            setMinLevel('DEBUG')
                            setQ(k.pattern)
                            document.getElementById(domId('logs'))?.scrollIntoView()
                          }}
                        >
                          show these lines
                        </button>
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>

      <h2 className="sub" id={domId('live')}>
        5. How the agent did here, in visitors’ runs
      </h2>
      <LiveStatsSection catalog={catalog} scenario={inc.id} tableNo="Table 4" />
    </>
  )
}

const domId = (s: string) => 'x-' + s.replace(/[^a-zA-Z0-9-]/g, '_')

function Diff({ text }: { text: string }) {
  return (
    <pre className="diff">
      {text.split('\n').map((line, i) => (
        <span key={i} className={line.startsWith('+') && !line.startsWith('+++') ? 'add' : line.startsWith('-') && !line.startsWith('---') ? 'del' : ''}>
          {line}
          {'\n'}
        </span>
      ))}
    </pre>
  )
}

function Chart({ m, inc, focused }: { m: Metric; inc: Incident; focused: boolean }) {
  const W = 240
  const H = 64
  const t0 = Date.parse(inc.windowStart)
  const span = Date.parse(inc.windowEnd) - t0 || 1
  const vals = m.points.map((p) => p[1])
  const lo = Math.min(...vals)
  const hi = Math.max(...vals)
  // The axis starts at zero so normal noise stays small and real shifts stand out.
  const top = Math.max(hi, 0) * 1.1 || 1
  const bottom = Math.min(lo, 0)
  const x = (ts: string) => ((Date.parse(ts) - t0) / span) * W
  const y = (v: number) => H - 2 - ((v - bottom) / (top - bottom)) * (H - 4)
  const path = m.points.map((p, i) => `${i ? 'L' : 'M'}${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`).join('')
  const marks = inc.changes.filter((c) => c.service === m.service && c.ts >= inc.windowStart && c.ts <= inc.windowEnd)
  const fmt = (v: number) => (Math.abs(v) >= 100 ? Math.round(v).toLocaleString('en-US') : v.toFixed(v < 1 ? 3 : 1))
  return (
    <figure id={domId(`M:${m.service}/${m.name}`)} className={`chart ${focused ? 'focused' : ''}`}>
      <figcaption>
        <code>
          {m.name}
        </code>{' '}
        <span className="muted small">
          {m.unit} · {fmt(lo)}–{fmt(hi)}
        </span>
      </figcaption>
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" role="img" aria-label={`${m.service} ${m.name} from ${fmt(lo)} to ${fmt(hi)} ${m.unit}`}>
        {marks.map((c) => (
          <line key={c.id} x1={x(c.ts)} x2={x(c.ts)} y1={0} y2={H} className="mk-change">
            <title>
              {c.id}: {c.summary}
            </title>
          </line>
        ))}
        <line x1={x(inc.alert.firedAt)} x2={x(inc.alert.firedAt)} y1={0} y2={H} className="mk-alert" />
        <path d={path} className="series" />
      </svg>
    </figure>
  )
}

// ── #/runbooks[/<doc>[/<section>]] ──

export function RunbookLibrary({ doc, section }: { doc: string; section: string }) {
  const idx = useLoaded(loadIndex, 'index')
  const books = idx?.ok ? idx.data.runbooks : []
  const current = books.find((b) => b.id === doc) ?? books[0]
  const focusId = current && section ? `${current.id}#${section}` : ''
  useEffect(() => {
    if (!focusId) return
    const t = setTimeout(() => document.getElementById(domId(focusId))?.scrollIntoView({ block: 'center' }), 50)
    return () => clearTimeout(t)
  }, [focusId])
  if (!idx) return <p className="muted">Loading the library…</p>
  if (!idx.ok) return <p>The library could not be loaded.</p>
  return (
    <div className="library">
      <nav className="library-nav" aria-label="Documents">
        {books.map((b) => (
          <a key={b.id} href={`#/runbooks/${b.id}`} aria-current={b.id === current?.id ? 'page' : undefined}>
            <code>{b.id}</code> {b.title.replace(/^(Runbook|Postmortem|Policy|Reference): /, '')}
          </a>
        ))}
      </nav>
      {current && (
        <article className="library-doc">
          <p className="kicker">
            {current.kind} · {current.id}
          </p>
          <h2>{current.title}</h2>
          {current.chunks.map((c) => (
            <section key={c.id} id={domId(c.id)} className={`chunk ${focusId === c.id ? 'focused' : ''}`}>
              <h3>
                {c.heading} <code className="chunk-id">{c.id}</code>
              </h3>
              {c.text.split(/\n+/).map((p, i) => (
                <p key={i}>{p}</p>
              ))}
            </section>
          ))}
        </article>
      )}
    </div>
  )
}

// ── the shop map: services, who owns them, who calls whom ──

/** Hand-placed layout: requests flow from left (customers) to right (data and outside providers). */
const MAP_POS: Record<string, [number, number]> = {
  'web-frontend': [150, 196],
  'catalog-svc': [345, 70],
  'search-svc': [345, 196],
  'checkout-api': [345, 322],
  'redis-cache': [545, 20],
  'inventory-svc': [545, 140],
  'payments-gateway': [545, 252],
  'address-svc': [545, 352],
  'notification-worker': [545, 452],
  'postgres-main': [750, 140],
  'external:psp': [750, 252],
  'external:geocoding': [750, 352],
  'external:smtp': [750, 452],
}
const EXTERNAL: Record<string, string> = {
  'external:psp': 'Payment provider',
  'external:geocoding': 'Geocoding API',
  'external:smtp': 'E-mail (SMTP)',
}
const TEAM_COLORS = ['#1f4e79', '#8a5a00', '#2f6b3a', '#7a2e5e', '#5b4b8a', '#a23b2a', '#4a5a66']
const BW = 172
const BH = 56

function ShopMap({ services }: { services: Service[] }) {
  const [sel, setSel] = useState<string | null>(null)
  if (!services.every((s) => MAP_POS[s.name])) return null // a fork with other services keeps the table only
  const teams = [...new Set(services.map((s) => s.owner))]
  const color = (team: string) => TEAM_COLORS[teams.indexOf(team) % TEAM_COLORS.length]!
  const byName = new Map(services.map((s) => [s.name, s]))
  const edges = services.flatMap((s) => s.dependsOn.filter((d) => MAP_POS[d]).map((d) => [s.name, d] as const))
  const selected = sel ? byName.get(sel) : undefined
  const calledBy = sel ? services.filter((s) => s.dependsOn.includes(sel)).map((s) => s.name) : []
  const lit = (a: string, b: string) => !sel || a === sel || b === sel
  const nodes = [...services.map((s) => s.name), ...Object.keys(EXTERNAL)]

  return (
    <figure className="shopmap">
      <div className="shopmap-scroll">
        <svg viewBox="0 0 930 540" role="img" aria-label="Map of LabShop's services, the teams that own them and which service calls which">
          <defs>
            <marker id="arr" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M0,0 L8,4 L0,8 z" fill="currentColor" />
            </marker>
          </defs>
          {/* customers */}
          <g className="sm-people" transform="translate(18,200)">
            <circle cx="22" cy="10" r="9" />
            <path d="M6,44 q16,-28 32,0" />
            <circle cx="52" cy="14" r="7" />
            <path d="M40,44 q12,-22 24,0" />
            <text x="34" y="64" textAnchor="middle">Customers</text>
          </g>
          <path className="sm-edge" d={`M86,224 L${150 - 4},224`} markerEnd="url(#arr)" />

          {edges.map(([a, b]) => {
            const [ax, ay] = MAP_POS[a]!
            const [bx, by] = MAP_POS[b]!
            const x1 = ax + BW
            const y1 = ay + BH / 2
            const x2 = bx - 4
            const y2 = by + BH / 2
            const mx = (x1 + x2) / 2
            return <path key={a + b} className={`sm-edge ${sel && lit(a, b) ? 'on' : ''} ${lit(a, b) ? '' : 'dim'}`} d={`M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}`} markerEnd="url(#arr)" />
          })}

          {nodes.map((name) => {
            const [x, y] = MAP_POS[name]!
            const svc = byName.get(name)
            const ext = !svc
            const dim = sel && name !== sel && !calledBy.includes(name) && !selected?.dependsOn.includes(name)
            return (
              <g
                key={name}
                className={`sm-node ${ext ? 'ext' : ''} ${sel === name ? 'sel' : ''} ${dim ? 'dim' : ''}`}
                transform={`translate(${x},${y})`}
                onClick={() => svc && setSel(sel === name ? null : name)}
                tabIndex={svc ? 0 : undefined}
                role={svc ? 'button' : undefined}
                aria-label={svc ? `${name}, owned by ${svc.owner}` : EXTERNAL[name]}
                onKeyDown={(e) => svc && (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), setSel(sel === name ? null : name))}
              >
                <title>{svc ? svc.description : `${EXTERNAL[name]}: outside the shop, nobody here can change it`}</title>
                <rect className="sm-box" width={BW} height={BH} rx="6" />
                {svc && <rect width="6" height={BH} rx="3" fill={color(svc.owner)} />}
                <text x="16" y="23" className="sm-name">
                  {ext ? EXTERNAL[name] : name}
                </text>
                <text x="16" y="42" className="sm-team" fill={svc ? color(svc.owner) : undefined}>
                  {svc ? svc.owner.replace(/^team-/, 'team ') : 'outside provider'}
                </text>
              </g>
            )
          })}
          <text x="545" y="528" className="sm-note">notification-worker reads its own queue</text>
        </svg>
      </div>
      <div className="sm-legend" aria-label="Teams">
        {teams.map((t) => (
          <span key={t}>
            <i style={{ background: color(t) }} /> {t.replace(/^team-/, '')}{' '}
            <span className="muted">({services.filter((s) => s.owner === t).length})</span>
          </span>
        ))}
        <span>
          <i className="ext" /> outside provider
        </span>
      </div>
      <figcaption className="cap">
        <b>Figure 1.</b> The shop at a glance. Each box is a service, coloured by the team that owns it; an arrow means “calls”. Requests flow from left to right, so a
        failure on the right shows up as errors further left, which is why an alert often fires somewhere other than the cause. Click a service to see what it does.
      </figcaption>
      <div className="sm-detail" aria-live="polite">
        {selected ? (
          <>
            <p>
              <code>{selected.name}</code> · owned by <b style={{ color: color(selected.owner) }}>{selected.owner}</b>
            </p>
            <p>{selected.description}</p>
            <p className="muted small">
              Calls: {selected.dependsOn.length ? selected.dependsOn.map((d) => EXTERNAL[d] ?? d).join(', ') : 'nothing'} · Called by:{' '}
              {calledBy.length ? calledBy.join(', ') : selected.name === 'web-frontend' ? 'customers' : 'nobody in the shop'}
            </p>
          </>
        ) : (
          <p className="muted">Click a service in the map to see what it does, who owns it and what depends on it.</p>
        )}
      </div>
    </figure>
  )
}
