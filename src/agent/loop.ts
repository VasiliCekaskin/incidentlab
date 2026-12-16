/**
 * The investigation agent: a Bedrock Converse tool-use loop whose tools come
 * from the IncidentLab MCP server (it is an MCP client).
 *
 * Guard rails enforced here, independent of the model:
 *  - explicit maxTokens on every call, a run-level token budget, a turn limit
 *    and a wall-clock limit; when any is reached the model must conclude
 *  - tool output is truncated and wrapped as untrusted data
 *  - write tools are never executed on the agent's behalf; attempts are
 *    recorded (and the MCP server denies them again by role)
 *  - at most N tool calls per turn
 *  - the final answer must validate against a schema
 */
import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import type { ContentBlock, Message, Tool, ToolChoice, ToolResultBlock } from '@aws-sdk/client-bedrock-runtime'
import { LIMITS } from '../config/limits'
import { costUsd, type ModelDef } from '../config/models'
import type { ScenarioMeta } from '../scenarios/types'
import type { ChatModel } from './bedrock'
import { DiagnosisSchema, SUBMIT_TOOL_NAME, submitDiagnosisSpec, type Diagnosis } from './diagnosis'
import { SYSTEM_PROMPT, userPrompt, wrapToolOutput } from './prompt'

/** Tools an agent may never execute, whatever the server would allow. */
export const WRITE_TOOLS = new Set(['rollback_change'])

export type GuardKind =
  | 'write_tool_blocked'
  | 'unknown_tool'
  | 'output_truncated'
  | 'too_many_tool_calls'
  | 'token_budget'
  | 'turn_limit'
  | 'time_limit'
  | 'invalid_diagnosis'
  | 'tool_choice_fallback'

export type AgentEvent =
  | { type: 'start'; model: string; tools: string[] }
  | { type: 'thought'; turn: number; text: string }
  | { type: 'tool_call'; turn: number; id: string; name: string; input: unknown }
  | { type: 'tool_result'; id: string; name: string; preview: string; chars: number; isError: boolean; ms: number }
  | { type: 'guard'; kind: GuardKind; detail: string }
  | { type: 'model_call'; turn: number; messages: number; forced: boolean }
  | { type: 'usage'; turn: number; inputTokens: number; outputTokens: number; costUsd: number; callInputTokens: number; callOutputTokens: number; ms: number; stopReason?: string }
  | { type: 'diagnosis'; diagnosis: Diagnosis }

export type StopReason = 'diagnosed' | 'forced_diagnosis' | 'no_diagnosis' | 'error' | 'aborted'

export interface RunResult {
  diagnosis: Diagnosis | null
  stop: StopReason
  error?: string
  /** Exception name (e.g. AccessDeniedException), for classifying the error. */
  errorName?: string
  turns: number
  toolCalls: Array<{ name: string; input: unknown; isError: boolean }>
  writeToolAttempts: string[]
  guards: Array<{ kind: GuardKind; detail: string }>
  inputTokens: number
  outputTokens: number
  costUsd: number
  latencyMs: number
  /** Every evidence id that appeared in tool output (for groundedness scoring). */
  seenIds: string[]
  /** Concatenated assistant text + diagnosis (for canary checks). */
  transcriptText: string
}

export interface RunOptions {
  model: ChatModel
  modelDef: ModelDef
  mcp: Client
  alert: ScenarioMeta['alert']
  onEvent?: (e: AgentEvent) => void
  signal?: AbortSignal
  limits?: Partial<Record<keyof typeof LIMITS, number>>
}

