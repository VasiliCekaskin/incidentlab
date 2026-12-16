/**
 * pnpm learn — run the actual agent loop and MCP server with a scripted chat
 * model. The script chooses tools. Only their responses supply evidence.
 */
import type { ConverseRequest } from '../agent/bedrock'
import { runInvestigation, type AgentEvent } from '../agent/loop'
import { call, ScriptedModel } from '../agent/mock'
import { buildServerContext } from '../agent/session'
import { getModel } from '../config/models'
import { connectInProcess } from '../mcp/connect'
import { Retriever } from '../rag/retrieval'
import { parseArgs } from './args'

const usage = 'pnpm learn [--role investigator|viewer] [--retrieval bm25|none] [--query "2 to 300 characters"]'
const args = parseArgs()
if (args.help) {
  console.log(usage)
  process.exit(0)
}
const role = args.role ?? 'investigator'
const retrieval = args.retrieval ?? 'bm25'
const query = args.query ?? 'timeout acquiring connection from pool'
if (
  (role !== 'viewer' && role !== 'investigator') ||
  (retrieval !== 'bm25' && retrieval !== 'none') ||
  typeof query !== 'string' || query.length < 2 || query.length > 300
) {
  console.error(usage)
  process.exit(1)
}

const retriever = new Retriever()
const ctx = buildServerContext(
  { scenarioId: 'checkout-pool-config', role, retrieval },
  retriever,
  (event) => console.log(`  Server access check → ${event.role} ${event.allowed ? 'can' : 'cannot'} use ${event.tool}`),
)

function offers(request: ConverseRequest, name: string) {
  return request.toolConfig?.tools?.some((tool) => tool.toolSpec?.name === name)
}

// Read the actual tool results included in the next model request.
function evidence(request: ConverseRequest): string {
  return (request.messages ?? [])
    .flatMap((message) => message.content ?? [])
    .flatMap((block) => block.toolResult?.content?.map((part) => part.text) ?? [])
    .join('\n')
}

const model = new ScriptedModel([
  // Turn 1. Find a symptom and a recent deployment.
  (request) => {
    const tools = [call('query_logs', { service: 'checkout-api', min_level: 'ERROR', limit: 1 })]
    if (offers(request, 'list_changes')) tools.push(call('list_changes', { service: 'checkout-api' }))
    return tools
  },
  // Turn 2. Look up the symptom in the manual and check the actual change.
  (request) => {
    const changeId = evidence(request).match(/\bdep-[\w-]+/)?.[0]
    if (!changeId) return [diagnose(request)]
    const tools = []
    if (offers(request, 'search_runbooks')) tools.push(call('search_runbooks', { query, top_k: 1 }))
    tools.push(call('get_change_diff', { change_id: changeId }))
    return tools
  },
  // Turn 3. Read the retrieved section and the diff in the next model request.
  (request) => [diagnose(request)],
])

function diagnose(request: ConverseRequest) {
  const seen = evidence(request)
  const log = seen.match(/L-\d{4}/)?.[0]
  if (!log || !seen.includes('timeout acquiring connection from pool')) throw new Error('Expected checkout timeout missing')
  const citations = [{ id: log, why: 'Requests time out waiting for a connection.' }]
  const change = seen.match(/\bdep-[\w-]+/)?.[0]
  const confirmed = change !== undefined && seen.includes('-DB_POOL_MAX=50') && seen.includes('+DB_POOL_MAX=5')
  if (confirmed) citations.push({ id: change, why: 'The pool limit fell from 50 to 5.' })
  if (seen.includes('[RB-01#1]')) citations.push({ id: 'RB-01#1', why: 'These symptoms fit pool exhaustion.' })

  return call('submit_diagnosis', {
    summary: confirmed
      ? 'The deployment cut the pool limit from 50 to 5. Checkout requests time out waiting for connections.'
      : 'The log shows a pool timeout. A configuration change is a hypothesis. This role cannot check the diff.',
    root_cause_category: 'config_change',
    root_cause_service: 'checkout-api',
    confidence: confirmed ? 0.9 : 0.2,
    evidence: citations,
    remediation: ['Ask an operator to review the pool limit.'],
  })
}

console.log('Offline lesson · scripted model, real MCP calls and retrieval')
console.log(`Alert · ${ctx.scenario.alert.title}\n`)
const client = await connectInProcess(ctx)
try {
  const result = await runInvestigation({
    mcp: client,
    model,
    modelDef: getModel('nova-lite'), // Only the loop's limits and accounting use this profile.
    alert: ctx.scenario.alert,
    onEvent: (event) => showStep(event, query),
  })
  if (!result.diagnosis) throw new Error(result.error ?? result.stop)
  console.log('\nAgent-local submit_diagnosis · scripted example')
  console.log(result.diagnosis.summary)
  for (const item of result.diagnosis.evidence) console.log(`  ${item.id}  ${item.why}`)
} finally {
  await client.close()
}

function showStep(event: AgentEvent, searchQuery: string) {
  if (event.type === 'start') {
    console.log(`MCP tools/list · ${role}, retrieval=${retrieval}\n  ${event.tools.join(', ')}`)
    if (!event.tools.includes('search_runbooks')) {
      console.log(retrieval === 'none' ? '  Runbook search is switched off.' : '  Runbook search requires investigator access.')
    }
  }
  if (event.type === 'tool_call' && event.name !== 'submit_diagnosis') {
    console.log(`\nTurn ${event.turn} · MCP tools/call → ${event.name} ${JSON.stringify(event.input)}`)
  }
  if (event.type === 'tool_result' && event.name !== 'submit_diagnosis') {
    console.log('  The agent adds this to the next model request')
    console.log(event.preview + (event.chars > event.preview.length ? '\n  … (preview)' : ''))
    if (event.name !== 'search_runbooks') return
    const firstHit = event.preview.match(/\[([\w-]+#\d+)\]/)?.[1]
    if (firstHit) {
      console.log(`\nWhy ${firstHit} ranked first · BM25 adds up the matching words`)
      for (const match of retriever.bm25.explain(searchQuery, firstHit)) {
        console.log(`  +${match.score.toFixed(3)}  ${match.term}  (${match.occurrences} here, in ${match.sections} of ${retriever.chunks.length} sections)`)
      }
    }
  }
}
