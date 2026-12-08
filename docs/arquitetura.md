# Arquitetura

![Arquitetura do EstudaIA](arquitetura.svg)

O pipeline segue as 16 etapas do documento de arquitetura do projeto. Esta página descreve como cada etapa foi
implementada na edição web (publicada) e na edição servidor.

## Ingestão (etapas 1 a 6)

| Etapa | Edição web | Edição servidor |
|---|---|---|
| 1. Upload | `<input type=file>`, até 10 arquivos de 15 MB | `POST /api/documents` (multipart) |
| 2. Validação | Extensão + assinatura real do arquivo (`%PDF-`, binários conhecidos, bytes nulos) | Igual, em Python |
| 3. Extração | pdf.js por página, parágrafos por espaçamento vertical; MD por seção; TXT por blocos. PDF com < 80 caracteres/página é tratado como digitalizado | PyMuPDF (blocos) |
| 4. Segmentação | Recursiva (seções > parágrafos > frases), ~500 tokens do tokenizador do e5, 15% de sobreposição, sem atravessar página/seção | Igual |
| 5. Embeddings | `Xenova/multilingual-e5-base` (int8, ONNX, WebAssembly com threads), prefixo `passage: ` | `intfloat/multilingual-e5-base` (PyTorch) |
| 6. Índice | IndexedDB (vetores + texto + metadados) e índice BM25 em memória | PostgreSQL: `vector(768)` com HNSW + `tsvector` português |

## Consulta (etapas 7 a 12)

| Etapa | Implementação |
|---|---|
| 7. Reescrita | Com histórico (3 turnos), gpt-oss-20b reescreve a pergunta como autônoma; sem histórico, não chama o LLM |
| 8. Busca híbrida | 20 por cosseno + 20 por BM25 (radicalização leve em português), fusão RRF k = 60, top-20 |
| 9. Reranqueamento | Cross-encoder `mmarco-mMiniLMv2-L12-H384-v1` (uint8 no navegador) em cada par pergunta–trecho, top-5 |
| 9b. Sem evidência | Se o maior escore < τ = −1,8 (calibrado), responde que não há evidência **sem chamar o LLM** |
| 10. Geração | gpt-oss-120b, temperatura 0,2, `json_schema` estrito, trechos `<trecho id="T1" …>` como dados, orçamento de 2.200 tokens de contexto |
| 11. Verificação | Cada frase precisa citar um ID válido e ter similaridade ≥ 0,80 com o trecho citado; sem frases válidas, regenera uma vez; depois recusa. Filtro de saída para marcador interno, regras e padrões de chave |
| 12. Resposta | Frases com números de fonte, lista de fontes clicáveis (arquivo + página/seção), avaliação útil/não útil |

## Funções adicionais (etapa 13)

- **Resumo** (RF08): por documento ou por tema; map-reduce em grupos de 1.500 tokens (até 3 grupos); trechos espaçados
  quando o material excede o orçamento, com aviso "usados X de Y trechos"; cada ponto verificado como na etapa 11.
- **Questionário** (RF09, RF10): 4 trechos sorteados, o LLM gera n + 3 questões; cada uma passa por checagem de forma
  (5 alternativas distintas, índice válido), duplicidade (Jaccard > 0,7), apoio (escore do reranqueador para
  enunciado + alternativa correta ≥ τ) e ambiguidade (nenhuma alternativa errada com escore maior que o da correta mais
  1,5; a margem absorve o ruído do reranqueador, ver `eval/results/quiz_diag_*.json`). Rótulos de letra copiados do
  caderno ("AA ...") são removidos. Mínimo de 5 válidas.

## Operação (etapas 14 a 16)

- **Cotas e custo (RNF14)**: 40 perguntas e 10 gerações por sessão/dia (navegador); 60 perguntas e 15 gerações por
  acesso/dia e teto global de 170 mil tokens/dia (função de borda).
- **Observabilidade (RNF12)**: eventos anônimos com identificador de correlação, latências por etapa e tokens.
- **Avaliação (etapa 16)**: `frontend/scripts/eval.ts` executa o mesmo código do navegador em Node contra a função
  publicada. Ver [avaliacao.md](avaliacao.md).

## Planejado × implementado

| Planejado (documentos de arquitetura e roadmap) | Implementado | Motivo |
|---|---|---|
| VM Azure for Students (B2s) com Docker Compose | Cloudflare Workers (gratuito) + processamento no navegador; edição Docker mantida no repositório | Sem cartão de crédito e sem custo recorrente; hosts gratuitos de contêiner têm ≤ 512 MB de RAM e a API com PyTorch usa ~860 MB |
| PostgreSQL + pgvector + HNSW | IndexedDB + busca exata por cosseno (edição web); pgvector mantido na edição servidor | Volume por sessão é pequeno (≤ 10 arquivos); busca exata é viável e mais precisa |
| Fila RQ para indexação | Web Worker no navegador | Mesmo efeito: indexação assíncrona sem travar a interface |
| Full-text do PostgreSQL | BM25 próprio com radicalização leve | Equivalente funcional no navegador |
| Gabarito do questionário só no servidor | Gabarito no IndexedDB do próprio estudante | Sessão é individual e anônima; não há incentivo a fraude |
| Cotas em Redis por sessão | Cotas no navegador + cotas por hash de IP e teto global no Durable Object | Sem servidor de sessão |
| D1 para métricas | Durable Object com SQLite | O token de API disponível não tinha permissão de D1 |
