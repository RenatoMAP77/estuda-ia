// Parâmetros versionados do pipeline RAG da edição web (espelham config/rag.yaml).
// Qualquer mudança aqui exige nova regressão no conjunto de calibração (Plano de Testes, seção 2).
export const RAG = {
  version: '1.1.0',
  models: {
    embedding: 'Xenova/multilingual-e5-base', // ONNX int8 do intfloat/multilingual-e5-base (768 dim.)
    embeddingDtype: 'q8' as const,
    reranker: 'RenatoMAP77/mmarco-mMiniLMv2-L12-H384-v1-onnx', // cross-encoder mMiniLM (mMARCO), ONNX uint8
    llmAnswer: 'openai/gpt-oss-120b',
    llmRewrite: 'openai/gpt-oss-20b',
  },
  ingestion: { maxFileMb: 15, maxFiles: 10, chunkTokens: 500, chunkOverlap: 0.15, minCharsPerPage: 80 },
  retrieval: { candidatesPerSearch: 20, rrfK: 60, fusedTop: 20, rerankTop: 20, finalTopK: 5, tau: -1.8 }, // τ calibrado em 07/12/2026 (eval/results/calibracao_tau.json),
  generation: { contextTokenBudget: 2200, claimSimilarityMin: 0.8, historyTurns: 3 },
  // Ambígua: alternativa errada com escore > correta + margem (logit). 1,5 escolhido em eval/results/quiz_diag_*.json
  // (com margem 0, 5 de 8 questões corretas eram descartadas por ruído do reranqueador).
  quiz: { ambiguityMargin: 1.5 },
  quotas: { questionsPerSessionDay: 40, generationsPerSessionDay: 10 },
  retention: { sessionTtlHours: 24 },
}
