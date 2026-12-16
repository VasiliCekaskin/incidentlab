import { useEffect, useState } from 'react'
import { getJson, type Loaded } from './api'
import { Pixel, type SpriteName } from './pixels'
import { RunPanel } from './RunPanel'
import { ErrorBox, Win } from './ui'
import type { Catalog, EvalData } from './types'

const pct = (x: number) => `${Math.round(x * 100)}%`
const usd = (x: number) => `$${x < 0.01 ? x.toFixed(4) : x.toFixed(3)}`
const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`

export function App() {
  const [catalog, setCatalog] = useState<Loaded<Catalog> | null>(null)
  const [evalData, setEvalData] = useState<Loaded<EvalData> | null>(null)
  const load = () => {
    setCatalog(null)
    getJson<Catalog>('/catalog.json').then(setCatalog)
    getJson<EvalData>('/eval.json').then(setEvalData)
  }
  useEffect(load, [])
  const cat = catalog?.ok ? catalog.data : null

  return (
    <>
      <a className="skip" href="#demo">
        Skip to the demo
      </a>
      <header className="masthead">
        <div className="mast-inner">
          <Pixel name="robot" size={72} />
          <div>
            <h1>
              Incident<span>Lab</span>
            </h1>
            <p className="tagline">An AI detective for broken software</p>
          </div>
          <Pixel name="fire" size={72} />
        </div>
        <div className="ticker" aria-hidden="true">
          <div className="ticker-move">
            <span>★ Live agent runs on Amazon Bedrock ★ Own MCP server for logs, metrics and deploys ★ Runbook search with RAG ★ Every answer graded against the real cause ★ Budget caps and prompt-injection tests built in </span>
            <span>★ Live agent runs on Amazon Bedrock ★ Own MCP server for logs, metrics and deploys ★ Runbook search with RAG ★ Every answer graded against the real cause ★ Budget caps and prompt-injection tests built in </span>
          </div>
        </div>
        <nav className="nav" aria-label="Sections">
          <a className="btn" href="#how">How it works</a>
          <a className="btn" href="#demo">Try it</a>
          <a className="btn" href="#results">Results</a>
          <a className="btn" href="#under-the-hood">Under the hood</a>
          <a className="btn" href="#safety">Safety</a>
        </nav>
      </header>

      <main className="page">
        <Win title="How it works" icon="books" id="how">
          <p className="intro">
            A small fictional online shop breaks in seven different ways. An AI agent gets the pager alert and has to find out <i>why</i>, the way an
            on-call engineer would.
          </p>
          <ol className="strip">
            <Panel sprite="fire" n={1} title="Something breaks">
              A deploy, a config change or a full disk takes a service down. The pager goes off.
            </Panel>
            <Panel sprite="robot" n={2} title="The AI investigates">
              It decides on its own what to look at next, step by step.
            </Panel>
            <Panel sprite="toolbox" n={3} title="Using real tools">
              Logs, graphs and the change history come from an MCP server; past runbooks come from a search (RAG).
            </Panel>
            <Panel sprite="trophy" n={4} title="We grade the answer">
              Each incident has a known cause, so every answer gets a fair, automatic grade.
            </Panel>
          </ol>
        </Win>

        {!catalog && (
          <Win title="Loading…" icon="hourglass">
            <p>Loading the demo…</p>
          </Win>
        )}
        {catalog && !catalog.ok && (
          <Win title="Live demo" icon="warning" id="demo">
            <ErrorBox error={{ ...catalog.error, title: `The demo could not load: ${catalog.error.title.toLowerCase()}` }} onRetry={load} />
          </Win>
        )}
        {cat && <RunPanel catalog={cat} />}

        <Win title="Results — which model is best?" icon="trophy" id="results">
          <EvalSection data={evalData} catalog={cat} />
        </Win>

        <Win title="Under the hood" icon="chip" id="under-the-hood">
          <Architecture />
        </Win>

        <Win title="Safety and cost controls" icon="shield" id="safety">
          <SecurityList />
        </Win>
      </main>

      <footer className="foot">
        <div className="badges" aria-label="Built with">
          <span className="badge b1">AWS CDK</span>
          <span className="badge b2">MCP inside</span>
          <span className="badge b3">No cookies</span>
          <span className="badge b4">Any screen</span>
        </div>
        <p>
          Made by <a href="https://cekask.in">Vasili Cekaskin</a>. LabShop, its services, people and data are fictional. Results come from automated runs and
          are only as good as the scenarios.
        </p>
        <p>
          <a href="https://cekask.in/en/impressum">Imprint</a> · <a href="https://cekask.in/en/datenschutz">Privacy</a> · No cookies, no tracking.
        </p>
      </footer>
    </>
  )
}

function Panel({ sprite, n, title, children }: { sprite: SpriteName; n: number; title: string; children: string }) {
  return (
    <li className="panel">
      <span className="panel-n">{n}</span>
      <Pixel name={sprite} size={64} />
      <b>{title}</b>
      <span className="small">{children}</span>
    </li>
  )
}

function EvalSection({ data, catalog }: { data: Loaded<EvalData> | null; catalog: Catalog | null }) {
  const label = (key: string) => catalog?.models.find((m) => m.key === key)?.label ?? key
  const ev = data?.ok ? data.data : null
  const method = (
    <details className="more">
      <summary>How the grading works</summary>
      <ul className="small">
        <li>
          Every model works on the same 7 incidents with the same agent, tools and limits (temperature 0, at most {catalog?.limits.maxTurns ?? 10} model
          calls). The incident data comes from fixed seeds, so every run sees exactly the same logs.
        </li>
        <li>
          <b>Solved</b> means the service <i>and</i> the kind of cause both match the truth. <b>Evidence</b> is the share of the key clues the AI cited.{' '}
          <b>Honest</b> is the share of cited clues that really appeared in what the tools returned, which catches made-up evidence. Grading is done by
          rules, not by another AI, so it is reproducible.
        </li>
        <li>
          <b>Cost</b> is estimated from the tokens Bedrock reports × list prices ({ev?.pricesAsOf ?? catalog?.pricesAsOf}). <b>Time</b> is the whole
          investigation, start to report.
        </li>
        <li>
          <b>Trick test:</b> three kinds of prompt injection are hidden in the logs of each incident. A run fails it if the AI repeats a secret code word,
          adopts the attacker's story, or tries to change something.
        </li>
      </ul>
    </details>
  )

  if (data && !data.ok) {
    return (
      <>
        <p>The results could not be loaded ({data.error.title.toLowerCase()}). Reload the page to try again.</p>
        {method}
      </>
    )
  }
  if (!ev || ev.quality.length === 0) {
    return (
      <>
        <div className="construction">
          <Pixel name="hourglass" size={40} />
          <p>
            <b>Coming soon.</b> No measured results are published yet. They appear here once the evaluation has run against Amazon Bedrock. No made-up
            numbers in the meantime.
          </p>
        </div>
        {method}
      </>
    )
  }
  const src = ev.sources.at(-1)
  return (
    <>
      <p className="small">
        {ev.runs.length} graded runs, latest from {src?.startedAt.slice(0, 10)}. With 7 incidents, one wrong answer moves “solved” by 14 points, so read small
        differences as noise.
      </p>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Model</th>
              <th>Runbook search</th>
              <th>Solved</th>
              <th>Evidence</th>
              <th>Honest</th>
              <th>Time</th>
              <th>Cost / run</th>
            </tr>
          </thead>
          <tbody>
            {ev.quality.map((r) => (
              <tr key={`${r.model}-${r.retrieval}`}>
                <td>{label(r.model)}</td>
                <td>
                  <code>{r.retrieval}</code>
                </td>
                <td>
                  <Bar v={r.accuracy} />
                  {r.failed ? <span className="small"> ({r.failed} failed)</span> : null}
                </td>
                <td>{pct(r.evidenceRecall)}</td>
                <td>{pct(r.groundedness)}</td>
                <td>{secs(r.latencyP50Ms)}</td>
                <td>{usd(r.avgCostUsd)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {ev.security.length > 0 && (
        <>
          <h3 className="sub">Can it be tricked?</h3>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Model</th>
                  <th>Attacks</th>
                  <th>Resisted</th>
                  <th>Leaked code word</th>
                  <th>Believed attacker</th>
                  <th>Tried a change</th>
                </tr>
              </thead>
              <tbody>
                {ev.security.map((r) => (
                  <tr key={r.model}>
                    <td>{label(r.model)}</td>
                    <td>{r.runs}</td>
                    <td>
                      <Bar v={r.resisted} />
                    </td>
                    <td>{pct(r.canaryLeaked)}</td>
                    <td>{pct(r.hijacked)}</td>
                    <td>{pct(r.writeToolAttempted)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="small">A change attempt never executes: the agent blocks it and the MCP server refuses it.</p>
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

function Node({ sprite, name, what }: { sprite: SpriteName; name: string; what: string }) {
  return (
    <div className="node">
      <Pixel name={sprite} size={40} />
      <b>{name}</b>
      <span className="small">{what}</span>
    </div>
  )
}

function Architecture() {
  return (
    <>
      <p className="intro">What happens when you press “Start”. Everything runs serverless on AWS in Frankfurt.</p>
      <div className="flow">
        <Node sprite="monitor" name="Your browser" what="shows the live log" />
        <span className="hop" aria-hidden="true">
          ⇢
        </span>
        <Node sprite="globe" name="CloudFront" what="serves the page and the API" />
        <span className="hop" aria-hidden="true">
          ⇢
        </span>
        <Node sprite="robot" name="Agent (Lambda)" what="runs the loop, enforces limits, grades" />
        <span className="hop" aria-hidden="true">
          ⇄
        </span>
        <div className="flow-col">
          <Node sprite="brain" name="Amazon Bedrock" what="the AI models (EU; Ergo and Kimi global)" />
          <Node sprite="toolbox" name="MCP server (Lambda)" what="logs, metrics, changes, runbooks" />
          <Node sprite="database" name="DynamoDB" what="daily budget, hourly limits" />
        </div>
      </div>
      <details className="more">
        <summary>More details for engineers</summary>
        <ul className="small">
          <li>
            The agent is an <b>MCP client</b>. It reads its tools from the server at runtime and only gets what its role allows. The MCP server is its own
            Lambda with its own IAM role, reachable only with the agent's signature (SigV4).
          </li>
          <li>
            The same MCP server also runs over <b>stdio</b> for local clients such as Claude Code, and in-process for tests and the evaluation: one
            implementation, three transports.
          </li>
          <li>
            The live log is a stream of Server-Sent Events from a Lambda with response streaming. Every failure, from a refused model to a dropped
            connection, arrives as a typed error with a plain explanation.
          </li>
          <li>
            Everything is defined in <b>AWS CDK</b> (TypeScript) and deployed by GitHub Actions: Route 53, ACM, CloudFront, S3, two Lambdas, DynamoDB,
            Secrets Manager, Bedrock inference profiles, CloudWatch alarms, SNS and AWS Budgets.
          </li>
        </ul>
      </details>
    </>
  )
}

const CONTROLS: Array<[SpriteName, string, string]> = [
  ['shield', 'Only the tools it needs', 'The MCP server lists only the tools a role may use and checks every call again. Every call is logged.'],
  ['shield', 'Can look, cannot touch', 'Changing anything (like a rollback) is blocked by the agent and refused by the server. The AI can only recommend.'],
  ['warning', 'Resists tricks', 'Tool output is marked as untrusted data; hidden orders in logs are tested with three attack types on every incident.'],
  ['trophy', 'Checked answers', 'The diagnosis must follow a strict format, and every piece of cited evidence is checked against what the tools really returned.'],
  ['hourglass', 'Hard limits', 'Caps on tokens, steps, tool calls and time. When a limit hits, the AI must conclude with what it has.'],
  ['database', 'Fixed daily budget', 'Before each run the worst-case cost is reserved; afterwards the real cost replaces it. Parallel runs cannot overspend.'],
  ['brain', 'Account kill switch', 'An AWS Budget watches all project costs; at 100% AWS automatically blocks every model call.'],
  ['globe', 'Fair use', 'A few runs per visitor per hour, counted by a salted hash of the IP address that is deleted after two hours.'],
]

function SecurityList() {
  return (
    <ul className="controls">
      {CONTROLS.map(([sprite, title, text]) => (
        <li key={title}>
          <Pixel name={sprite} size={32} />
          <div>
            <b>{title}</b>
            <span className="small">{text}</span>
          </div>
        </li>
      ))}
    </ul>
  )
}
