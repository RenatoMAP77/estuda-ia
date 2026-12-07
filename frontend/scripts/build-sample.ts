// Gera o índice pré-computado do material de exemplo (Enem 2023, 1º dia, caderno azul, INEP), usando
// exatamente o mesmo código de extração, segmentação e embeddings da edição web.
// Uso: npx tsx scripts/build-sample.ts ../sample_data/Enem2023_Dia1_Caderno1_Azul_INEP.pdf public/sample/enem2023-dia1-index.json
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs'
import { RAG } from '../src/engine/config'
import { extractUnits, validateUpload } from '../src/engine/extract'
import { chunkUnits } from '../src/engine/ingest'
import { embedPassages } from '../src/engine/models'

const [input, output] = process.argv.slice(2)
const data = new Uint8Array(readFileSync(input))
const kind = validateUpload(basename(input), data)
let t = performance.now()
const { units, pages } = await extractUnits(kind, data, pdfjs as any)
console.log(`extração: ${pages} páginas, ${units.length} blocos, ${Math.round(performance.now() - t)} ms`)
t = performance.now()
const chunks = await chunkUnits(units)
console.log(`segmentação: ${chunks.length} trechos, ${Math.round(performance.now() - t)} ms`)
t = performance.now()
const vecs = await embedPassages(chunks.map(c => c.text))
console.log(`embeddings: ${Math.round(performance.now() - t)} ms`)
const out = {
  filename: basename(input), pages, size_bytes: data.length, model: RAG.models.embedding, rag_version: RAG.version,
  source: 'INEP/MEC, Exame Nacional do Ensino Médio 2023, 1º dia, caderno 1 (azul). Documento público.',
  chunks: chunks.map((c, i) => ({ ord: c.ord, page: c.page, section: c.section, text: c.text, n: c.nTokens, f: c.flagged,
    e: Buffer.from(vecs[i].buffer, vecs[i].byteOffset, vecs[i].byteLength).toString('base64') })),
}
mkdirSync(dirname(output), { recursive: true })
writeFileSync(output, JSON.stringify(out))
console.log(`gravado ${output} (${Math.round(JSON.stringify(out).length / 1024)} KB)`)
