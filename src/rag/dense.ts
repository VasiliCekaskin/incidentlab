/** Vector search. The embedder turns text into numbers. Scoring happens locally. */
import { chunkText, type Chunk, type Hit } from './corpus'
import precomputed from './embeddings.json' with { type: 'json' }

export interface Embedder {
  readonly modelId: string
  /** One vector per text, in input order. */
  embed(texts: string[]): Promise<{ vectors: number[][]; inputTokens: number }>
}

type Vector = number[]
type SectionVectors = Map<string, Vector>

// pnpm embed produces this file. A fresh checkout contains an empty index.
const saved: { model: string | null; vectors: Record<string, Vector> } = precomputed

// All retrievers in this process search the same LabShop corpus. Keep the
// in-flight promise so concurrent investigations share the first embedding call.
let cache: { model: string; vectors: Promise<SectionVectors> } | undefined

export class DenseIndex {
  /** The retriever that actually made the embedding call pays for its tokens. */
  embeddingTokens = 0

  constructor(private readonly chunks: Chunk[], private readonly embedder: Embedder) {}

  async search(query: string, k: number): Promise<Hit[]> {
    const sections = await this.sectionVectors()
    const [queryVector] = await this.embed([query])
    return this.chunks
      .map((chunk) => ({ chunk, score: cosine(queryVector!, sections.get(chunk.id)!) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, k)
  }

  private async embed(texts: string[]): Promise<Vector[]> {
    const { vectors, inputTokens } = await this.embedder.embed(texts)
    this.embeddingTokens += inputTokens
    return vectors
  }

  private sectionVectors(): Promise<SectionVectors> {
    const model = this.embedder.modelId
    if (cache?.model === model) return cache.vectors

    const vectors = this.loadSectionVectors()
    cache = { model, vectors }
    // A failed load should be retried next time. Leave any newer load alone.
    vectors.catch(() => {
      if (cache?.vectors === vectors) cache = undefined
    })
    return vectors
  }

  private async loadSectionVectors(): Promise<SectionVectors> {
    if (saved.model === this.embedder.modelId && this.chunks.every((chunk) => saved.vectors[chunk.id])) {
      return new Map(this.chunks.map((chunk) => [chunk.id, saved.vectors[chunk.id]!]))
    }

    const vectors = await this.embed(this.chunks.map(chunkText))
    return new Map(this.chunks.map((chunk, index) => [chunk.id, vectors[index]!]))
  }
}

/** Cosine measures direction. Doubling a vector's length leaves its score unchanged. */
function cosine(query: Vector, section: Vector): number {
  let dotProduct = 0
  let queryLengthSquared = 0
  let sectionLengthSquared = 0
  for (let i = 0; i < query.length; i++) {
    const a = query[i]!
    const b = section[i]!
    dotProduct += a * b
    queryLengthSquared += a * a
    sectionLengthSquared += b * b
  }
  const lengths = Math.sqrt(queryLengthSquared * sectionLengthSquared)
  return lengths === 0 ? 0 : dotProduct / lengths
}
