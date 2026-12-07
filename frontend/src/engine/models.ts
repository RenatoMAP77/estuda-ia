// Modelos pré-treinados executados localmente (navegador ou Node): embeddings e5 e cross-encoder mMiniLM.
// Nenhum peso é treinado ou ajustado; o texto dos materiais não sai do dispositivo nesta etapa (RNF04).
import {
  AutoModelForSequenceClassification, AutoTokenizer, env, pipeline,
  type FeatureExtractionPipeline, type PreTrainedModel, type PreTrainedTokenizer,
} from '@huggingface/transformers'
import { RAG } from './config'

export type Progress = (p: { model: string; loaded: number; total: number; status: string }) => void

let embedP: Promise<FeatureExtractionPipeline> | null = null
let rrP: Promise<{ tok: PreTrainedTokenizer; model: PreTrainedModel }> | null = null
let progressCb: Progress | null = null

export function setProgress(cb: Progress | null) { progressCb = cb }

export function configureThreads(n: number) {
  const wasm = env.backends.onnx?.wasm
  if (wasm) wasm.numThreads = n
}

const onProgress = (model: string) => (x: any) => {
  if (progressCb && x.status === 'progress' && x.total) progressCb({ model, loaded: x.loaded, total: x.total, status: x.file })
}

export function embedder() {
  const opts: any = { dtype: RAG.models.embeddingDtype, progress_callback: onProgress('embeddings') }
  embedP ??= (pipeline as any)('feature-extraction', RAG.models.embedding, opts) as Promise<FeatureExtractionPipeline>
  return embedP
}

export function reranker() {
  rrP ??= (async () => ({
    tok: await AutoTokenizer.from_pretrained(RAG.models.reranker),
    model: await AutoModelForSequenceClassification.from_pretrained(RAG.models.reranker, {
      dtype: 'q8', progress_callback: onProgress('reranqueador'),
    }),
  }))()
  return rrP
}

export async function countTokens(texts: string[]): Promise<number[]> {
  const e = await embedder()
  return texts.map(t => e.tokenizer.encode(t, { add_special_tokens: false }).length)
}

async function embed(texts: string[], prefix: string, onItem?: () => void): Promise<Float32Array[]> {
  const e = await embedder()
  // Um texto por vez (sem padding entre textos de tamanhos diferentes, mais rápido em WebAssembly).
  const out: Float32Array[] = []
  for (const text of texts) {
    const t = await e(prefix + text, { pooling: 'mean', normalize: true })
    out.push((t.data as Float32Array).slice())
    onItem?.()
  }
  return out
}

// O e5 exige o prefixo "passage: " para documentos e "query: " para perguntas.
export const embedPassages = (texts: string[], onItem?: () => void) => embed(texts, 'passage: ', onItem)
export const embedQuery = async (text: string) => (await embed([text], 'query: '))[0]

export async function rerank(query: string, passages: string[]): Promise<number[]> {
  if (!passages.length) return []
  const { tok, model } = await reranker()
  // Um par por vez: em WebAssembly o preenchimento (padding) de lotes até 512 tokens custava ~6x mais tempo.
  const scores: number[] = []
  for (const p of passages) {
    const { logits } = await model(tok(query, { text_pair: p, truncation: true, max_length: 512 }))
    scores.push((logits.data as Float32Array)[0])
  }
  return scores
}

export function cosine(a: Float32Array | number[], b: Float32Array | number[]): number {
  let dot = 0, na = 0, nb = 0
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i] }
  return na && nb ? dot / Math.sqrt(na * nb) : 0
}
