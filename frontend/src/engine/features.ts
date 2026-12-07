// Etapa 13: resumos (map-reduce) e questionários validados (RF08, RF09, RF10), edição web.
import { RAG } from './config'
import { rerank } from './models'
import { EngineError, generate, logEvents, outputOk, retrieve, verify, type Cited } from './rag'
import * as store from './store'
import type { ChunkRec, SessionRec } from './store'

const GROUP_TOKENS = 1500
const MAX_GROUPS = 3
const LEVELS = ['curto', 'medio', 'detalhado']

type T = ChunkRec & { tid: string }
const wire = (c: T) => ({ id: c.tid, filename: c.filename, page: c.page, section: c.section, text: c.text, flagged: c.flagged })
const src = (c: T) => ({ chunk_id: c.id, filename: c.filename, page: c.page, section: c.section })
const corrId = () => crypto.randomUUID().replace(/-/g, '').slice(0, 12)

async function gate() {
  if (!(await store.bump('g', RAG.quotas.generationsPerSessionDay)))
    throw new EngineError(`Limite diário de ${RAG.quotas.generationsPerSessionDay} resumos/questionários por sessão atingido. ` +
      'Isso não é uma falha: o limite protege o custo do serviço. Tente novamente amanhã.', 429, 'limite')
}

// ------------------------------------------------------------------ resumo
export async function summarize(session: SessionRec, level: string, documentId?: string | null, theme?: string | null) {
  const corr = corrId()
  const t0 = performance.now()
  if (!LEVELS.includes(level)) throw new EngineError('Nível inválido. Use curto, medio ou detalhado.')
  let chunks: ChunkRec[]
  let total: number
  if (theme) {
    const { ranked } = await retrieve(theme.slice(0, 300))
    chunks = ranked.slice(0, 8).filter(c => c.score >= RAG.retrieval.tau)
    if (!chunks.length) return { refused: true, message: 'Não encontrei nos seus materiais conteúdo sobre esse tema.', points: [], used_chunks: 0, total_chunks: 0, corr_id: corr }
    chunks.sort((a, b) => a.filename.localeCompare(b.filename) || a.ord - b.ord)
    total = chunks.length // só os trechos relevantes ao tema; o aviso "X de Y" trata do corte por orçamento
  } else {
    chunks = (await store.getAll<ChunkRec>('chunks')).filter(c => c.docId === documentId).sort((a, b) => a.ord - b.ord)
    if (!chunks.length) throw new EngineError('Documento não encontrado ou ainda não processado.')
    total = chunks.length
  }
  await gate()
  // Seleciona trechos espaçados quando o material excede o orçamento (informado ao usuário: usados/total)
  const budget = GROUP_TOKENS * MAX_GROUPS
  const sum = chunks.reduce((a, c) => a + c.nTokens, 0)
  if (sum > budget) {
    const nFit = Math.max(1, Math.floor(chunks.length * budget / sum))
    const step = chunks.length / nFit
    chunks = Array.from({ length: nFit }, (_, i) => chunks[Math.floor(i * step)])
  }
  const tagged: T[] = chunks.map((c, i) => ({ ...c, tid: `T${i + 1}` }))
  const byTid = new Map(tagged.map(c => [c.tid, c]))
  const groups: T[][] = []
  let cur: T[] = [], ct = 0
  for (const c of tagged) {
    if (cur.length && ct + c.nTokens > GROUP_TOKENS) { groups.push(cur); cur = []; ct = 0 }
    cur.push(c); ct += c.nTokens
  }
  if (cur.length) groups.push(cur)
  let tokens = 0
  let final: Cited[] = []
  let blocked = false
  if (groups.length > 1) {
    const partial: Cited[] = []
    for (const [i, g] of groups.slice(0, MAX_GROUPS).entries()) {
      const r = await generate({ task: 'summary', map: true, first: i === 0, level, chunks: g.map(wire), corr_id: corr })
      tokens += r.tokens; blocked ||= r.blocked
      partial.push(...(r.data?.points || []))
    }
    const r = await generate({ task: 'summary', level, partials: partial, corr_id: corr })
    tokens += r.tokens; blocked ||= r.blocked
    final = r.data?.points || []
  } else {
    const r = await generate({ task: 'summary', level, chunks: groups[0].map(wire), corr_id: corr })
    tokens += r.tokens; blocked ||= r.blocked
    final = r.data?.points || []
  }
  const { kept, stats } = await verify(final, tagged)
  const ok = blocked ? [] : kept.filter(k => outputOk(k.text))
  const points = ok.map(k => ({ text: k.text, sources: k.citations.map(t => src(byTid.get(t)!)) }))
  logEvents([{ kind: 'summary', corr_id: corr, anon_session: session.anon_id, ok: true, latency_ms: performance.now() - t0,
    tokens, cited: points.length > 0, detail: { level, scope: theme ? 'tema' : 'documento', used_chunks: tagged.length, total_chunks: total, ...stats } }])
  return { refused: !points.length, points, level, used_chunks: tagged.length, total_chunks: total, corr_id: corr,
    message: points.length ? undefined : 'Não foi possível produzir um resumo verificável. Tente novamente.' }
}

