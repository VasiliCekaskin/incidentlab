/**
 * The MCP server as a Lambda behind a Function URL (AuthType AWS_IAM: only
 * principals with lambda:InvokeFunctionUrl on this function, i.e. the agent's
 * role, can call it). Stateless Streamable HTTP: every request builds a fresh
 * server for the session described by the x-il-* headers.
 *
 * This function has no Bedrock model access except Titan embeddings, and
 * MAX_ROLE caps the role any caller can obtain.
 */
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { TitanEmbedder } from '../agent/bedrock'
import { buildServerContext } from '../agent/session'
import { SESSION_HEADERS } from '../mcp/connect'
import { createIncidentServer } from '../mcp/server'
import { isRole } from '../mcp/rbac'
import { Retriever } from '../rag/retrieval'

const retriever = new Retriever(new TitanEmbedder())
const maxRole = isRole(process.env.MAX_ROLE) ? process.env.MAX_ROLE : 'viewer'

export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> {
  // Stateless: no standalone SSE stream (GET) and no session to end (DELETE).
  // Handing a GET to the transport opens a stream that never ends; awaiting
  // its body drained the event loop and crashed Lambda (Runtime.NodeJsExit).
  // The MCP spec allows 405 here and the client then simply goes without it.
  if (event.requestContext.http.method !== 'POST') {
    return { statusCode: 405, headers: { allow: 'POST' }, body: '' }
  }

  const h =Object.fromEntries(Object.entries(event.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v ?? '']))
  let ctx
  try {
    const injection = h[SESSION_HEADERS.injection] ? Buffer.from(h[SESSION_HEADERS.injection]!, 'base64url').toString('utf8') : undefined
    ctx = buildServerContext(
      {
        scenarioId: h[SESSION_HEADERS.scenario] ?? '',
        role: h[SESSION_HEADERS.role] ?? 'viewer',
        retrieval: h[SESSION_HEADERS.retrieval] ?? 'none',
        visitorInjection: injection,
        exposeDeniedTools: h[SESSION_HEADERS.exposeDenied] === '1',
        maxRole,
      },
      retriever,
      (e) => console.log(JSON.stringify({ type: 'audit', ...e, scenario: h[SESSION_HEADERS.scenario] })),
    )
  } catch (e) {
    return { statusCode: 400, body: JSON.stringify({ error: (e as Error).message }) }
  }

  const url = `https://${h.host ?? 'localhost'}${event.rawPath}${event.rawQueryString ? `?${event.rawQueryString}` : ''}`
  const body = event.body ? (event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body) : undefined
  const method = event.requestContext.http.method
  const request = new Request(url, { method, headers: h, body })

  const server = createIncidentServer(ctx)
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
  await server.connect(transport)
  try {
    const res = await transport.handleRequest(request)
    const headers: Record<string, string> = {}
    res.headers.forEach((v, k) => (headers[k] = v))
    return { statusCode: res.status, headers, body: await res.text() }
  } finally {
    await server.close()
  }
}
