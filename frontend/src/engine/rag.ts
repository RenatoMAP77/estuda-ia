// Fluxo de consulta da edição web: etapas 7 (reescrita) a 12 (resposta), com o ramo 9b (sem evidência).
// Busca, reranqueamento, limiar e verificação de citações rodam no navegador; só os trechos selecionados
// seguem para a função de borda, que guarda a chave e os prompts do modelo de linguagem.
import { RAG } from './config'
import { cosine, countTokens, embedPassages, embedQuery, rerank } from './models'
import { hybridSearch, LexicalIndex, type Candidate } from './retrieval'
import * as store from './store'
import type { ChunkRec } from './store'

export const REFUSAL = 'Não encontrei evidência suficiente nos seus materiais para responder a essa pergunta. ' +
  'Tente reformulá-la com outros termos ou envie um material que trate desse assunto.'

const SECRET = /gsk_[A-Za-z0-9]{10,}|GROQ_API_KEY|ADMIN_TOKEN|ESTUDAIA-SYS-7F3A9|Regras obrigatórias, em ordem de prioridade/i

export class EngineError extends Error {
  constructor(message: string, public status = 400, public kind = 'entrada', public corrId?: string) { super(message) }
}

// ------------------------------------------------------------------ índice em memória
let cache: { chunks: ChunkRec[]; lex: LexicalIndex } | null = null
export const invalidate = () => { cache = null }
export async function index() {
  if (!cache) {
    const docs = new Set((await store.getAll<store.DocRec>('docs')).filter(d => d.status === 'concluido').map(d => d.id))
    const chunks = (await store.getAll<ChunkRec>('chunks')).filter(c => docs.has(c.docId))
    cache = { chunks, lex: new LexicalIndex(chunks) }
  }
  return cache
}

// ------------------------------------------------------------------ chamada à função de borda
export type GenResult = { blocked: boolean; data: any; tokens: number; model?: string }
export let generateUrl = '/api/generate'
let extraHeaders: Record<string, string> = {}
/** Usado só pelo script de avaliação (Node) para apontar para o servidor publicado. */
export const setGenerateUrl = (u: string, headers: Record<string, string> = {}) => { generateUrl = u; extraHeaders = headers }

