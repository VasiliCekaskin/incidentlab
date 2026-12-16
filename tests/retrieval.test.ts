import { describe, expect, it, vi } from 'vitest'
import { chunkCorpus } from '../src/rag/corpus'
import { Bm25Index, chunkText, reciprocalRankFusion, Retriever, type Embedder } from '../src/rag/retrieval'

const sections = chunkCorpus()
const symptom = 'timeout acquiring connection from pool'

// Make the precomputed path testable even on a fresh checkout without Titan vectors.
vi.mock('../src/rag/embeddings.json', async () => {
  const { chunkCorpus } = await import('../src/rag/corpus')
  const vectors = Object.fromEntries(chunkCorpus().map((chunk) => [chunk.id, chunk.id === 'RB-07#1' ? [1, 0] : [0, 1]]))
  return { default: { model: 'saved', vectors } }
})

describe('BM25 keyword search', () => {
  const index = new Bm25Index(sections)

  it('explains the actual score with one contribution per distinct matching term', () => {
    const [winner] = index.search(symptom, 1)
    expect(winner?.chunk.id).toBe('RB-01#1')
    const terms = index.explain(symptom, winner!.chunk.id)
    expect(terms.map((match) => match.term)).toEqual(['timeout', 'acquiring', 'connection', 'pool'])
    expect(terms.find(({ term }) => term === 'pool')).toMatchObject({ occurrences: 3, sections: 3 })
    expect(terms.reduce((total, match) => total + match.score, 0)).toBe(winner!.score)
    expect(index.search(symptom + ' POOL', 1)).toEqual([winner])
  })

  it('returns no matches for a query containing only stop words', () => {
    expect(index.search('the and from', 5)).toEqual([])
  })
})

// Small vectors with known angles make it possible to check the arithmetic by hand.
function localEmbedder(modelId: string) {
  const embed = vi.fn(async (texts: string[]) => ({
    vectors: texts.map((text) => {
      if (text === symptom) return [2, 0]
      if (text === chunkText(sections[0]!)) return [3, 4]
      if (text === chunkText(sections[1]!)) return [1, 0]
      return [0, 0]
    }),
    inputTokens: texts.length,
  }))
  return { modelId, embed } satisfies Embedder
}

describe('dense retrieval', () => {
  it('ranks by direction and handles a zero vector', async () => {
    const retriever = new Retriever(localEmbedder('angles'))
    const hits = await retriever.search('dense', symptom)
    expect(hits.map(({ chunk, score }) => [chunk.id, score])).toEqual([
      ['RB-01#2', 1],
      ['RB-01#1', 0.6],
      ['RB-01#3', 0],
    ])
  })

  it('loads matching saved sections but still embeds each query', async () => {
    const model = localEmbedder('saved')
    const retriever = new Retriever(model)
    const [best] = await retriever.search('dense', symptom, 1)
    expect(best?.chunk.id).toBe('RB-07#1')
    expect(model.embed.mock.calls).toEqual([[[symptom]]])
    expect(retriever.embeddingTokens).toBe(1)
  })

  it('shares in-flight section embeddings and charges only the caller that requested them', async () => {
    const model = localEmbedder('shared')
    const first = new Retriever(model)
    const second = new Retriever(model)
    await Promise.all([first.search('dense', symptom), second.search('dense', symptom)])
    expect(model.embed.mock.calls.map(([texts]) => texts.length)).toEqual([sections.length, 1, 1])
    expect(first.embeddingTokens).toBe(sections.length + 1)
    expect(second.embeddingTokens).toBe(1)
  })

  it('retries failed section loads and never invokes the embedder for none or bm25', async () => {
    const model = localEmbedder('retry')
    const retriever = new Retriever(model)
    await retriever.search('bm25', symptom)
    await retriever.search('none', symptom)
    expect(model.embed).not.toHaveBeenCalled()
    model.embed.mockRejectedValueOnce(new Error('temporarily unavailable'))
    await expect(retriever.search('dense', symptom)).rejects.toThrow('temporarily unavailable')
    expect(await retriever.search('dense', symptom, 1)).toHaveLength(1)
    expect(model.embed).toHaveBeenCalledTimes(3)
  })
})

describe('hybrid retrieval', () => {
  it('ranks a shared second-place section above either winner regardless of raw scores', () => {
    const [a, b, c] = sections
    const hits = reciprocalRankFusion(
      [{ chunk: a!, score: 200 }, { chunk: b!, score: 1 }],
      [{ chunk: c!, score: 0.9 }, { chunk: b!, score: 0.7 }],
    )
    expect(hits).toEqual([
      { chunk: b, score: 2 / 62 },
      { chunk: a, score: 1 / 61 },
      { chunk: c, score: 1 / 61 },
    ])
  })

  it('uses candidates below the requested result count before taking the final top hit', async () => {
    const retriever = new Retriever(localEmbedder('hybrid'))
    const [best] = await retriever.search('hybrid', symptom, 1)
    expect(best?.chunk.id).toBe('RB-01#1')
    expect(best?.score).toBe(1 / 61 + 1 / 62)
  })
})
