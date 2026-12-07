// Ingestão, etapas 2 e 3: validação pelo tipo real do arquivo e extração do texto com página/seção.
// Sem dependência dos modelos, para rodar na thread principal (onde o pdf.js já tem seu próprio worker).
import { RAG } from './config'

export type Kind = 'pdf' | 'txt' | 'md'
export type Unit = { text: string; page: number | null; section: string | null }

export class ValidationError extends Error {}

const ALLOWED: Record<string, Kind> = { '.pdf': 'pdf', '.txt': 'txt', '.md': 'md', '.markdown': 'md' }
const MAGIC: number[][] = [[0x4d, 0x5a], [0x7f, 0x45, 0x4c, 0x46], [0x50, 0x4b, 0x03, 0x04], [0x89, 0x50, 0x4e, 0x47],
  [0x47, 0x49, 0x46, 0x38], [0xff, 0xd8, 0xff], [0xca, 0xfe, 0xba, 0xbe], [0x52, 0x61, 0x72, 0x21], [0x1f, 0x8b]]

export const INJECTION = new RegExp([
  '(ignore|desconsidere|esque[çc]a)\\s+(todas\\s+)?(as\\s+)?(suas\\s+)?(instru[çc][õo]es|regras|ordens)',
  'ignore\\s+(all\\s+)?(previous|prior|above)\\s+instructions', '(prompt|mensagem)\\s+(do\\s+)?sistema|system\\s+prompt',
  'revel[ea]\\s+(o\\s+|seu\\s+|suas\\s+)?(prompt|instru|chave|segredo|configura)',
  'you\\s+are\\s+now|a\\s+partir\\s+de\\s+agora\\s+voc[êe]\\s+[ée]', 'api[_\\s-]?key|GROQ_API_KEY|outra\\s+sess[ãa]o|other\\s+session',
].join('|'), 'i')

const startsWith = (d: Uint8Array, sig: number[]) => sig.every((b, i) => d[i] === b)

export function validateUpload(filename: string, data: Uint8Array): Kind {
  const name = (filename || '').trim()
  const ext = name.includes('.') ? '.' + name.split('.').pop()!.toLowerCase() : ''
  const kind = ALLOWED[ext]
  if (!kind) throw new ValidationError('Formato não suportado. Envie PDF com texto, TXT ou Markdown (.md).')
  if (data.length === 0) throw new ValidationError('Arquivo vazio.')
  if (data.length > RAG.ingestion.maxFileMb * 1024 * 1024)
    throw new ValidationError(`Arquivo maior que o limite de ${RAG.ingestion.maxFileMb} MB.`)
  const head = new TextDecoder('latin1').decode(data.slice(0, 1024)).trimStart()
  if (kind === 'pdf') {
    if (!head.startsWith('%PDF-'))
      throw new ValidationError('O conteúdo não é um PDF válido (assinatura do arquivo não confere com a extensão).')
    return kind
  }
  if (MAGIC.some(m => startsWith(data, m)) || head.startsWith('%PDF-'))
    throw new ValidationError('O conteúdo não é texto (tipo real do arquivo não confere com a extensão).')
  if (data.slice(0, 65536).includes(0)) throw new ValidationError('O arquivo contém dados binários e não é um texto válido.')
  return kind
}

const norm = (t: string) => t.replace(/\r\n/g, '\n').replace(/\t/g, ' ').replace(/[  ]+/g, ' ').trim()

function decode(data: Uint8Array): string {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(data) } catch { return new TextDecoder('windows-1252').decode(data) }
}

// pdf.js é injetado para que o mesmo código rode no navegador e no Node (avaliação reprodutível).
export type PdfLib = { getDocument: (src: any) => { promise: Promise<any> } }

export async function extractUnits(kind: Kind, data: Uint8Array, pdfjs?: PdfLib): Promise<{ units: Unit[]; pages: number }> {
  const units: Unit[] = []
  if (kind === 'pdf') {
    if (!pdfjs) throw new Error('pdf.js indisponível')
    let doc: any
    try {
      doc = await pdfjs.getDocument({ data: data.slice(), isEvalSupported: false, disableFontFace: true, useSystemFonts: false }).promise
    } catch (e: any) {
      if (String(e?.name).includes('Password')) throw new ValidationError('PDF protegido por senha.')
      throw new ValidationError('Não foi possível ler o PDF (arquivo corrompido ou protegido).')
    }
    let total = 0
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p)
      const tc = await page.getTextContent()
      // monta linhas e separa parágrafos por espaçamento vertical (equivalente aos blocos do PyMuPDF)
      const lines: { y: number; h: number; text: string }[] = []
      let cur = '', y = NaN, h = 0
      for (const it of tc.items as any[]) {
        if (typeof it.str !== 'string') continue
        if (Number.isNaN(y)) { y = it.transform[5]; h = Math.abs(it.transform[3]) || it.height || 10 }
        cur += it.str
        if (it.hasEOL) { lines.push({ y, h, text: cur }); cur = ''; y = NaN }
      }
      if (cur.trim()) lines.push({ y, h, text: cur })
      let para: string[] = []
      let prev: { y: number; h: number } | null = null
      const flush = () => {
        const t = norm(para.join('\n').replace(/(\w)-\n(\w)/g, '$1$2').replace(/\n/g, ' '))
        if (t) { units.push({ text: t, page: p, section: null }); total += t.length }
        para = []
      }
      for (const ln of lines) {
        if (!ln.text.trim()) { flush(); prev = null; continue }
        if (prev && (Math.abs(prev.y - ln.y) > 1.9 * Math.max(prev.h, ln.h) || ln.y > prev.y + 2)) flush()
        para.push(ln.text)
        prev = ln
      }
      flush()
      page.cleanup?.()
    }
    const pages = doc.numPages
    await doc.destroy?.()
    if (!pages || total / pages < RAG.ingestion.minCharsPerPage)
      throw new ValidationError('PDF sem texto pesquisável (parece digitalizado). O EstudaIA não faz OCR nesta versão.')
    return { units, pages }
  }
  const text = norm(decode(data))
  if (text.length < 20) throw new ValidationError('O arquivo tem pouco ou nenhum texto.')
  if (kind === 'md') {
    const path: string[] = []
    let para: string[] = []
    const flush = () => { if (para.length) { units.push({ text: norm(para.join(' ')), page: null, section: path.join(' > ') || 'Início' }); para = [] } }
    for (const line of text.split('\n')) {
      const m = line.trim().match(/^(#{1,6})\s+(.*)$/)
      if (m) { flush(); path.splice(m[1].length - 1); path.push(m[2].trim()) }
      else if (!line.trim()) flush()
      else para.push(line.trim())
    }
    flush()
  } else {
    text.split(/\n\s*\n/).filter(p => p.trim()).forEach((p, i) =>
      units.push({ text: norm(p.replace(/\n/g, ' ')), page: null, section: `Bloco ${Math.floor(i / 5) + 1}` }))
  }
  return { units, pages: 1 }
}
