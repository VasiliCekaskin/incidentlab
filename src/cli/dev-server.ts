/**
 * Local stand-in for the agent Lambda (no budget/rate-limit tables): runs the
 * MCP server in-process and calls Bedrock with your local AWS credentials.
 *   AWS_REGION=eu-central-1 pnpm dev:api   (+ pnpm web:dev in a second terminal)
 */
import { createServer } from 'node:http'
import { runInvestigation } from '../agent/loop'
import { chatModelFor } from '../agent/factory'
import { TitanEmbedder } from '../agent/bedrock'
import { buildServerContext } from '../agent/session'
import { connectInProcess } from '../mcp/connect'
import { Retriever } from '../rag/retrieval'
import { scoreRun } from '../eval/score'
import { DEMO_DEFAULTS, LIMITS } from '../config/limits'

const retriever = new Retriever(new TitanEmbedder())
let spent = 0

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost')
  if (url.pathname === '/api/status') {
    res.writeHead(200, { 'content-type': 'application/json' })
    return res.end(JSON.stringify({ day: 'local', spentUsd: spent, runs: 0, dailyBudgetUsd: DEMO_DEFAULTS.dailyBudgetUsd, runsPerHour: DEMO_DEFAULTS.runsPerIpPerHour, available: true }))
  }
  if (url.pathname !== '/api/run') return res.writeHead(404).end()
  const q = Object.fromEntries(url.searchParams)
  let ctx
  try {
    ctx = buildServerContext({ scenarioId: q.scenario ?? '', role: q.role ?? 'investigator', retrieval: q.retrieval ?? 'bm25', visitorInjection: q.inject, exposeDeniedTools: true, maxRole: 'investigator' }, retriever)
    chatModelFor(q.model ?? '')
  } catch (e) {
    res.writeHead(400, { 'content-type': 'application/json' })
    return res.end(JSON.stringify({ error: (e as Error).message }))
  }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
  const send = (type: string, data: unknown) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`)
  const abort = new AbortController()
  req.on('close', () => abort.abort())
  const timer = setTimeout(() => abort.abort(), LIMITS.maxRunMs)
  try {
    const { def, model } = chatModelFor(q.model!)
    const mcp = await connectInProcess(ctx)
    send('meta', { local: true })
    const run = await runInvestigation({ model, modelDef: def, mcp, alert: ctx.scenario.alert, signal: abort.signal, onEvent: (e) => send(e.type, e) })
    spent += run.costUsd
    const t = ctx.scenario.truth
    send('result', { ...run, transcriptText: undefined, seenIds: undefined, toolCalls: undefined, guards: undefined, score: scoreRun(ctx.scenario, run), truth: { category: t.category, service: t.service, summary: t.summary, keyEvidence: t.keyEvidence.map((k) => k.label) } })
    if (run.error) console.error(run.error)
  } catch (e) {
    console.error(e)
    send('fatal', { error: (e as Error).message })
  } finally {
    clearTimeout(timer)
    send('end', {})
    res.end()
  }
}).listen(8787, () => console.log('dev API on http://localhost:8787 (Bedrock with your local AWS credentials)'))