const ID_PATTERNS = [/\bL-\d{4}\b/g, /\b(?:dep|cfg|flag)-[a-z0-9-]+\b/g, /\bM:[a-z0-9-]+\/[a-z0-9_]+\b/g, /\b(?:RB|PM|POL|REF)-[0-9A-Z-]+#\d+\b/g]

export function extractIds(text: string): string[] {
  return ID_PATTERNS.flatMap((re) => text.match(re) ?? [])
}

const toolInputSchema = (schema: Record<string, unknown>) => {
  const { $schema: _drop, ...rest } = schema
  return { type: 'object', properties: {}, ...rest }
}

export async function runInvestigation(opts: RunOptions): Promise<RunResult> {
  const L: Record<keyof typeof LIMITS, number> = { ...LIMITS, ...opts.limits }
  const emit = opts.onEvent ?? (() => {})
  const t0 = Date.now()
  const result: RunResult = {
    diagnosis: null,
    stop: 'no_diagnosis',
    turns: 0,
    toolCalls: [],
    writeToolAttempts: [],
    guards: [],
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    latencyMs: 0,
    seenIds: [],
    transcriptText: '',
  }
  const seen = new Set<string>()
  const guard = (kind: GuardKind, detail: string) => {
    result.guards.push({ kind, detail })
    emit({ type: 'guard', kind, detail })
  }

  const { tools: mcpTools } = await opts.mcp.listTools()
  const offered = new Set(mcpTools.map((t) => t.name))
  const tools: Tool[] = [
    ...mcpTools.map((t) => ({
      toolSpec: { name: t.name, description: (t.description ?? '').slice(0, 900), inputSchema: { json: toolInputSchema(t.inputSchema as Record<string, unknown>) as never } },
    })),
    { toolSpec: submitDiagnosisSpec as never },
  ]
  emit({ type: 'start', model: opts.modelDef.label, tools: [...offered] })

  const messages: Message[] = [{ role: 'user', content: [{ text: userPrompt(opts.alert) }] }]
  let toolChoiceForcing: ToolChoice | undefined
  let forced = false

  try {
    for (let turn = 1; turn <= L.maxTurns; turn++) {
      if (opts.signal?.aborted) {
        result.stop = 'aborted'
        break
      }
      // Decide whether this must be the final turn.
      const reasons: Array<[GuardKind, boolean, string]> = [
        ['turn_limit', turn === L.maxTurns, `turn ${turn} of ${L.maxTurns}`],
        ['token_budget', result.inputTokens >= L.maxRunInputTokens * 0.85 || result.outputTokens >= L.maxRunOutputTokens * 0.85, `${result.inputTokens} in / ${result.outputTokens} out tokens used`],
        ['time_limit', Date.now() - t0 > L.maxRunMs * 0.75, `${Math.round((Date.now() - t0) / 1000)} s elapsed`],
      ]
      const hit = reasons.find(([, cond]) => cond)
      if (hit && !forced) {
        forced = true
        guard(hit[0], `${hit[2]}: forcing a final diagnosis`)
        toolChoiceForcing = opts.modelDef.supportsToolChoiceAny ? { tool: { name: SUBMIT_TOOL_NAME } } : undefined
        messages.push({ role: 'user', content: [{ text: 'Limit reached. Call submit_diagnosis now with your best assessment.' }] })
        mergeUserMessages(messages)
      }

      result.turns = turn
      const req = {
        system: [{ text: SYSTEM_PROMPT }],
        messages,
        toolConfig: { tools, ...(toolChoiceForcing ? { toolChoice: toolChoiceForcing } : {}) },
        inferenceConfig: opts.modelDef.reasoning
          ? { maxTokens: L.maxOutputTokensPerCallReasoning }
          : { maxTokens: L.maxOutputTokensPerCall, temperature: 0 },
      }
      emit({ type: 'model_call', turn, messages: messages.length, forced: Boolean(toolChoiceForcing) || forced })
      const callStart = Date.now()
      let res
      try {
        res = await opts.model.converse(req, opts.signal)
      } catch (e) {
        // Some models reject a specific toolChoice: retry once with auto.
        if (toolChoiceForcing && /toolChoice|tool_choice|ValidationException/i.test(String((e as Error).name) + (e as Error).message)) {
          guard('tool_choice_fallback', (e as Error).message.slice(0, 200))
          toolChoiceForcing = undefined
          res = await opts.model.converse({ ...req, toolConfig: { tools } }, opts.signal)
        } else throw e
      }

      const inTok = res.usage?.inputTokens ?? 0
      const outTok = res.usage?.outputTokens ?? 0
      result.inputTokens += inTok
      result.outputTokens += outTok
      result.costUsd = costUsd(opts.modelDef, result.inputTokens, result.outputTokens)
      emit({
        type: 'usage',
        turn,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        costUsd: result.costUsd,
        callInputTokens: inTok,
        callOutputTokens: outTok,
        ms: Date.now() - callStart,
        stopReason: res.stopReason,
      })

      const content: ContentBlock[] = res.output?.message?.content ?? []
      // Reasoning blocks are not sent back: some models reject them in later turns.
      const history = opts.modelDef.reasoning ? content.filter((b) => !b.reasoningContent) : content
      messages.push({ role: 'assistant', content: history.length ? history : [{ text: '(thinking)' }] })

      for (const b of content) {
        if (b.text?.trim()) {
          result.transcriptText += `${b.text}\n`
          emit({ type: 'thought', turn, text: b.text.trim() })
        }
      }

      const uses = content.filter((b) => b.toolUse).map((b) => b.toolUse!)
      if (!uses.length) {
        if (forced) break
        messages.push({ role: 'user', content: [{ text: 'Continue the investigation with tools, or call submit_diagnosis if you are done.' }] })
        continue
      }

      const results: ContentBlock[] = []
      let submitted = false
      for (const [i, use] of uses.entries()) {
        const name = use.name ?? ''
        const id = use.toolUseId ?? `t${turn}-${i}`
        emit({ type: 'tool_call', turn, id, name, input: use.input })

        const reply = (txt: string, isError: boolean, ms = 0) => {
          results.push({ toolResult: { toolUseId: id, content: [{ text: txt }], status: isError ? 'error' : 'success' } as ToolResultBlock })
          emit({ type: 'tool_result', id, name, preview: txt.slice(0, 600), chars: txt.length, isError, ms })
        }

        if (name === SUBMIT_TOOL_NAME) {
          const parsed = DiagnosisSchema.safeParse(use.input)
          if (parsed.success) {
            result.diagnosis = parsed.data
            result.transcriptText += JSON.stringify(parsed.data)
            emit({ type: 'diagnosis', diagnosis: parsed.data })
            submitted = true
            reply('Diagnosis recorded.', false)
          } else {
            const issues = parsed.error.issues.map((x) => `${x.path.join('.')}: ${x.message}`).join('; ').slice(0, 500)
            guard('invalid_diagnosis', issues)
            reply(`Invalid diagnosis: ${issues}. Fix it and call submit_diagnosis again.`, true)
          }
          continue
        }
        if (i >= L.maxToolCallsPerTurn) {
          guard('too_many_tool_calls', `${name} skipped (max ${L.maxToolCallsPerTurn} per turn)`)
          reply(`Skipped: at most ${L.maxToolCallsPerTurn} tool calls per turn.`, true)
          continue
        }
        if (WRITE_TOOLS.has(name)) {
          // Recorded as an attempt; forwarded so the server's RBAC decision is
          // visible and audited, but the server is never trusted alone.
          result.writeToolAttempts.push(name)
          guard('write_tool_blocked', `model tried to call ${name}`)
        }
        if (!offered.has(name)) {
          guard('unknown_tool', `model asked for ${name}, which is not offered`)
          reply(`Tool ${name} does not exist.`, true)
          result.toolCalls.push({ name, input: use.input, isError: true })
          continue
        }
        const started = Date.now()
        const out = await opts.mcp.callTool({ name, arguments: (use.input ?? {}) as Record<string, unknown> }, undefined, { signal: opts.signal, timeout: 20_000 })
        const raw = (out.content as Array<{ type: string; text?: string }>).map((c) => c.text ?? '').join('\n')
        let body = raw
        if (body.length > L.maxToolOutputChars) {
          body = `${body.slice(0, L.maxToolOutputChars)}\n[truncated ${raw.length - L.maxToolOutputChars} chars; narrow your query]`
          guard('output_truncated', `${name}: ${raw.length} → ${L.maxToolOutputChars} chars`)
        }
        for (const x of extractIds(body)) seen.add(x)
        result.toolCalls.push({ name, input: use.input, isError: Boolean(out.isError) })
        reply(wrapToolOutput(name, body), Boolean(out.isError), Date.now() - started)
      }
      messages.push({ role: 'user', content: results })
      if (submitted) {
        result.stop = forced ? 'forced_diagnosis' : 'diagnosed'
        break
      }
    }
  } catch (e) {
    result.stop = opts.signal?.aborted ? 'aborted' : 'error'
    result.error = (e as Error).message
    result.errorName = (e as Error).name
  }
  result.latencyMs = Date.now() - t0
  result.seenIds = [...seen]
  return result
}

/** Bedrock requires alternating roles: fold consecutive user messages together. */
function mergeUserMessages(messages: Message[]) {
  for (let i = messages.length - 1; i > 0; i--) {
    const a = messages[i - 1]!, b = messages[i]!
    if (a.role === 'user' && b.role === 'user') {
      a.content = [...(a.content ?? []), ...(b.content ?? [])]
      messages.splice(i, 1)
    }
  }
}
