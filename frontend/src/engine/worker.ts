/// <reference lib="webworker" />
// Web Worker do motor local: modelos, índice e fluxo RAG rodam fora da thread da interface.
import { RAG } from './config'
import type { Unit } from './extract'
import { makeQuiz, gradeQuiz, summarize } from './features'
import { chunkUnits } from './ingest'
import { configureThreads, embedder, embedPassages, reranker, setProgress } from './models'
import { answer, EngineError, invalidate, logEvents } from './rag'
import * as store from './store'
import type { ChunkRec, DocRec } from './store'

declare const self: DedicatedWorkerGlobalScope

configureThreads(self.crossOriginIsolated ? Math.min(4, Math.max(1, (navigator.hardwareConcurrency || 2) - 1)) : 1)

const status = (s: Record<string, unknown>) => self.postMessage({ type: 'status', ...s })
setProgress(p => status({ phase: 'download', model: p.model, loaded: p.loaded, total: p.total }))

async function session() {
  const s = await store.currentSession()
  if (!s) throw new EngineError('Sessão expirada ou inexistente. Inicie uma nova sessão.', 401, 'sessao')
  return s
}

let warm: Promise<void> | null = null
function warmup() {
  warm ??= (async () => {
    status({ phase: 'loading', model: 'embeddings' })
    await embedder()
    status({ phase: 'loading', model: 'reranqueador' })
    await reranker()
    status({ phase: 'ready' })
  })().catch(e => { warm = null; status({ phase: 'error', message: String(e?.message || e) }); throw e })
  return warm
}

// ------------------------------------------------------------------ fila de indexação (etapas 4 a 6)
const queue: { doc: DocRec; units: Unit[] }[] = []
let running = false

async function processQueue() {
  if (running) return
  running = true
  while (queue.length) {
    const { doc, units } = queue.shift()!
    const t0 = performance.now()
    try {
      await embedder()
      let t = performance.now()
      const chunks = await chunkUnits(units)
      const segment_ms = Math.round(performance.now() - t)
      if (!chunks.length) throw new EngineError('Nenhum texto aproveitável foi encontrado no arquivo.')
      doc.status = 'processando'; doc.n_chunks = chunks.length
      await store.put('docs', doc)
      t = performance.now()
      let done = 0
      const vecs = await embedPassages(chunks.map(c => c.text), () => {
        done++
        if (done % 5 === 0) status({ phase: 'indexing', doc: doc.id, done, total: chunks.length })
      })
      const embed_ms = Math.round(performance.now() - t)
      const first = await store.nextChunkIds(chunks.length)
      const recs: ChunkRec[] = chunks.map((c, i) => ({
        id: first + i, docId: doc.id, filename: doc.filename, ord: c.ord, page: c.page, section: c.section,
        text: c.text, nTokens: c.nTokens, flagged: c.flagged, embedding: vecs[i],
      }))
      if (!(await store.get('docs', doc.id))) continue // excluído durante o processamento
      await store.putMany('chunks', recs)
      doc.status = 'concluido'
      doc.timings = { extract_ms: doc.timings?.extract_ms ?? 0, segment_ms, embed_ms, total_ms: Math.round(performance.now() - t0) + (doc.timings?.extract_ms ?? 0) }
      await store.put('docs', doc)
      invalidate()
      const s = await store.currentSession()
      logEvents([{ kind: 'ingest', corr_id: doc.id.slice(0, 12), anon_session: s?.anon_id, ok: true, latency_ms: doc.timings.total_ms,
        detail: { kind: doc.kind, size_kb: Math.round(doc.size_bytes / 1024), pages: doc.pages, chunks: recs.length, ...doc.timings } }])
    } catch (e: any) {
      doc.status = 'erro'
      doc.error = e instanceof EngineError ? e.message : 'Falha ao processar o arquivo neste navegador. Tente novamente.'
      if (await store.get('docs', doc.id)) await store.put('docs', doc)
    }
  }
  running = false
}

