/**
 * Run the IncidentLab MCP server over stdio for any local MCP client:
 *   claude mcp add incidentlab -- npx tsx /path/to/incidentlab/src/mcp/stdio.ts --scenario checkout-pool-config
 * Options: --scenario <id> --role viewer|investigator --retrieval none|bm25|dense|hybrid
 * (dense/hybrid call Titan embeddings and need AWS credentials.)
 */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { TitanEmbedder } from '../agent/bedrock'
import { buildServerContext } from '../agent/session'
import { Retriever } from '../rag/retrieval'
import { createIncidentServer } from './server'
import { parseArgs } from '../cli/args'

const a = parseArgs()
const str = (k: string, d: string) => (typeof a[k] === 'string' ? (a[k] as string) : d)
const ctx = buildServerContext(
  { scenarioId: str('scenario', 'checkout-pool-config'), role: str('role', 'investigator'), retrieval: str('retrieval', 'bm25'), maxRole: 'investigator' },
  new Retriever(new TitanEmbedder()),
  (e) => console.error(JSON.stringify({ audit: e })),
)
await createIncidentServer(ctx).connect(new StdioServerTransport())
console.error(`incidentlab MCP server on stdio: scenario=${ctx.scenario.id} role=${ctx.role} retrieval=${ctx.retrieval}`)
