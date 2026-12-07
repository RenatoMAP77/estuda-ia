// Adaptador da edição web: mesma interface de `api`, mas o processamento roda no navegador (Web Worker)
// e só a geração de texto passa pela função de borda (/api/generate).
import { RAG } from './engine/config'
import { extractUnits, validateUpload, ValidationError } from './engine/extract'

export type EngineStatus =
  | { phase: 'download'; model: string; loaded: number; total: number }
  | { phase: 'loading'; model: string } | { phase: 'ready' } | { phase: 'error'; message: string }
  | { phase: 'indexing'; doc: string; done: number; total: number }

type ErrShape = { message: string; status: number; kind: string; corrId?: string }

let worker: Worker | null = null
let seq = 0
const pending = new Map<number, { resolve: (v: any) => void; reject: (e: ErrShape) => void }>()
const listeners = new Set<(s: EngineStatus) => void>()

export function onEngineStatus(cb: (s: EngineStatus) => void) { listeners.add(cb); return () => { listeners.delete(cb) } }

function w(): Worker {
  if (!worker) {
    worker = new Worker(new URL('./engine/worker.ts', import.meta.url), { type: 'module' })
    worker.onmessage = (ev: MessageEvent<any>) => {
      const m = ev.data
      if (m.type === 'status') { listeners.forEach(l => l(m)); return }
      const p = pending.get(m.id)
      if (!p) return
      pending.delete(m.id)
      if (m.ok) p.resolve(m.result); else p.reject(m.error)
    }
  }
  return worker
}

export function call<T>(op: string, ...args: unknown[]): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const id = ++seq
    pending.set(id, { resolve, reject })
    w().postMessage({ id, op, args })
  })
}

let pdfP: Promise<any> | null = null
function pdfjs() {
  pdfP ??= (async () => {
    const lib = await import('pdfjs-dist')
    const src = (await import('pdfjs-dist/build/pdf.worker.min.mjs?url')).default
    lib.GlobalWorkerOptions.workerSrc = src
    return lib
  })()
  return pdfP
}

export async function uploadFiles(files: File[]) {
  const results: { filename: string; accepted: boolean; error?: string }[] = []
  if (files.length > RAG.ingestion.maxFiles) {
    return { results: files.map(f => ({ filename: f.name, accepted: false, error: `Envie no máximo ${RAG.ingestion.maxFiles} arquivos por sessão.` })) }
  }
  for (const f of files) {
    try {
      const data = new Uint8Array(await f.arrayBuffer())
      const kind = validateUpload(f.name, data)
      const t = performance.now()
      const { units, pages } = await extractUnits(kind, data, kind === 'pdf' ? await pdfjs() : undefined)
      await call('ingest', { filename: f.name, kind, size_bytes: data.length, pages, extract_ms: Math.round(performance.now() - t) }, units)
      results.push({ filename: f.name, accepted: true })
    } catch (e: any) {
      results.push({ filename: f.name, accepted: false,
        error: e instanceof ValidationError ? e.message : e?.message || 'Não foi possível ler o arquivo.' })
    }
  }
  return { results }
}
