/**
 * Precompute Titan embeddings for the runbook corpus (needs AWS credentials):
 *   pnpm embed
 * The Lambda then ships with the vectors instead of embedding at cold start.
 */
import { writeFileSync } from 'node:fs'
import { TitanEmbedder } from '../agent/bedrock'
import { chunkCorpus } from './corpus'
import { chunkText } from './retrieval'

const chunks = chunkCorpus()
const embedder = new TitanEmbedder()
const { vectors, inputTokens } = await embedder.embed(chunks.map(chunkText))
const round = (v: number[]) => v.map((x) => Math.round(x * 1e5) / 1e5)
writeFileSync(
  new URL('./embeddings.json', import.meta.url),
  JSON.stringify({ model: embedder.modelId, vectors: Object.fromEntries(chunks.map((c, i) => [c.id, round(vectors[i]!)])) }),
)
console.log(`embedded ${chunks.length} chunks, ${inputTokens} tokens`)
