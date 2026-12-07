// Etapa 8: busca híbrida (vetorial por cosseno + lexical BM25 em português) fundida por RRF (k = 60).
import { RAG } from './config'
import { cosine } from './models'

import type { ChunkRec } from './store'

export type IndexedChunk = ChunkRec
export type Candidate = IndexedChunk & { rrf: number; denseRank: number | null; lexRank: number | null; score?: number }

export const STOP = new Set(`a o e é de da do das dos em no na nos nas um uma uns umas para por com sem que qual quais quem como
onde quando porque porquê se ao aos à às ou mas mais menos muito pouco já não sim seu sua seus suas ele ela eles elas isso
isto esse essa este esta aquele aquela texto segundo sobre entre the of and são foi ser está pelo pela pelos pelas`.split(/\s+/))

const strip = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '')

/** Normalização + radicalização leve para português (aproxima o dicionário 'portuguese' do PostgreSQL). */
export function terms(text: string): string[] {
  const out: string[] = []
  for (const raw of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) || []) {
    if (raw.length < 3 || STOP.has(raw)) continue
    let w = strip(raw)
    for (const [suf, rep] of [['coes', 'cao'], ['soes', 'sao'], ['oes', 'ao'], ['aes', 'ao'], ['ais', 'al'], ['eis', 'el'],
      ['mente', ''], ['res', 'r'], ['zes', 'z'], ['ns', 'm'], ['s', '']] as const) {
      if (w.length > suf.length + 3 && w.endsWith(suf)) { w = w.slice(0, -suf.length) + rep; break }
    }
    if (w.length > 4 && /[aeo]$/.test(w)) w = w.slice(0, -1)
    out.push(w)
  }
  return out
}

export class LexicalIndex {
  private df = new Map<string, number>()
  private tf: Map<string, number>[] = []
  private len: number[] = []
  private avg = 0
  constructor(private chunks: IndexedChunk[]) {
    for (const c of chunks) {
      const m = new Map<string, number>()
      const ts = terms(c.text)
      ts.forEach(t => m.set(t, (m.get(t) || 0) + 1))
      m.forEach((_, t) => this.df.set(t, (this.df.get(t) || 0) + 1))
      this.tf.push(m); this.len.push(ts.length)
    }
    this.avg = this.len.reduce((a, b) => a + b, 0) / Math.max(1, this.len.length)
  }
  search(query: string, k: number): number[] {
    const q = [...new Set(terms(query))]
    const N = this.chunks.length, k1 = 1.2, b = 0.75
    const scores = this.tf.map((m, i) => {
      let s = 0
      for (const t of q) {
        const f = m.get(t); if (!f) continue
        const df = this.df.get(t) || 0
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5))
        s += idf * (f * (k1 + 1)) / (f + k1 * (1 - b + b * this.len[i] / (this.avg || 1)))
      }
      return s
    })
    return scores.map((s, i) => [s, i] as const).filter(([s]) => s > 0).sort((a, b) => b[0] - a[0]).slice(0, k).map(([, i]) => i)
  }
}

export function hybridSearch(chunks: IndexedChunk[], lex: LexicalIndex, qv: Float32Array, question: string): Candidate[] {
  const cfg = RAG.retrieval
  const dense = chunks.map((c, i) => [cosine(qv, c.embedding), i] as const).sort((a, b) => b[0] - a[0])
    .slice(0, cfg.candidatesPerSearch).map(([, i]) => i)
  const lexical = lex.search(question, cfg.candidatesPerSearch)
  const scores = new Map<number, number>()
  dense.forEach((i, r) => scores.set(i, (scores.get(i) || 0) + 1 / (cfg.rrfK + r + 1)))
  lexical.forEach((i, r) => scores.set(i, (scores.get(i) || 0) + 1 / (cfg.rrfK + r + 1)))
  return [...scores.entries()].sort((a, b) => b[1] - a[1]).slice(0, cfg.fusedTop).map(([i, s]) => ({
    ...chunks[i], rrf: s, denseRank: dense.indexOf(i) >= 0 ? dense.indexOf(i) : null,
    lexRank: lexical.indexOf(i) >= 0 ? lexical.indexOf(i) : null,
  }))
}
