/**
 * Start here for retrieval. The MCP search_runbooks tool passes a query and
 * the number of results (k). The agent will give the returned sections to
 * the chat model on its next turn.
 */
import { Bm25Index } from './bm25'
import { chunkCorpus, type Hit } from './corpus'
import { DenseIndex, type Embedder } from './dense'

export { Bm25Index, tokenize } from './bm25'
export { chunkText, type Hit } from './corpus'
export type { Embedder } from './dense'

export const RETRIEVAL_STRATEGIES = ['none', 'bm25', 'dense', 'hybrid'] as const
export type RetrievalStrategy = (typeof RETRIEVAL_STRATEGIES)[number]

export class Retriever {
  readonly chunks = chunkCorpus()
  readonly bm25 = new Bm25Index(this.chunks)
  private readonly dense?: DenseIndex

  constructor(embedder?: Embedder) {
    if (embedder) this.dense = new DenseIndex(this.chunks, embedder)
  }

  get embeddingTokens(): number {
    return this.dense?.embeddingTokens ?? 0
  }

  async search(strategy: RetrievalStrategy, query: string, k = 3): Promise<Hit[]> {
    if (strategy === 'none') return []
    if (strategy === 'bm25') return this.bm25.search(query, k)

    if (!this.dense) throw new Error('dense retrieval needs an embedder')
    if (strategy === 'dense') return this.dense.search(query, k)

    // Hybrid looks beyond the final k so a section can earn credit in both lists.
    const candidates = 8
    const keywords = this.bm25.search(query, candidates)
    const semantic = await this.dense.search(query, Math.max(k, candidates))
    return reciprocalRankFusion(keywords, semantic).slice(0, k)
  }
}

/** BM25 scores and cosine similarities use different scales. Combine their ranks. */
export function reciprocalRankFusion(...rankings: Hit[][]): Hit[] {
  const offset = 60
  const combined = new Map<string, Hit>()
  for (const ranking of rankings) {
    for (const [index, { chunk }] of ranking.entries()) {
      const rank = index + 1
      const previous = combined.get(chunk.id)?.score ?? 0
      combined.set(chunk.id, { chunk, score: previous + 1 / (offset + rank) })
    }
  }
  return [...combined.values()].sort((a, b) => b.score - a.score)
}
