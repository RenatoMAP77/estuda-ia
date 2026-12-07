import * as edge from './api.edge'

export type Doc = {
  id: string; filename: string; kind: string; size_bytes: number;
  status: 'aguardando' | 'processando' | 'concluido' | 'erro'; error: string | null;
  pages: number | null; n_chunks: number | null; created_at: string;
}
export type Citation = { n: number; chunk_id: number; filename: string; page: number | null; section: string | null }
export type Answer = {
  message_id?: string; corr_id: string; answer: string; refused: boolean;
  sentences: { text: string; refs: number[] }[]; citations: Citation[]; standalone?: string;
}
export type SessionInfo = {
  anon_id: string; created_at: string; expires_at: string; retention_hours: number;
  limits: { max_files: number; max_file_mb: number; questions_per_day: number }
}
export type Source = { chunk_id: number; filename: string; page: number | null; section: string | null }

export class ApiError extends Error {
  status: number; kind: string; corrId?: string
  constructor(msg: string, status: number, kind: string, corrId?: string) {
    super(msg); this.status = status; this.kind = kind; this.corrId = corrId
  }
}

async function req<T>(method: string, url: string, body?: unknown, form?: FormData): Promise<T> {
  let res: Response
  try {
    res = await fetch(url, {
      method, credentials: 'same-origin',
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: form ?? (body ? JSON.stringify(body) : undefined),
    })
  } catch {
    throw new ApiError('Sem conexão com o servidor. Verifique sua internet e tente novamente.', 0, 'rede')
  }
  let data: any = null
  try { data = await res.json() } catch { /* sem corpo */ }
  if (!res.ok) {
    const msg = data?.error || data?.detail?.[0]?.msg || data?.detail || `Erro ${res.status}`
    throw new ApiError(typeof msg === 'string' ? msg : 'Erro inesperado.', res.status, data?.kind || 'erro', data?.corr_id)
  }
  return data as T
}

const serverApi = {
  getSession: () => req<SessionInfo>('GET', '/api/session'),
  startSession: () => req<SessionInfo>('POST', '/api/session'),
  endSession: () => req('DELETE', '/api/session'),
  listDocs: () => req<{ documents: Doc[] }>('GET', '/api/documents'),
  upload: (files: File[]) => {
    const fd = new FormData(); files.forEach(f => fd.append('files', f))
    return req<{ results: { filename: string; accepted: boolean; error?: string }[] }>('POST', '/api/documents', undefined, fd)
  },
  loadSample: () => req<{ results: { filename: string; accepted: boolean; error?: string }[] }>('POST', '/api/documents/sample'),
  deleteDoc: (id: string) => req('DELETE', `/api/documents/${id}`),
  ask: (question: string) => req<Answer>('POST', '/api/ask', { question }),
  history: () => req<{ messages: any[] }>('GET', '/api/messages'),
  clearHistory: () => req('DELETE', '/api/messages'),
  chunk: (id: number) => req<{ id: number; content: string; page: number | null; section: string | null; filename: string }>('GET', `/api/chunks/${id}`),
  feedback: (msgId: string, useful: boolean, reason?: string) => req('POST', `/api/messages/${msgId}/feedback`, { useful, reason }),
  summary: (level: string, document_id?: string, theme?: string) =>
    req<{ refused: boolean; points: { text: string; sources: Source[] }[]; used_chunks: number; total_chunks: number; message?: string }>(
      'POST', '/api/summary', { level, document_id: document_id || null, theme: theme || null }),
  quiz: (n: number) => req<{ quiz_id: string; questions: { n: number; stem: string; options: string[] }[] }>('POST', '/api/quiz', { n }),
  submitQuiz: (id: string, answers: (number | null)[]) =>
    req<{ score: number; total: number; results: { n: number; your_answer: number | null; correct_index: number; correct: boolean; explanation: string; source: Source }[] }>(
      'POST', `/api/quiz/${id}/submit`, { answers }),
}

// ------------------------------------------------------------------ edição web (processamento no navegador)
export const EDITION: 'edge' | 'server' = import.meta.env.VITE_EDITION === 'edge' ? 'edge' : 'server'

function viaWorker<T>(op: string, ...args: unknown[]): Promise<T> {
  return edge.call<T>(op, ...args).catch((e: any) => { throw new ApiError(e?.message || 'Erro inesperado.', e?.status ?? 500, e?.kind || 'erro', e?.corrId) })
}

const edgeApi: typeof serverApi = {
  getSession: () => viaWorker('getSession'),
  startSession: () => viaWorker('startSession'),
  endSession: () => viaWorker('endSession'),
  listDocs: () => viaWorker('listDocs'),
  upload: files => edge.uploadFiles(files),
  loadSample: () => viaWorker('loadSample', new URL('/sample/enem2023-dia1-index.json', location.href).href),
  deleteDoc: id => viaWorker('deleteDoc', id),
  ask: question => viaWorker('ask', question),
  history: () => viaWorker('history'),
  clearHistory: () => viaWorker('clearHistory'),
  chunk: id => viaWorker('chunk', id),
  feedback: (msgId, useful, reason) => viaWorker('feedback', msgId, useful, reason),
  summary: (level, document_id, theme) => viaWorker('summary', level, document_id || null, theme || null),
  quiz: n => viaWorker('quiz', n),
  submitQuiz: (id, answers) => viaWorker('submitQuiz', id, answers),
}

export const api = EDITION === 'edge' ? edgeApi : serverApi

export const where = (s: { page: number | null; section: string | null; filename: string }) =>
  `${s.filename}, ${s.page ? `página ${s.page}` : `seção “${s.section}”`}`
