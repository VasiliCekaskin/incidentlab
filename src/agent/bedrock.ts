/**
 * Thin wrappers around the Bedrock runtime. The agent depends on the
 * ChatModel interface only, so tests and offline runs can use a scripted model.
 */
import {
  BedrockRuntimeClient,
  ConverseCommand,
  InvokeModelCommand,
  type ConverseCommandInput,
  type ConverseCommandOutput,
} from '@aws-sdk/client-bedrock-runtime'
import { EMBEDDING_MODEL } from '../config/models'
import type { Embedder } from '../rag/retrieval'

export type ConverseRequest = Omit<ConverseCommandInput, 'modelId'>
export type ConverseResponse = Pick<ConverseCommandOutput, 'output' | 'stopReason' | 'usage'>

export interface ChatModel {
  readonly id: string
  converse(req: ConverseRequest, signal?: AbortSignal): Promise<ConverseResponse>
}

let client: BedrockRuntimeClient | undefined
export function bedrockClient(): BedrockRuntimeClient {
  client ??= new BedrockRuntimeClient({
    region: process.env.BEDROCK_REGION ?? process.env.AWS_REGION ?? 'eu-central-1',
    maxAttempts: 4,
    retryMode: 'adaptive',
  })
  return client
}

export class BedrockChatModel implements ChatModel {
  /** `invokeId` may be an application inference profile ARN (tagged for cost). */
  constructor(readonly id: string, private invokeId: string = id) {}

  async converse(req: ConverseRequest, signal?: AbortSignal): Promise<ConverseResponse> {
    const res = await bedrockClient().send(new ConverseCommand({ ...req, modelId: this.invokeId }), { abortSignal: signal })
    return { output: res.output, stopReason: res.stopReason, usage: res.usage }
  }
}

export class TitanEmbedder implements Embedder {
  readonly modelId = EMBEDDING_MODEL.id

  async embed(texts: string[]): Promise<{ vectors: number[][]; inputTokens: number }> {
    let inputTokens = 0
    const vectors: number[][] = []
    // Titan V2 takes one text per call. Small batches keep us under the TPS quota.
    for (let i = 0; i < texts.length; i += 5) {
      const batch = await Promise.all(
        texts.slice(i, i + 5).map(async (inputText) => {
          const res = await bedrockClient().send(
            new InvokeModelCommand({
              modelId: this.modelId,
              contentType: 'application/json',
              accept: 'application/json',
              body: JSON.stringify({ inputText: inputText.slice(0, 8000), dimensions: EMBEDDING_MODEL.dimensions, normalize: true }),
            }),
          )
          const json = JSON.parse(new TextDecoder().decode(res.body)) as { embedding: number[]; inputTextTokenCount: number }
          inputTokens += json.inputTextTokenCount
          return json.embedding
        }),
      )
      vectors.push(...batch)
    }
    return { vectors, inputTokens }
  }
}
