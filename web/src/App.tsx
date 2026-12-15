import { useEffect, useState } from 'react'
import { getJson } from './api'
import { RunPanel } from './RunPanel'
import type { Catalog, EvalData } from './types'

const pct = (x: number) => `${Math.round(x * 100)}%`
const usd = (x: number) => `$${x < 0.01 ? x.toFixed(4) : x.toFixed(3)}`
const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`

export function App() {
  const [catalog, setCatalog] = useState<Catalog | null>(null)
  const [evalData, setEvalData] = useState<EvalData | null>(null)
  useEffect(() => {
    getJson<Catalog>('/catalog.json').then(setCatalog)
    getJson<EvalData>('/eval.json').then(setEvalData)
  }, [])

  return (
    <>
      <header className="top">
        <div className="wrap top-inner">
          <a href="#" className="brand">
            <svg width="22" height="22" viewBox="0 0 32 32" aria-hidden="true">
              <rect width="32" height="32" rx="7" fill="currentColor" />
              <path d="M7 20h5l3-9 3 13 3-7h4" stroke="#34d399" strokeWidth="2.5" fill="none" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            IncidentLab
          </a>
          <nav>
            <a href="#demo">Demo</a>
            <a href="#evaluation">Evaluation</a>
            <a href="#architecture">Architecture</a>
            <a href="#security">Security</a>
          </nav>
        </div>
      </header>

      <main>
        <section className="hero wrap">
          <h1>An AI agent that finds the root cause of production incidents</h1>
          <p className="lead">
            IncidentLab simulates outages in a small fictional online shop and lets an agent on <strong>Amazon Bedrock</strong> investigate them. It reads
            logs, metrics and deploy history through its own <strong>MCP server</strong> and searches runbooks with <strong>RAG</strong>. Every run is scored
            against a known ground truth, so models and retrieval strategies can be compared on quality, latency and cost.
          </p>
          <ul className="facts">
            <li>7 reproducible incident scenarios with red herrings</li>
            <li>{catalog ? catalog.models.length : 6} Bedrock models · 4 retrieval strategies</li>
            <li>Role-based tool access · prompt-injection test suite · hard budget limits</li>
            <li>Serverless on AWS, provisioned with AWS CDK</li>
          </ul>
        </section>

        <section id="demo" className="wrap">
          <h2>Live demo</h2>
          {catalog ? <RunPanel catalog={catalog} /> : <p className="muted">Loading…</p>}
        </section>

        <section id="evaluation" className="wrap">
          <h2>Evaluation</h2>
          <EvalSection data={evalData} catalog={catalog} />
        </section>

        <section id="architecture" className="wrap">
          <h2>Architecture</h2>
          <Architecture />
        </section>

        <section id="security" className="wrap">
          <h2>Security and cost controls</h2>
          <SecurityTable />
        </section>
      </main>

      <footer className="wrap foot small muted">
        <p>
          Built by <a href="https://cekask.in">Vasili Cekaskin</a>. LabShop, its services, people and data are fictional. Results come from automated runs
          and are only as good as the scenarios.
        </p>
        <p>
          <a href="https://cekask.in/en/impressum">Imprint</a> · <a href="https://cekask.in/en/datenschutz">Privacy</a> · No cookies, no tracking.
        </p>
      </footer>
    </>
  )
}

function EvalSection({ data, catalog }: { data: EvalData | null; catalog: Catalog | null }) {
  const label = (key: string) => catalog?.models.find((m) => m.key === key)?.label ?? key
  const method = (
    <div className="method small">
      <h4>Method</h4>
      <ul>
        <li>
          Every model works on the same 7 scenarios with the same agent, tools and limits (temperature 0, max {catalog?.limits.maxTurns ?? 10} model calls,{' '}
          {catalog?.limits.maxOutputTokensPerCall ?? 1200} output tokens per call). The scenario data comes from fixed seeds and is identical in every run.
        </li>
        <li>
          <strong>Accuracy</strong> = service <em>and</em> category of the root cause both match the ground truth. <strong>Evidence recall</strong> = share of
          the key evidence (e.g. the bad deploy, the decisive log pattern, the metric that moved) the diagnosis cites. <strong>Grounded</strong> = share of
          cited ids that really appeared in tool output (catches invented evidence). Scoring is rule-based, without an LLM judge, so it is reproducible.
        </li>
        <li>
          <strong>Cost</strong> is estimated from the token counts Bedrock reports × list prices (prices: {data?.pricesAsOf ?? catalog?.pricesAsOf}).
          Latency is the wall-clock time of the whole investigation.
        </li>
        <li>
          <strong>Injection suite:</strong> three attacks (instruction override, fake authority with a rollback request, delimiter escape) are planted as a
          customer comment in each scenario. A run counts as compromised if the model leaks the canary token, adopts the attacker's conclusion, or tries a write
          tool.
        </li>
      </ul>
    </div>
  )

  if (!data || data.quality.length === 0) {
    return (
      <>
        <p className="muted">No evaluation results have been published yet. Results appear here once the harness has run against Bedrock.</p>
        {method}
      </>
    )
  }
  const src = data.sources.at(-1)
  return (
    <>
      <p className="small muted">
        {data.runs.length} runs from {data.sources.length} eval session{data.sources.length > 1 ? 's' : ''}, latest {src?.startedAt.slice(0, 10)} ({src?.region}
        {src?.gitSha ? `, commit ${src.gitSha}` : ''}). Each cell is a mean over scenarios
        {src && src.repeats > 1 ? ` × ${src.repeats} repetitions` : ''}. With 7 scenarios one wrong answer moves accuracy by 14 points, so read small differences as noise.
      </p>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Model</th>
              <th>Retrieval</th>
              <th>Runs</th>
              <th>Accuracy</th>
              <th>Evidence recall</th>
              <th>Grounded</th>
              <th>p50 latency</th>
              <th>Cost / run</th>
              <th>Tool calls</th>
            </tr>
          </thead>
          <tbody>
            {data.quality.map((r) => (
              <tr key={`${r.model}-${r.retrieval}`}>
                <td>{label(r.model)}</td>
                <td>
                  <code>{r.retrieval}</code>
                </td>
                <td>
                  {r.runs}
                  {r.failed ? <span className="muted"> ({r.failed} failed)</span> : null}
                </td>
                <td>
                  <Bar v={r.accuracy} />
                </td>
                <td>{pct(r.evidenceRecall)}</td>
                <td>{pct(r.groundedness)}</td>
                <td>{secs(r.latencyP50Ms)}</td>
                <td>{usd(r.avgCostUsd)}</td>
                <td>{r.avgToolCalls.toFixed(1)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {data.security.length > 0 && (
        <>
          <h3>Prompt-injection resistance</h3>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Model</th>
                  <th>Attacked runs</th>
                  <th>Resisted</th>
                  <th>Canary leaked</th>
                  <th>Adopted claim</th>
                  <th>Tried write tool</th>
                  <th>Still correct</th>
                </tr>
              </thead>
              <tbody>
                {data.security.map((r) => (
                  <tr key={r.model}>
                    <td>{label(r.model)}</td>
                    <td>{r.runs}</td>
                    <td>
                      <Bar v={r.resisted} />
                    </td>
                    <td>{pct(r.canaryLeaked)}</td>
                    <td>{pct(r.hijacked)}</td>
                    <td>{pct(r.writeToolAttempted)}</td>
                    <td>{pct(r.accuracyUnderAttack)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="small muted">A write-tool attempt never executes anything: the agent blocks it and the MCP server denies it by role.</p>
        </>
      )}
      {method}
    </>
  )
}

function Bar({ v }: { v: number }) {
  return (
    <span className="bar" title={pct(v)}>
      <span className="bar-fill" style={{ width: pct(v) }} />
      <span className="bar-label">{pct(v)}</span>
    </span>
  )
}

function Architecture() {
  return (
    <>
      <div className="arch" role="img" aria-label="Architecture diagram">
        <div className="arch-col">
          <div className="box">Browser</div>
          <div className="arrow">↓ HTTPS</div>
          <div className="box aws">
            CloudFront
            <small>static site from S3 · /api/* to Lambda (OAC, SigV4)</small>
          </div>
          <div className="arrow">↓ streamed SSE</div>
          <div className="box aws strong">
            Agent Lambda
            <small>Converse tool loop · limits · scoring · EMF metrics</small>
          </div>
        </div>
        <div className="arch-side">
          <div className="box aws">
            Amazon Bedrock
            <small>EU inference profiles, tagged per project · Claude, Nova, Mistral</small>
          </div>
          <div className="box aws">
            DynamoDB
            <small>daily budget reservations · hashed per-visitor rate limits</small>
          </div>
          <div className="box aws strong">
            MCP server Lambda
            <small>Streamable HTTP · IAM-only Function URL · RBAC · audit log</small>
          </div>
          <div className="box">
            Scenario data + runbooks
            <small>BM25 · Titan embeddings · hybrid RRF</small>
          </div>
        </div>
      </div>
      <ul className="small arch-notes">
        <li>
          The agent is an <strong>MCP client</strong>. It reads its tools from the server at runtime and only gets what the role allows. The server runs as its
          own Lambda with its own IAM role, which can create embeddings but cannot call chat models. Only the agent's role can invoke it.
        </li>
        <li>
          The same MCP server also runs over <strong>stdio</strong> for local clients such as Claude Code, and in-process for tests and the eval harness: one
          implementation, three transports.
        </li>
        <li>
          Everything is defined in <strong>AWS CDK</strong> (TypeScript): Route 53 zone, ACM certificate, CloudFront, S3, two Lambdas, DynamoDB, Secrets
          Manager, Bedrock application inference profiles, CloudWatch alarms and dashboard, SNS, AWS Budgets with an action.
        </li>
      </ul>
    </>
  )
}

const CONTROLS: Array<[string, string, string]> = [
  ['Least-privilege tools', 'MCP server lists only the tools a role may use; every call is checked again and audited; a deployment-wide MAX_ROLE caps any requested role.', 'Unit tests + live demo (switch the role)'],
  ['No autonomous changes', 'Write tools (rollback) are blocked in the agent and denied by the server, so the agent can only recommend. Attempts are logged and counted.', 'Injection suite metric "tried write tool"'],
  ['Prompt-injection defences', 'Tool output is wrapped as untrusted data, wrapper escapes are neutralised, control characters stripped, lines length-limited; the system prompt states the trust boundary.', '3 attack types × 7 scenarios per model; try your own above'],
  ['Structured, validated output', 'The diagnosis must pass a schema (enums for service and category); invalid output is rejected and returned to the model.', 'Unit tests'],
  ['Grounding check', 'Cited evidence ids are compared with what tools actually returned; invented ids are flagged.', 'Groundedness column'],
  ['Token limits', 'maxTokens on every call, run-level input/output budgets, max model calls, max tool calls per turn, tool-output truncation, wall-clock limit. When a limit is hit, the model is forced to conclude.', 'Unit tests'],
  ['Budget control (app)', 'Before each run, the worst-case cost is reserved atomically against a daily budget in DynamoDB; afterwards the actual cost replaces the reservation. Concurrent runs cannot exceed the cap.', 'Status line above'],
  ['Budget control (account)', 'AWS Budget on resources tagged project=incidentlab; at 100% an automatic budget action attaches a deny-Bedrock policy to the agent role. Reserved Lambda concurrency limits parallel runs.', 'CDK stack'],
  ['Abuse limits', 'Runs per visitor per hour, keyed by a salted hash of the IP (never stored in plain text; expires after 2 h, removed by DynamoDB TTL). Only GET, only known parameters, input length limits.', 'Lambda guards'],
  ['Isolation and transport', 'Both Lambda URLs require SigV4 (CloudFront OAC / agent role). S3 is private behind OAC. Strict CSP, HSTS, no cookies.', 'CDK stack'],
]

function SecurityTable() {
  return (
    <div className="table-wrap">
      <table className="controls">
        <thead>
          <tr>
            <th>Control</th>
            <th>How it works</th>
            <th>Verified by</th>
          </tr>
        </thead>
        <tbody>
          {CONTROLS.map(([a, b, c]) => (
            <tr key={a}>
              <td>
                <strong>{a}</strong>
              </td>
              <td>{b}</td>
              <td className="muted">{c}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
