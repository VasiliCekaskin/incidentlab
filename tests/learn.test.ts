import { execFileSync } from 'node:child_process'
import { describe, expect, it, vi } from 'vitest'
import { buildServerContext } from '../src/agent/session'
import { connectInProcess } from '../src/mcp/connect'
import type { AuditEvent } from '../src/mcp/server'
import { Retriever } from '../src/rag/retrieval'

function learn(...args: string[]) {
  return execFileSync(process.execPath, ['--import', 'tsx', 'src/cli/learn.ts', ...args], { encoding: 'utf8' })
}

describe('offline walkthrough', () => {
  it('carries the same section from MCP into the next model turn and the final citations', () => {
    const output = learn()
    expect(output).toContain('investigator can use search_runbooks')
    expect(output).toContain('<untrusted_tool_output tool="search_runbooks">\n[RB-01#1]')
    expect(output).toContain('Why RB-01#1 ranked first')
    const answer = output.split('Agent-local submit_diagnosis').at(-1)
    expect(answer).toContain('RB-01#1')
    expect(answer).toContain('dep-ck-2140')
  })

  it('does not cite an unrelated runbook when the query changes', () => {
    const output = learn('--query', 'ENOSPC')
    expect(output).toContain('[RB-07#1]')
    expect(output.split('Agent-local submit_diagnosis').at(-1)).not.toContain('RB-')
  })

  it('still has incident evidence when retrieval is off', () => {
    const output = learn('--retrieval', 'none')
    expect(output).toContain('Runbook search is switched off')
    expect(output).not.toContain('search_runbooks')
    expect(output).toContain('dep-ck-2140')
  })

  it('shows a viewer the symptom without exposing runbooks or changes', () => {
    const output = learn('--role', 'viewer')
    expect(output).toContain('viewer can use query_logs')
    expect(output).not.toMatch(/search_runbooks|list_changes|get_change_diff|dep-ck-2140|RB-01/)
  })
})

describe('MCP search boundary', () => {
  it('validates input before auditing and enforces access before retrieval', async () => {
    const audit: AuditEvent[] = []
    const retriever = new Retriever()
    const retrieve = vi.spyOn(retriever, 'search')
    const ctx = buildServerContext(
      { scenarioId: 'checkout-pool-config', role: 'viewer', retrieval: 'bm25', exposeDeniedTools: true },
      retriever,
      (event) => audit.push(event),
    )
    const client = await connectInProcess(ctx)
    try {
      const search = (top_k: number) => client.callTool({ name: 'search_runbooks', arguments: { query: 'pool', top_k } })
      expect((await search(6)).isError).toBe(true)
      expect(audit).toHaveLength(0)
      const denied = await search(1)
      expect(denied.isError).toBe(true)
      expect(JSON.stringify(denied.content)).toContain('PERMISSION_DENIED')
      expect(audit).toEqual([expect.objectContaining({ tool: 'search_runbooks', allowed: false })])
      expect(retrieve).not.toHaveBeenCalled()
    } finally {
      await client.close()
    }
  })
})
