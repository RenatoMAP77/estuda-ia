// Armazenamento local da sessão (IndexedDB): documentos, trechos indexados, conversa e questionários.
// Nada disso é enviado a um servidor; a expiração de 24 h e a exclusão total são aplicadas aqui (RF12, RNF05).
import { RAG } from './config'

export type DocRec = {
  id: string; filename: string; kind: string; size_bytes: number
  status: 'aguardando' | 'processando' | 'concluido' | 'erro'; error: string | null
  pages: number | null; n_chunks: number | null; created_at: string; timings?: Record<string, number>
}
export type ChunkRec = {
  id: number; docId: string; filename: string; ord: number; page: number | null; section: string | null
  text: string; nTokens: number; flagged: boolean; embedding: Float32Array
}
export type MsgRec = { id: string; ts: number; role: 'user' | 'assistant'; content: any }
export type SessionRec = { anon_id: string; created_at: string; expires_at: string }

const DB = 'estudaia'
const STORES = ['kv', 'docs', 'chunks', 'messages', 'quizzes'] as const
type StoreName = typeof STORES[number]

let dbP: Promise<IDBDatabase> | null = null
function db(): Promise<IDBDatabase> {
  dbP ??= new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1)
    r.onupgradeneeded = () => {
      const d = r.result
      d.createObjectStore('kv')
      d.createObjectStore('docs', { keyPath: 'id' })
      d.createObjectStore('chunks', { keyPath: 'id' }).createIndex('docId', 'docId')
      d.createObjectStore('messages', { keyPath: 'id' })
      d.createObjectStore('quizzes', { keyPath: 'id' })
    }
    r.onsuccess = () => resolve(r.result)
    r.onerror = () => reject(r.error)
  })
  return dbP
}

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error) })
}

async function tx<T>(name: StoreName, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
  const t = (await db()).transaction(name, mode)
  const r = fn(t.objectStore(name))
  const done = new Promise<void>((res, rej) => { t.oncomplete = () => res(); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error) })
  const v = r ? await req(r) : undefined
  await done
  return v
}

export const kvGet = <T>(k: string) => tx<T>('kv', 'readonly', s => s.get(k) as IDBRequest<T>)
export const kvSet = (k: string, v: unknown) => tx('kv', 'readwrite', s => { s.put(v, k) })
export const getAll = <T>(name: StoreName) => tx<T[]>(name, 'readonly', s => s.getAll() as IDBRequest<T[]>).then(x => x ?? [])
export const put = (name: StoreName, v: unknown) => tx(name, 'readwrite', s => { s.put(v) })
export const get = <T>(name: StoreName, k: IDBValidKey) => tx<T>(name, 'readonly', s => s.get(k) as IDBRequest<T>)
export const del = (name: StoreName, k: IDBValidKey) => tx(name, 'readwrite', s => { s.delete(k) })
export const clear = (name: StoreName) => tx(name, 'readwrite', s => { s.clear() })

export async function putMany(name: StoreName, items: unknown[]) {
  const t = (await db()).transaction(name, 'readwrite')
  const s = t.objectStore(name)
  items.forEach(i => s.put(i))
  await new Promise<void>((res, rej) => { t.oncomplete = () => res(); t.onerror = () => rej(t.error) })
}

export async function deleteChunksOf(docId: string) {
  const t = (await db()).transaction('chunks', 'readwrite')
  const idx = t.objectStore('chunks').index('docId')
  const keys = await req(idx.getAllKeys(docId))
  keys.forEach(k => t.objectStore('chunks').delete(k))
  await new Promise<void>((res, rej) => { t.oncomplete = () => res(); t.onerror = () => rej(t.error) })
}

export async function wipeAll() {
  for (const s of STORES) await clear(s)
}

/** Devolve a sessão vigente; se a de 24 h expirou, apaga tudo (exclusão automática, RNF05). */
export async function currentSession(): Promise<SessionRec | null> {
  const s = await kvGet<SessionRec>('session')
  if (!s) return null
  if (new Date(s.expires_at).getTime() <= Date.now()) { await wipeAll(); return null }
  return s
}

export async function newSession(): Promise<SessionRec> {
  await wipeAll()
  const now = new Date()
  const s: SessionRec = {
    anon_id: crypto.randomUUID().replace(/-/g, '').slice(0, 16), created_at: now.toISOString(),
    expires_at: new Date(now.getTime() + RAG.retention.sessionTtlHours * 3600_000).toISOString(),
  }
  await kvSet('session', s)
  await kvSet('nextChunkId', 1)
  return s
}

export async function nextChunkIds(n: number): Promise<number> {
  const start = (await kvGet<number>('nextChunkId')) ?? 1
  await kvSet('nextChunkId', start + n)
  return start
}

/** Contadores diários locais (complementam o limite por acesso aplicado na função de borda). */
export async function bump(kind: 'q' | 'g', limit: number): Promise<boolean> {
  const day = new Date().toISOString().slice(0, 10)
  const k = `count:${kind}:${day}`
  const n = (await kvGet<number>(k)) ?? 0
  if (n >= limit) return false
  await kvSet(k, n + 1)
  return true
}
