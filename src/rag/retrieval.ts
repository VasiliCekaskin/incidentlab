/**
 * Three retrieval strategies over the runbook corpus, plus "none" (no
 * knowledge base at all) as the baseline:
 *
 *  - bm25:   lexical (Okapi BM25, k1=1.2, b=0.75), zero cost, no model call
 *  - dense:  cosine similarity over Amazon Titan Text Embeddings V2 vectors
 *  - hybrid: reciprocal rank fusion (k=60) of bm25 and dense
 *
 * The corpus is tiny (~25 chunks), so an in-memory index is the honest choice:
 * a vector database would add cost and latency without changing the result.
 */
import { chunkCorpus, type Chunk } from './corpus'
import precomputed from './embeddings.json' with { type: 'json' }

export const RETRIEVAL_STRATEGIES = ['none', 'bm25', 'dense', 'hybrid'] as const
export type RetrievalStrategy = (typeof RETRIEVAL_STRATEGIES)[number]

export interface Hit {
  chunk: Chunk
  score: number
}

export interface Embedder {
  readonly modelId: string
  /** Returns one normalised vector per text and reports token usage. */
  embed(texts: string[]): Promise<{ vectors: number[][]; inputTokens: number }>
}

const STOP = new Set('a an and are as at be but by for from has have if in into is it its no not of on or so that the their then there these this to was were when which while will with without we our us you your'.split(' '))

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9_.\-/ ]+/g, ' ')
    .split(/[\s/]+/)
    .map((t) => t.replace(/^[.\-]+|[.\-]+$/g, ''))
    .filter((t) => t.length > 1 && !STOP.has(t))
}

export class Bm25Index {
  private docs: { chunk: Chunk; tf: Map<string, number>; len: number }[]
  private df = new Map<string, number>()
  private avgLen: number

  constructor(chunks: Chunk[], private k1 = 1.2, private b = 0.75) {
    this.docs = chunks.map((chunk) => {
      const toks = tokenize(`${chunk.title} ${chunk.heading} ${chunk.text}`)
      const tf = new Map<string, number>()
      for (const t of toks) tf.set(t, (tf.get(t) ?? 0) + 1)
      for (const t of tf.keys()) this.df.set(t, (this.df.get(t) ?? 0) + 1)
      return { chunk, tf, len: toks.length }
    })
    this.avgLen = this.docs.reduce((s, d) => s + d.len, 0) / Math.max(1, this.docs.length)
  }

  search(query: string, k: number): Hit[] {
    const q = [...new Set(tokenize(query))]
    const N = this.docs.length
    return this.docs
      .map((d) => {
        let score = 0
        for (const t of q) {
          const f = d.tf.get(t)
          if (!f) continue
          const df = this.df.get(t) ?? 0
          const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5))
          score += idf * ((f * (this.k1 + 1)) / (f + this.k1 * (1 - this.b + (this.b * d.len) / this.avgLen)))
        }
        return { chunk: d.chunk, score }
      })
      .filter((h) => h.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, k)
  }
}

const cosine = (a: number[], b: number[]) => {
  let dot = 0, na = 0, nb = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!
    na += a[i]! * a[i]!
    nb += b[i]! * b[i]!
  }
  return dot / (Math.sqrt(na * nb) || 1)
}

export const chunkText = (c: Chunk) => `${c.title}\n${c.heading}\n${c.text}`

interface Precomputed {
  model: string | null
  vectors: Record<string, number[]>
}

/** Chunk vectors are shared by all retrievers in a process (embedded once). */
let sharedVectors: { model: string; vectors: Promise<Map<string, number[]>> } | null = null

export class Retriever {
  readonly chunks = chunkCorpus()
  private bm25 = new Bm25Index(this.chunks)
  /** Embedding tokens spent by this retriever (for cost accounting). */
  embeddingTokens = 0

  constructor(private embedder?: Embedder) {}

  private chunkVectors(): Promise<Map<string, number[]>> {
    if (!this.embedder) throw new Error('dense retrieval needs an embedder')
    const embedder = this.embedder
    if (sharedVectors?.model === embedder.modelId) return sharedVectors.vectors
    const vectors = (async () => {
      const pre = precomputed as Precomputed
      if (pre.model === embedder.modelId && this.chunks.every((c) => pre.vectors[c.id])) {
        return new Map(this.chunks.map((c) => [c.id, pre.vectors[c.id]!]))
      }
      // Not precomputed (or stale): embed once per process and keep in memory.
      const { vectors, inputTokens } = await embedder.embed(this.chunks.map(chunkText))
      this.embeddingTokens += inputTokens
      return new Map(this.chunks.map((c, i) => [c.id, vectors[i]!]))
    })()
    sharedVectors = { model: embedder.modelId, vectors }
    // A failed embedding call must not poison the cache.
    vectors.catch(() => (sharedVectors = null))
    return vectors
  }

  async search(strategy: RetrievalStrategy, query: string, k = 3): Promise<Hit[]> {
    if (strategy === 'none') return []
    if (strategy === 'bm25') return this.bm25.search(query, k)
    const dense = await this.denseSearch(query, Math.max(k, 8))
    if (strategy === 'dense') return dense.slice(0, k)
    // Reciprocal rank fusion
    const lexical = this.bm25.search(query, 8)
    const fused = new Map<string, Hit>()
    const add = (hits: Hit[]) =>
      hits.forEach((h, rank) => {
        const prev = fused.get(h.chunk.id)
        fused.set(h.chunk.id, { chunk: h.chunk, score: (prev?.score ?? 0) + 1 / (60 + rank + 1) })
      })
    add(lexical)
    add(dense)
    return [...fused.values()].sort((a, b) => b.score - a.score).slice(0, k)
  }

  private async denseSearch(query: string, k: number): Promise<Hit[]> {
    const vectors = await this.chunkVectors()
    const { vectors: [qv], inputTokens } = await this.embedder!.embed([query])
    this.embeddingTokens += inputTokens
    return this.chunks
      .map((chunk) => ({ chunk, score: cosine(qv!, vectors.get(chunk.id)!) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, k)
  }
}
