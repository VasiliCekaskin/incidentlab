/** Keyword search. Build word counts once, then score each section for each query. */
import { chunkText, type Chunk, type Hit } from './corpus'

const STOP_WORDS = new Set(
  'a an and are as at be but by for from has have if in into is it its no not of on or so that the their then there these this to was were when which while will with without we our us you your'.split(' '),
)

/** Keep identifiers such as DB_POOL_MAX and checkout-api intact. */
export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9_.\-/ ]+/g, ' ')
    .split(/[\s/]+/)
    .map((word) => word.replace(/^[.\-]+|[.\-]+$/g, ''))
    .filter((word) => word.length > 1 && !STOP_WORDS.has(word))
}

interface IndexedSection {
  chunk: Chunk
  length: number
  occurrences: Map<string, number>
}

export class Bm25Index {
  private readonly sections: IndexedSection[]
  private readonly sectionsContaining = new Map<string, number>()
  private readonly averageLength: number

  constructor(chunks: Chunk[], private readonly k1 = 1.2, private readonly b = 0.75) {
    this.sections = chunks.map((chunk) => {
      const words = tokenize(chunkText(chunk))
      const occurrences = new Map<string, number>()
      for (const word of words) {
        occurrences.set(word, (occurrences.get(word) ?? 0) + 1)
      }
      // A word repeated three times in one section still occurs in just one section.
      for (const word of occurrences.keys()) {
        this.sectionsContaining.set(word, (this.sectionsContaining.get(word) ?? 0) + 1)
      }
      return { chunk, occurrences, length: words.length }
    })
    const totalLength = this.sections.reduce((sum, section) => sum + section.length, 0)
    this.averageLength = totalLength / Math.max(1, this.sections.length)
  }

  search(query: string, k: number): Hit[] {
    const terms = new Set(tokenize(query))
    return this.sections
      .map((section) => {
        const matches = this.scoreTerms(section, terms)
        const score = matches.reduce((sum, match) => sum + match.score, 0)
        return { chunk: section.chunk, score }
      })
      .filter((hit) => hit.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, k)
  }

  /** Inspect a hit with the same calculation used by search. Used by pnpm learn. */
  explain(query: string, chunkId: string) {
    const section = this.sections.find(({ chunk }) => chunk.id === chunkId)
    if (!section) throw new Error(`unknown section ${chunkId}`)
    return this.scoreTerms(section, new Set(tokenize(query)))
  }

  private scoreTerms(section: IndexedSection, terms: Set<string>) {
    const matches = []
    for (const term of terms) {
      const occurrences = section.occurrences.get(term)
      if (!occurrences) continue

      // Inverse document frequency (IDF). A rare word carries more information.
      const sections = this.sectionsContaining.get(term)!
      const rarity = Math.log(1 + (this.sections.length - sections + 0.5) / (sections + 0.5))

      // k1 limits the benefit of repetition. b adjusts for longer sections.
      const lengthAdjustment = 1 - this.b + (this.b * section.length) / this.averageLength
      const frequency = (occurrences * (this.k1 + 1)) / (occurrences + this.k1 * lengthAdjustment)
      matches.push({ term, occurrences, sections, score: rarity * frequency })
    }
    return matches
  }
}
