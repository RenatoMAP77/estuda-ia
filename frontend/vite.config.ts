import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Os cabeçalhos de isolamento de origem habilitam threads no WebAssembly (modelos no navegador).
const isolation = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'credentialless' }

export default defineConfig({
  plugins: [react()],
  worker: { format: 'es' },
  optimizeDeps: { exclude: ['@huggingface/transformers'] },
  server: { headers: isolation, proxy: { '/api': process.env.API_PROXY || 'http://localhost:8000' } },
  preview: { headers: isolation },
})