// ------------------------------------------------------------------ questionário
const norm = (s: string) => (s.toLowerCase().match(/[\p{L}\p{N}_]+/gu) || []).join(' ')
// Remove rótulos que o modelo às vezes copia do caderno ("AA texto", "B) texto"); a interface já numera as alternativas
export const stripLabel = (o: string) => o.replace(/^\s*(?:([A-E])\1|[A-Ea-e]\s*[).:\-–])\s+/, '').trim()
const jacc = (a: string, b: string) => {
  const sa = new Set(norm(a).split(' ')), sb = new Set(norm(b).split(' '))
  return [...sa].filter(x => sb.has(x)).length / Math.max(1, new Set([...sa, ...sb]).size)
}

type Item = { stem: string; options: string[]; correct_index: number; explanation: string; source_tid: string }

/** Escore do reranqueador para "enunciado + alternativa" contra o trecho-fonte, uma alternativa por vez. */
export async function scoreOptions(stem: string, opts: string[], chunk: string) {
  const scores: number[] = []
  for (const o of opts) scores.push((await rerank(`${stem} ${o}`, [chunk]))[0])
  return scores
}

/** Descarta itens mal formados, duplicados, ambíguos ou cuja resposta não é confirmada pelo trecho. */
export async function validateQuestions(qs: any[], byTid: Map<string, { text: string }>, n: number, margin = RAG.quiz.ambiguityMargin) {
  const stats = { generated: qs.length, malformed: 0, duplicate: 0, unsupported: 0, ambiguous: 0 }
  const out: Item[] = []
  for (const q of qs) {
    const opts = (Array.isArray(q?.options) ? q.options : []).map((o: unknown) => stripLabel(String(o)))
    const ci = q?.correct_index
    const stem = String(q?.stem || '').trim()
    if (opts.length !== 5 || !Number.isInteger(ci) || ci < 0 || ci > 4 || !byTid.has(q.source) || !stem ||
      new Set(opts.map(norm)).size !== 5 || ![stem, ...opts, String(q.explanation || '')].every(outputOk)) { stats.malformed++; continue }
    if (out.some(o => jacc(stem, o.stem) > 0.7)) { stats.duplicate++; continue }
    const scores = await scoreOptions(stem, opts, byTid.get(q.source)!.text)
    if (scores[ci] < RAG.retrieval.tau) { stats.unsupported++; continue }
    // Ambígua: alguma alternativa errada é sustentada pelo trecho tanto quanto a correta (ou mais), além da margem
    if (scores.some((s, j) => j !== ci && s > scores[ci] + margin)) { stats.ambiguous++; continue }
    out.push({ stem, options: opts, correct_index: ci, explanation: String(q.explanation || '').trim(), source_tid: q.source })
    if (out.length >= n) break
  }
  return { items: out, stats }
}

