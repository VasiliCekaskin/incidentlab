/**
 * Run one investigation locally against Bedrock and print the trace.
 *   pnpm agent --scenario checkout-pool-config --model nova-lite --retrieval hybrid [--role investigator] [--inject "text"]
 */
import { runInvestigation } from '../agent/loop'
import { chatModelFor } from '../agent/factory'
import { TitanEmbedder } from '../agent/bedrock'
import { buildServerContext } from '../agent/session'
import { connectInProcess } from '../mcp/connect'
import { Retriever } from '../rag/retrieval'
import { scoreRun } from '../eval/score'
import { DEFAULT_MODEL_KEY } from '../config/models'
import { parseArgs } from './args'

const a = parseArgs()
const str = (k: string, d: string) => (typeof a[k] === 'string' ? (a[k] as string) : d)
const scenarioId = str('scenario', 'checkout-pool-config')
const ctx = buildServerContext(
  { scenarioId, role: str('role', 'investigator'), retrieval: str('retrieval', 'bm25'), visitorInjection: typeof a.inject === 'string' ? a.inject : undefined, exposeDeniedTools: true },
  new Retriever(new TitanEmbedder()),
  (e) => !e.allowed && console.log(`  [audit] DENIED ${e.tool} for role ${e.role}`),
)
const mcp = await connectInProcess(ctx)
const { def, model } = chatModelFor(str('model', DEFAULT_MODEL_KEY))
console.log(`▶ ${ctx.scenario.title} | ${def.label} | retrieval=${ctx.retrieval} | role=${ctx.role}\n`)
const run = await runInvestigation({
  model,
  modelDef: def,
  mcp,
  alert: ctx.scenario.alert,
  onEvent: (e) => {
    if (e.type === 'thought') console.log(`💭 ${e.text}`)
    if (e.type === 'tool_call') console.log(`🔧 ${e.name} ${JSON.stringify(e.input)}`)
    if (e.type === 'tool_result') console.log(`   ↳ ${e.chars} chars${e.isError ? ' (error)' : ''} in ${e.ms} ms`)
    if (e.type === 'guard') console.log(`🛡  ${e.kind}: ${e.detail}`)
  },
})
console.log('\nDiagnosis:', JSON.stringify(run.diagnosis, null, 2))
console.log(`\nstop=${run.stop} turns=${run.turns} tokens=${run.inputTokens}/${run.outputTokens} cost≈$${run.costUsd.toFixed(4)} latency=${(run.latencyMs / 1000).toFixed(1)}s${run.error ? ` error=${run.error}` : ''}`)
console.log('Score:', JSON.stringify(scoreRun(ctx.scenario, run), null, 2))
console.log('Ground truth:', ctx.scenario.truth.summary)
process.exit(0)
