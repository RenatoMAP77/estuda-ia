// Ingestão, etapa 4: segmentação recursiva em trechos de ~500 tokens com sobreposição.
import { RAG } from './config'
import { INJECTION, type Unit } from './extract'
import { countTokens } from './models'

export type Chunk = Unit & { ord: number; nTokens: number; flagged: boolean }

// ------------------------------------------------------------------ segmentação
const SENT = /(?<=[.!?;:])\s+(?=[A-ZÁÉÍÓÚÂÊÔÃÕÀÇ0-9“"(])/

async function splitLong(text: string, max: number): Promise<string[]> {
  if ((await countTokens([text]))[0] <= max) return [text]
  const out: string[] = []
  let cur = ''
  for (let sent of text.split(SENT)) {
    if ((await countTokens([sent]))[0] > max) {
      const words = sent.split(/\s+/)
      let piece: string[] = []
      for (const w of words) {
        piece.push(w)
        if ((await countTokens([piece.join(' ')]))[0] >= max) { out.push(piece.slice(0, -1).join(' ')); piece = [w] }
      }
      sent = piece.join(' ')
    }
    const cand = (cur + ' ' + sent).trim()
    if (cur && (await countTokens([cand]))[0] > max) { out.push(cur); cur = sent } else cur = cand
  }
  if (cur) out.push(cur)
  return out.filter(o => o.trim())
}

/** Segmentação recursiva (títulos > parágrafos > frases), ~500 tokens e 15% de sobreposição.
 *  Os trechos não atravessam páginas (PDF) nem seções (Markdown), para manter a citação exata. */
export async function chunkUnits(units: Unit[]): Promise<Chunk[]> {
  const max = RAG.ingestion.chunkTokens
  const overlap = Math.floor(max * RAG.ingestion.chunkOverlap)
  type Piece = { text: string; tokens: number }
  const groups: { page: number | null; section: string | null; pieces: Piece[] }[] = []
  for (const u of units) {
    const last = groups[groups.length - 1]
    if (!last || last.page !== u.page || last.section !== u.section) groups.push({ page: u.page, section: u.section, pieces: [] })
    const parts = await splitLong(u.text, max)
    const counts = await countTokens(parts)
    parts.forEach((t, i) => groups[groups.length - 1].pieces.push({ text: t, tokens: counts[i] }))
  }
  const chunks: Omit<Chunk, 'ord' | 'nTokens' | 'flagged'>[] = []
  for (const g of groups) {
    let cur: Piece[] = []
    let curT = 0
    for (const p of g.pieces) {
      if (cur.length && curT + p.tokens > max) {
        chunks.push({ page: g.page, section: g.section, text: cur.map(x => x.text).join(' ') })
        let keep: Piece[] = [], kt = 0
        for (let i = cur.length - 1; i >= 0; i--) { if (kt + cur[i].tokens > overlap) break; keep.unshift(cur[i]); kt += cur[i].tokens }
        if (!keep.length && cur[cur.length - 1].tokens > overlap) {
          const tail = cur[cur.length - 1].text.split(/\s+/).slice(-Math.floor(overlap * 0.6)).join(' ')
          keep = [{ text: tail, tokens: (await countTokens([tail]))[0] }]; kt = keep[0].tokens
        }
        cur = keep; curT = kt
      }
      cur.push(p); curT += p.tokens
    }
    if (cur.length) {
      const text = cur.map(x => x.text).join(' ')
      const last = chunks[chunks.length - 1]
      if (last && last.page === g.page && last.section === g.section && curT < 40) last.text += ' ' + text
      else chunks.push({ page: g.page, section: g.section, text })
    }
  }
  const counts = await countTokens(chunks.map(c => c.text))
  return chunks.map((c, i) => ({ ...c, ord: i, nTokens: counts[i], flagged: INJECTION.test(c.text) }))
}