/** Sorteia até 4 trechos (≥ 120 tokens, não sinalizados) dentro de 2.000 tokens e os rotula T1..Tn. */
export async function pickQuizChunks() {
  const docs = new Set((await store.getAll<store.DocRec>('docs')).filter(d => d.status === 'concluido').map(d => d.id))
  const rows = (await store.getAll<ChunkRec>('chunks')).filter(c => docs.has(c.docId) && !c.flagged && c.nTokens > 120)
  if (!rows.length) throw new EngineError('Não há conteúdo processado suficiente para gerar um questionário.')
  for (let i = rows.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [rows[i], rows[j]] = [rows[j], rows[i]] }
  const picked: ChunkRec[] = []
  let used = 0
  for (const r of rows) {
    if (used + r.nTokens > 2000) continue
    picked.push(r); used += r.nTokens
    if (picked.length >= 4) break
  }
  picked.sort((a, b) => a.filename.localeCompare(b.filename) || a.ord - b.ord)
  const tagged: T[] = picked.map((c, i) => ({ ...c, tid: `T${i + 1}` }))
  return { tagged, byTid: new Map(tagged.map(c => [c.tid, c])), wired: tagged.map(wire) }
}

export async function makeQuiz(session: SessionRec, n: number) {
  const corr = corrId()
  const t0 = performance.now()
  n = Math.max(5, Math.min(10, Math.floor(n) || 5))
  const { byTid, wired } = await pickQuizChunks()
  await gate()
  const r = await generate({ task: 'quiz', n, chunks: wired, corr_id: corr })
  const { items, stats } = r.blocked ? { items: [], stats: { generated: 0, malformed: 0, duplicate: 0, unsupported: 0, ambiguous: 0 } }
    : await validateQuestions(r.data?.questions || [], byTid, n)
  if (items.length < 5) {
    logEvents([{ kind: 'quiz', corr_id: corr, anon_session: session.anon_id, ok: false, tokens: r.tokens, error: 'poucos_itens_validos', detail: stats }])
    throw new EngineError(`Só ${items.length} questões passaram na validação automática (mínimo 5): de ${stats.generated} geradas, ` +
      `${stats.duplicate} duplicadas, ${stats.ambiguous} ambíguas, ${stats.unsupported} sem apoio no trecho e ${stats.malformed} ` +
      'mal formadas foram descartadas. Tente gerar novamente.', 422)
  }
  const quiz = { id: corr, created: Date.now(), items: items.map(it => ({ ...it, source: src(byTid.get(it.source_tid)!) })) }
  await store.put('quizzes', quiz)
  logEvents([{ kind: 'quiz', corr_id: corr, anon_session: session.anon_id, ok: true, latency_ms: performance.now() - t0, tokens: r.tokens, detail: stats }])
  // O gabarito não é exposto à interface antes do envio das respostas
  return { quiz_id: quiz.id, corr_id: corr, validation: stats, questions: items.map((it, i) => ({ n: i + 1, stem: it.stem, options: it.options })) }
}

export async function gradeQuiz(quizId: string, answers: (number | null)[]) {
  const q = await store.get<{ id: string; items: (Item & { source: ReturnType<typeof src> })[] }>('quizzes', quizId)
  if (!q) throw new EngineError('Questionário não encontrado nesta sessão.', 404)
  let score = 0
  const results = q.items.map((it, i) => {
    const a = answers[i] ?? null
    const correct = a === it.correct_index
    if (correct) score++
    return { n: i + 1, your_answer: a, correct_index: it.correct_index, correct, explanation: it.explanation, source: it.source }
  })
  return { score, total: q.items.length, results }
}