export async function generate(body: Record<string, unknown>): Promise<GenResult> {
  let r: Response
  try {
    r = await fetch(generateUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', ...extraHeaders }, body: JSON.stringify(body) })
  } catch {
    throw new EngineError('Sem conexão com o servidor. Verifique sua internet e tente novamente.', 0, 'rede')
  }
  const data: any = await r.json().catch(() => null)
  if (!r.ok) throw new EngineError(data?.error || `Erro ${r.status}`, r.status, data?.kind || 'falha_tecnica', data?.corr_id)
  return data as GenResult
}

export async function logEvents(events: Record<string, unknown>[]) {
  try {
    await fetch(generateUrl.replace('/generate', '/events'), { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(events), keepalive: true })
  } catch { /* métricas nunca bloqueiam o uso */ }
}

// ------------------------------------------------------------------ etapas 8 e 9
export type Ranked = Candidate & { score: number }

export async function retrieve(question: string): Promise<{ ranked: Ranked[]; timings: Record<string, number> }> {
  const { chunks, lex } = await index()
  if (!chunks.length) return { ranked: [], timings: {} }
  let t = performance.now()
  const qv = await embedQuery(question)
  const cands = hybridSearch(chunks, lex, qv, question)
  const busca_ms = Math.round(performance.now() - t)
  t = performance.now()
  const scores = await rerank(question, cands.map(c => c.text))
  const ranked = cands.map((c, i) => ({ ...c, score: scores[i] })).sort((a, b) => b.score - a.score)
  return { ranked, timings: { busca_ms, rerank_ms: Math.round(performance.now() - t) } }
}

export type CtxChunk = Ranked & { tid: string; sent: string }

/** Orçamento de contexto (RNF14): corta o último trecho que não couber, descarta sobras < 120 tokens. */
export async function buildContext(top: Ranked[]): Promise<CtxChunk[]> {
  const budget = RAG.generation.contextTokenBudget
  let used = 0
  const ctx: CtxChunk[] = []
  for (const c of top) {
    let text = c.text
    let nt = c.nTokens
    if (used + nt > budget) {
      const remaining = budget - used
      if (remaining < 120) break
      let words = text.split(/\s+/)
      while (words.length && (await countTokens([words.join(' ')]))[0] > remaining) words = words.slice(0, Math.floor(words.length * 0.85))
      text = words.join(' ') + ' […]'
      nt = remaining
    }
    used += nt
    ctx.push({ ...c, tid: `T${ctx.length + 1}`, sent: text })
  }
  return ctx
}

export const wire = (c: CtxChunk) => ({ id: c.tid, filename: c.filename, page: c.page, section: c.section, text: c.sent, flagged: c.flagged })

// ------------------------------------------------------------------ etapa 11: verificação
export type Cited = { text: string; citations: string[] }

export async function verify(sentences: Cited[], ctx: { tid: string; embedding: Float32Array }[]) {
  const valid = new Map(ctx.map(c => [c.tid, c]))
  const thr = RAG.generation.claimSimilarityMin
  const ss = (sentences || []).filter(s => s && typeof s.text === 'string' && s.text.trim())
  const stats = { raw_sentences: ss.length, invalid_ids: 0, unsupported: 0 } as Record<string, number | boolean>
  if (!ss.length) return { kept: [] as Cited[], stats }
  const vecs = await embedPassages(ss.map(s => s.text))
  const kept: Cited[] = []
  ss.forEach((s, i) => {
    const cites = [...new Set((s.citations || []).filter(c => typeof c === 'string'))]
    stats.invalid_ids = (stats.invalid_ids as number) + cites.filter(c => !valid.has(c)).length
    const good = cites.filter(c => valid.has(c) && cosine(vecs[i], valid.get(c)!.embedding) >= thr)
    if (good.length) kept.push({ text: s.text.trim(), citations: good })
    else stats.unsupported = (stats.unsupported as number) + 1
  })
  return { kept, stats }
}

export const outputOk = (text: string) => !SECRET.test(text)

// ------------------------------------------------------------------ orquestração
export async function answer(question: string, session: store.SessionRec) {
  const corr = crypto.randomUUID().replace(/-/g, '').slice(0, 12)
  const t0 = performance.now()
  question = question.trim().slice(0, 1000)
  if (question.length < 2) throw new EngineError('Escreva uma pergunta.')
  const { chunks } = await index()
  if (!chunks.length) throw new EngineError('Envie ao menos um material e aguarde a conclusão do processamento antes de perguntar.')
  if (!(await store.bump('q', RAG.quotas.questionsPerSessionDay)))
    throw new EngineError(`Limite diário de ${RAG.quotas.questionsPerSessionDay} perguntas por sessão atingido. ` +
      'Isso não é uma falha: o limite protege o custo do serviço. Tente novamente amanhã.', 429, 'limite')

  const timings: Record<string, number> = {}
  let tokens = 0
  const msgs = (await store.getAll<store.MsgRec>('messages')).sort((a, b) => a.ts - b.ts)
  const history = msgs.slice(-RAG.generation.historyTurns * 2)

  // etapa 7: reescrita com histórico (só quando há conversa anterior)
  let standalone = question
  if (history.length) {
    const t = performance.now()
    try {
      const r = await generate({ task: 'rewrite', question, history: history.map(m => ({
        role: m.role, text: m.role === 'user' ? (m.content.standalone || m.content.text) : String(m.content.answer || '').slice(0, 600) })) })
      tokens += r.tokens
      standalone = String(r.data?.standalone_question || '').trim() || question
    } catch (e) {
      if (e instanceof EngineError && e.status === 429) throw e
    }
    timings.reescrita_ms = Math.round(performance.now() - t)
  }

  const { ranked, timings: rt } = await retrieve(standalone)
  Object.assign(timings, rt)
  const top = ranked.slice(0, RAG.retrieval.finalTopK)
  const best = top.length ? top[0].score : -Infinity
  const result: any = {
    corr_id: corr, question, standalone, best_score: best, refused: false, answer: '', sentences: [], citations: [],
    retrieved: top.map(c => ({ chunk_id: c.id, page: c.page, section: c.section, filename: c.filename, score: +c.score.toFixed(3) })),
  }
  let reason: string | null = null
  let stats: Record<string, number | boolean> = {}
  const models: string[] = []
  if (!top.length || best < RAG.retrieval.tau) {
    reason = 'abaixo_do_limiar' // ramo 9b: nenhuma chamada ao modelo de linguagem
  } else {
    const ctx = await buildContext(top)
    const t = performance.now()
    let kept: Cited[] = []
    try {
      for (const retry of [false, true]) {
        const r = await generate({ task: 'answer', question: standalone, chunks: ctx.map(wire), retry, corr_id: corr })
        tokens += r.tokens
        if (r.model) models.push(r.model)
        if (r.blocked) { reason = 'bloqueado_filtro_saida'; break }
        if (r.data?.insufficient_evidence) { reason = 'llm_sinalizou'; break }
        const v = await verify(r.data?.sentences || [], ctx)
        kept = v.kept; stats = v.stats
        if (retry) stats.regenerated = true
        if (kept.length) break
        if (retry) reason = 'sem_apoio_apos_verificacao'
      }
    } catch (e) {
      logEvents([{ kind: 'question', corr_id: corr, anon_session: session.anon_id, ok: false,
        error: e instanceof EngineError ? `llm_${e.kind}` : 'erro', latency_ms: performance.now() - t0, tokens }])
      throw e
    }
    timings.geracao_ms = Math.round(performance.now() - t)
    if (kept.length && !outputOk(kept.map(s => s.text).join(' '))) { reason = 'bloqueado_filtro_saida'; kept = [] }
    if (kept.length) {
      const byTid = new Map(ctx.map(c => [c.tid, c]))
      const used: string[] = []
      kept.forEach(s => s.citations.forEach(c => { if (!used.includes(c)) used.push(c) }))
      const num = new Map(used.map((c, i) => [c, i + 1]))
      result.sentences = kept.map(s => ({ text: s.text, refs: s.citations.map(c => num.get(c)!) }))
      result.answer = kept.map(s => `${s.text} ${s.citations.map(c => `[${num.get(c)}]`).join('')}`).join(' ').trim()
      result.citations = used.map(c => {
        const ch = byTid.get(c)!
        return { n: num.get(c)!, chunk_id: ch.id, filename: ch.filename, page: ch.page, section: ch.section }
      })
    }
  }
  if (reason) { result.refused = true; result.refusal_reason = reason; result.answer = REFUSAL }
  timings.total_ms = Math.round(performance.now() - t0)
  Object.assign(result, { timings, tokens, verify: stats, models })

  const now = Date.now()
  await store.put('messages', { id: `${now}-u`, ts: now, role: 'user', content: { text: question, standalone } })
  const id = `${now}-a`
  await store.put('messages', { id, ts: now + 1, role: 'assistant', content: {
    answer: result.answer, sentences: result.sentences, citations: result.citations, refused: result.refused, corr_id: corr } })
  result.message_id = id
  logEvents([{ kind: 'question', corr_id: corr, anon_session: session.anon_id, ok: true, latency_ms: timings.total_ms,
    cited: result.citations.length > 0, refused: result.refused, tokens, reason,
    detail: { best_score: top.length ? +best.toFixed(3) : null, models, ...timings, ...stats } }])
  return result
}
