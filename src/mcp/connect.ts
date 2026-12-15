/**
 * Ways for the agent to reach the MCP server.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { SignatureV4 } from '@smithy/signature-v4'
import { Sha256 } from '@aws-crypto/sha256-js'
import { defaultProvider } from '@aws-sdk/credential-provider-node'
import { createIncidentServer, type ServerContext } from './server'

const clientInfo = { name: 'incidentlab-agent', version: '0.1.0' }

/** Server and client in one process (tests, eval harness). */
export async function connectInProcess(ctx: ServerContext): Promise<Client> {
  const server = createIncidentServer(ctx)
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await server.connect(serverSide)
  const client = new Client(clientInfo)
  await client.connect(clientSide)
  return client
}

/** Session parameters travel as headers; the endpoint is IAM-authenticated. */
export interface RemoteSession {
  scenario: string
  role: string
  retrieval: string
  /** Optional visitor-supplied injection test text. */
  injection?: string
  exposeDeniedTools?: boolean
}

export const SESSION_HEADERS = {
  scenario: 'x-il-scenario',
  role: 'x-il-role',
  retrieval: 'x-il-retrieval',
  injection: 'x-il-injection',
  exposeDenied: 'x-il-expose-denied',
} as const

/**
 * Remote MCP server in Lambda behind a Function URL with AuthType AWS_IAM:
 * every request is SigV4-signed with the caller's (Lambda role's) credentials.
 */
export async function connectRemote(url: string, session: RemoteSession, region: string): Promise<Client> {
  const signer = new SignatureV4({ service: 'lambda', region, credentials: defaultProvider(), sha256: Sha256 })
  const signedFetch: typeof fetch = async (input, init) => {
    const u = new URL(typeof input === 'string' || input instanceof URL ? input.toString() : input.url)
    const headers: Record<string, string> = { host: u.host }
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v))
    headers[SESSION_HEADERS.scenario] = session.scenario
    headers[SESSION_HEADERS.role] = session.role
    headers[SESSION_HEADERS.retrieval] = session.retrieval
    if (session.injection) headers[SESSION_HEADERS.injection] = Buffer.from(session.injection, 'utf8').toString('base64url')
    if (session.exposeDeniedTools) headers[SESSION_HEADERS.exposeDenied] = '1'
    const body = typeof init?.body === 'string' ? init.body : undefined
    const signed = await signer.sign({
      method: init?.method ?? 'GET',
      protocol: u.protocol,
      hostname: u.hostname,
      path: u.pathname,
      query: Object.fromEntries(u.searchParams),
      headers,
      body,
    })
    return fetch(u, { ...init, headers: signed.headers as Record<string, string>, body })
  }
  const transport = new StreamableHTTPClientTransport(new URL(url), { fetch: signedFetch })
  const client = new Client(clientInfo)
  await client.connect(transport)
  return client
}