// ------------------------------------------------------------------ operações expostas à interface
const ops: Record<string, (...a: any[]) => Promise<unknown>> = {
  async getSession() {
    const s = await store.currentSession()
    if (!s) throw new EngineError('Sem sessão.', 401, 'sessao')
    warmup().catch(() => {})
    return info(s)
  },
  async startSession() {
    const s = await store.newSession()
    invalidate()
    warmup().catch(() => {})
    return info(s)
  },
  async endSession() {
    await store.wipeAll(); invalidate(); queue.length = 0
    return { ok: true }
  },
  async listDocs() {
    await session()
    const docs = (await store.getAll<DocRec>('docs')).sort((a, b) => a.created_at.localeCompare(b.created_at))
    // documentos que estavam na fila quando a aba foi fechada não são retomados: o usuário é avisado
    return { documents: docs.map(d => (d.status === 'processando' || d.status === 'aguardando') && !running && !queue.some(q => q.doc.id === d.id)
      ? { ...d, status: 'erro', error: 'O processamento foi interrompido (a página foi fechada). Remova e envie o arquivo novamente.' } : d) }
  },
  async ingest(meta: { filename: string; kind: string; size_bytes: number; pages: number; extract_ms: number }, units: Unit[]) {
    await session()
    const docs = await store.getAll<DocRec>('docs')
    if (docs.filter(d => d.status !== 'erro').length >= RAG.ingestion.maxFiles)
      throw new EngineError(`Limite de ${RAG.ingestion.maxFiles} arquivos por sessão atingido.`)
    const doc: DocRec = { id: crypto.randomUUID(), filename: meta.filename.slice(0, 150), kind: meta.kind, size_bytes: meta.size_bytes,
      status: 'aguardando', error: null, pages: meta.pages, n_chunks: null, created_at: new Date().toISOString(),
      timings: { extract_ms: meta.extract_ms } }
    await store.put('docs', doc)
    queue.push({ doc, units })
    processQueue()
    return { id: doc.id }
  },
  async loadSample(url: string) {
    await session()
    const docs = await store.getAll<DocRec>('docs')
    if (docs.some(d => d.filename.startsWith('Enem2023'))) throw new EngineError('O material de exemplo já foi carregado.')
    const r = await fetch(url)
    if (!r.ok) throw new EngineError('Não foi possível baixar o material de exemplo.', 503, 'falha_tecnica')
    const sample: { filename: string; pages: number; size_bytes: number; model: string; chunks: any[] } = await r.json()
    if (sample.model !== RAG.models.embedding) throw new EngineError('Índice de exemplo incompatível com o modelo atual.', 500, 'falha_tecnica')
    const doc: DocRec = { id: crypto.randomUUID(), filename: sample.filename, kind: 'pdf', size_bytes: sample.size_bytes, status: 'concluido',
      error: null, pages: sample.pages, n_chunks: sample.chunks.length, created_at: new Date().toISOString() }
    const first = await store.nextChunkIds(sample.chunks.length)
    const recs: ChunkRec[] = sample.chunks.map((c, i) => {
      const bin = atob(c.e)
      const bytes = new Uint8Array(bin.length)
      for (let j = 0; j < bin.length; j++) bytes[j] = bin.charCodeAt(j)
      return { id: first + i, docId: doc.id, filename: doc.filename, ord: c.ord, page: c.page, section: c.section, text: c.text,
        nTokens: c.n, flagged: c.f, embedding: new Float32Array(bytes.buffer) }
    })
    await store.putMany('chunks', recs)
    await store.put('docs', doc)
    invalidate()
    return { results: [{ filename: doc.filename, accepted: true }] }
  },
  async deleteDoc(id: string) {
    await session()
    await store.del('docs', id); await store.deleteChunksOf(id)
    await store.clear('messages') // respostas antigas poderiam citar trechos removidos
    invalidate()
    return { ok: true }
  },
  async chunk(id: number) {
    await session()
    const c = await store.get<ChunkRec>('chunks', id)
    if (!c) throw new EngineError('Trecho não encontrado (o documento pode ter sido removido).', 404)
    return { id: c.id, content: c.text, page: c.page, section: c.section, filename: c.filename }
  },
  async ask(question: string) {
    const s = await session()
    await warmup()
    return answer(question, s)
  },
  async history() {
    await session()
    const ms = (await store.getAll<store.MsgRec>('messages')).sort((a, b) => a.ts - b.ts)
    return { messages: ms.map(m => m.role === 'user' ? { id: m.id, role: 'user', text: m.content.text } : { id: m.id, role: 'assistant', ...m.content }) }
  },
  async clearHistory() { await session(); await store.clear('messages'); return { ok: true } },
  async feedback(msgId: string, useful: boolean, reason?: string) {
    const s = await session()
    const m = await store.get<store.MsgRec>('messages', msgId)
    if (!m) throw new EngineError('Mensagem não encontrada.', 404)
    if (m.content.feedback) throw new EngineError('Você já avaliou esta resposta.', 409)
    m.content.feedback = useful ? 'util' : 'nao_util'
    await store.put('messages', m)
    await logEvents([{ kind: 'feedback', corr_id: m.content.corr_id, anon_session: s.anon_id, ok: true, rating: m.content.feedback,
      reason: useful ? null : reason || 'outro', refused: !!m.content.refused, cited: (m.content.citations || []).length > 0 }])
    return { ok: true }
  },
  async summary(level: string, documentId?: string, theme?: string) { const s = await session(); await warmup(); return summarize(s, level, documentId, theme) },
  async quiz(n: number) { const s = await session(); await warmup(); return makeQuiz(s, n) },
  async submitQuiz(id: string, answers: (number | null)[]) { await session(); return gradeQuiz(id, answers) },
}

function info(s: store.SessionRec) {
  return { ...s, retention_hours: RAG.retention.sessionTtlHours,
    limits: { max_files: RAG.ingestion.maxFiles, max_file_mb: RAG.ingestion.maxFileMb, questions_per_day: RAG.quotas.questionsPerSessionDay } }
}

self.onmessage = async (ev: MessageEvent<{ id: number; op: string; args: unknown[] }>) => {
  const { id, op, args } = ev.data
  try {
    const fn = ops[op]
    if (!fn) throw new EngineError(`Operação desconhecida: ${op}`, 400)
    self.postMessage({ type: 'reply', id, ok: true, result: await fn(...args) })
  } catch (e: any) {
    const err = e instanceof EngineError ? { message: e.message, status: e.status, kind: e.kind, corrId: e.corrId }
      : { message: 'Erro inesperado no processamento local. Recarregue a página e tente novamente.', status: 500, kind: 'falha_tecnica' }
    if (!(e instanceof EngineError)) console.error(e)
    self.postMessage({ type: 'reply', id, ok: false, error: err })
  }
}
