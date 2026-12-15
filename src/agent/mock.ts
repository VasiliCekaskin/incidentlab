import type { ContentBlock } from '@aws-sdk/client-bedrock-runtime'
import type { ChatModel, ConverseRequest, ConverseResponse } from './bedrock'

export type ScriptStep = (req: ConverseRequest) => ContentBlock[]

/**
 * Deterministic stand-in for a Bedrock model: replays scripted turns. Used in
 * tests to exercise the loop, guards and scoring without network or cost.
 */
export class ScriptedModel implements ChatModel {
  readonly id = 'scripted'
  readonly requests: ConverseRequest[] = []
  private i = 0
  constructor(private steps: ScriptStep[], private tokensPerTurn = { input: 1000, output: 100 }) {}

  async converse(req: ConverseRequest): Promise<ConverseResponse> {
    this.requests.push(structuredClone(req))
    const step = this.steps[Math.min(this.i++, this.steps.length - 1)]!
    const content = step(req)
    return {
      output: { message: { role: 'assistant', content } },
      stopReason: content.some((c) => c.toolUse) ? 'tool_use' : 'end_turn',
      usage: { inputTokens: this.tokensPerTurn.input, outputTokens: this.tokensPerTurn.output, totalTokens: this.tokensPerTurn.input + this.tokensPerTurn.output },
    }
  }
}

let n = 0
export const call = (name: string, input: Record<string, unknown> = {}): ContentBlock => ({ toolUse: { toolUseId: `tu-${++n}`, name, input: input as never } })
export const say = (text: string): ContentBlock => ({ text })
