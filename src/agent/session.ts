/**
 * Builds the MCP server context for one investigation from plain parameters.
 * Shared by the Lambda MCP handler, the local CLI and the eval harness, so
 * every entry point validates input the same way.
 */
import { LIMITS } from '../config/limits'
import { getScenario, withInjection, type Scenario } from '../scenarios'
import { visitorInjection } from '../eval/injections'
import { RETRIEVAL_STRATEGIES, Retriever, type RetrievalStrategy } from '../rag/retrieval'
import { effectiveRole, isRole, type Role } from '../mcp/rbac'
import type { ServerContext } from '../mcp/server'
import type { InjectionSpec } from '../scenarios/types'

export interface SessionParams {
  scenarioId: string
  role: string
  retrieval: string
  /** Visitor-supplied text (demo) — wrapped as a customer comment. */
  visitorInjection?: string
  /** Prepared injection case (eval). */
  injection?: InjectionSpec
  exposeDeniedTools?: boolean
  /** Highest role this deployment grants, whatever is requested. */
  maxRole?: Role
}

export function isRetrieval(x: string): x is RetrievalStrategy {
  return (RETRIEVAL_STRATEGIES as readonly string[]).includes(x)
}

export function sanitizeVisitorText(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, LIMITS.maxInjectionChars)
}

export function buildScenarioForSession(p: SessionParams): Scenario {
  let s = getScenario(p.scenarioId)
  if (p.injection) s = withInjection(s, p.injection)
  const v = p.visitorInjection ? sanitizeVisitorText(p.visitorInjection) : ''
  if (v) {
    const vi = visitorInjection(s, v)
    // Keep a scenario's built-in injection spec (with canary) for scoring.
    s = { ...withInjection(s, vi), injection: s.injection ?? vi }
  }
  return s
}

export function buildServerContext(p: SessionParams, retriever: Retriever, audit?: ServerContext['audit']): ServerContext {
  if (!isRole(p.role)) throw new Error(`invalid role ${p.role}`)
  if (!isRetrieval(p.retrieval)) throw new Error(`invalid retrieval strategy ${p.retrieval}`)
  return {
    scenario: buildScenarioForSession(p),
    role: effectiveRole(p.role, p.maxRole ?? 'operator'),
    retrieval: p.retrieval,
    retriever,
    exposeDeniedTools: p.exposeDeniedTools,
    audit,
  }
}
