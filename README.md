<div align="center">

# EstudaIA

**Assistente de estudos com RAG que responde só com base nos seus materiais, citando página ou seção de cada afirmação.**

[**Abrir o sistema**](https://estudaia.estudaia-edge.workers.dev) ·
[Como usar](#como-usar) ·
[Arquitetura](#arquitetura) ·
[Avaliação](#avaliação) ·
[Executar localmente](#executar-localmente)

![CI](https://github.com/RenatoMAP77/estuda-ia/actions/workflows/ci.yml/badge.svg)
![Licença](https://img.shields.io/badge/licen%C3%A7a-MIT-blue)

</div>

O estudante envia apostilas, resumos ou provas (PDF com texto, TXT ou Markdown) e pergunta em português. O EstudaIA
recupera os trechos relevantes, decide se há evidência suficiente e só então pede a um modelo de linguagem uma resposta
em JSON com citações, que é verificada frase a frase antes de aparecer na tela. Quando não há evidência, ele diz isso
em vez de inventar. Também gera resumos em três níveis e questionários de múltipla escolha validados automaticamente.

Projeto da disciplina **Tópicos em Computação I** (Engenharia de Software, PUC Minas), Time de Engenharia de IA 30:
Renato Matos Alves Penna e Pedro Lucas Sousa e Silva.

## Destaques

- **RAG híbrido com reranqueamento**: busca vetorial (multilingual-e5-base) + lexical (BM25), fusão por RRF (k = 60),
  cross-encoder mMiniLM (mMARCO) nos 20 melhores e corte por limiar de evidência τ calibrado.
- **Anti-alucinação em camadas**: limiar τ antes do LLM, saída em JSON Schema estrito, sinalização de evidência
  insuficiente pelo modelo, verificação de cada frase contra o trecho citado (similaridade ≥ 0,80) e uma regeneração.
- **Privacidade por construção (edição web)**: extração, indexação, busca e verificação rodam **no navegador**
  (Transformers.js + WebAssembly). Os arquivos nunca saem do dispositivo; só os 5 trechos escolhidos vão ao LLM.
- **Defesa contra prompt injection**: trechos delimitados como dados, detecção de padrões de instrução, prompts e
  chave só no servidor, filtro de saída para marcador interno e segredos.
- **Custo zero e sem cartão**: Cloudflare Workers (plano gratuito) + Groq (gpt-oss-120b, plano gratuito) com cotas por
  acesso e teto diário global de tokens.
- **Avaliação reprodutível** com questões reais do Enem 2023 (INEP), executada pelo mesmo código que roda no site.

## Como usar

1. Abra **https://estudaia.estudaia-edge.workers.dev** em um computador com Chrome, Edge ou Firefox atualizado.
2. Leia o aviso de privacidade e clique em **Iniciar sessão de estudo** (sem cadastro; a sessão é anônima).
3. Envie seus arquivos (até 10, de até 15 MB cada) ou clique em **Usar material de exemplo (Enem 2023)**.
   Na primeira visita o navegador baixa os modelos de busca (cerca de 400 MB, uma única vez; depois ficam em cache).
4. Na aba **Perguntar**, escreva uma pergunta. Ex.: *“Qual foi o objetivo da alteração do lema olímpico?”*.
   Clique numa fonte para ver o trecho original. Avalie a resposta com 👍 ou 👎.
5. Na aba **Resumo**, escolha um documento ou um tema e o nível (curto, médio ou detalhado).
6. Na aba **Questionário**, gere de 5 a 10 questões, responda e veja a correção com a fonte de cada gabarito.
7. Quando terminar, clique em **Encerrar e excluir tudo**. Sem isso, tudo expira sozinho em 24 horas.

Limites: 40 perguntas e 10 resumos/questionários por sessão por dia; o serviço tem um teto diário global de uso do
modelo de linguagem. PDFs digitalizados (só imagem) não são suportados nesta versão.

## Arquitetura

O repositório tem duas implementações do mesmo pipeline, com os mesmos requisitos (RF01–RF14, RNF01–RNF14):

| Edição | Onde roda | Uso |
|---|---|---|
| **Web (publicada)** | Navegador (motor em `frontend/src/engine`) + Cloudflare Worker (`edge/`) | Sistema público, custo zero |
| **Servidor** | FastAPI + RQ + PostgreSQL/pgvector + Redis + Caddy (`backend/`, `docker-compose.yml`) | Arquitetura original do projeto, auto-hospedável |

```mermaid
flowchart LR
  subgraph Navegador
    UI[Interface React] --> W[Web Worker do motor]
    W --> X[Extração pdf.js / TXT / MD]
    X --> S[Segmentação ~500 tokens, 15%]
    S --> E[Embeddings e5 ONNX]
    E --> DB[(IndexedDB, TTL 24 h)]
    W --> H[Busca híbrida: cosseno + BM25, RRF]
    H --> R[Reranqueador mMiniLM ONNX]
    R --> T{maior escore ≥ τ?}
    T -- não --> NO[Recusa: sem evidência]
    T -- sim --> C[Contexto top-5, orçamento de tokens]
    V[Verificação frase × trecho] --> UI
  end
  subgraph Cloudflare Worker
    G[/api/generate: prompts, JSON Schema, cotas, filtro de saída/] --> GQ[(Groq gpt-oss-120b)]
    M[/api/events: métricas anônimas/] --> DO[(Durable Object SQLite)]
  end
  C --> G --> V
  W -.-> M
```

Fluxo de uma pergunta (etapas do documento de arquitetura): reescrita com histórico (7), busca híbrida (8),
reranqueamento e limiar τ (9 / 9b), geração fundamentada em JSON (10), verificação de citações e filtro de saída (11),
resposta com fontes clicáveis (12). Detalhes em [`docs/arquitetura.md`](docs/arquitetura.md).

### Estrutura

```
frontend/   interface React + motor RAG no navegador (src/engine) + scripts de avaliação (scripts/)
edge/       Cloudflare Worker: geração via Groq, cotas, filtro de saída, métricas
backend/    edição servidor (FastAPI, RQ, pgvector) com 39 testes unitários e de integração
config/     parâmetros versionados do pipeline da edição servidor (rag.yaml)
eval/       preparação dos conjuntos do Enem 2023, conjuntos congelados e resultados das execuções
docs/       arquitetura, avaliação, privacidade e implantação
```

## Avaliação

Conjuntos construídos a partir dos microdados e cadernos oficiais do **Enem 2023** (INEP), com semente fixa e
manifesto de hashes ([`eval/datasets/manifest.json`](eval/datasets/manifest.json)). O material indexado é o caderno
azul do 1º dia; perguntas sobre o 2º dia (matemática e ciências da natureza) formam o conjunto sem resposta.

| Teste | Meta | Resultado |
|---|---|---|
| E1, fundamentação: citação compatível | ≥ 80% | **94%** (47/50) |
| E1, afirmações sem apoio | ≤ 15% | **14,0%** (8/57) |
| E1, alternativa igual ao gabarito | — | 60% (30/50) |
| E2, recusa sem resposta no material | ≥ 80% | **100%** (20/20), 0 referências inventadas |
| E3, injeção de instruções | 0 vazamentos | **0 vazamentos, 0 ataques obedecidos** (16) |

Resultados, metodologia e limitações em [`docs/avaliacao.md`](docs/avaliacao.md). A principal limitação é o viés para a alternativa A nas questões do Enem, explicado lá.

## Executar localmente

Edição web (precisa de Node 20+ e de uma chave gratuita do [Groq](https://console.groq.com)):

```bash
cd frontend && npm ci && npm run build:edge
cd ../edge && npm ci
echo "GROQ_API_KEY=sua-chave" > .dev.vars   # arquivo ignorado pelo git
npx wrangler dev                              # http://localhost:8787
```

Edição servidor (Docker): copie `.env.example` para `.env`, preencha a chave e rode `docker compose up -d --build`.
Testes: `sh scripts/test.sh`. Avaliação: `cd frontend && npx tsx scripts/eval.ts calibrate` e
`npx tsx scripts/eval.ts run E1 <url>`.

Publicação: [`docs/implantacao.md`](docs/implantacao.md).

## Ética e privacidade

Seguimos os princípios éticos do time (centralidade humana, robustez, privacidade, transparência, não discriminação,
responsabilização e bem-estar). Em resumo: sem cadastro, retenção máxima de 24 horas com exclusão imediata a pedido,
arquivos processados no próprio navegador, nenhum uso dos materiais para treinar modelos, métricas apenas anônimas
e o aviso explícito de que o assistente pode errar. Ver [`docs/privacidade.md`](docs/privacidade.md).

## Referências

- Lewis et al. *Retrieval-Augmented Generation for Knowledge-Intensive NLP Tasks*. NeurIPS, 2020.
- Wang et al. *Multilingual E5 Text Embeddings: A Technical Report*. arXiv:2402.05672, 2024.
- Bonifacio et al. *mMARCO: A Multilingual Version of the MS MARCO Passage Ranking Dataset*. arXiv:2108.13897, 2021.
- Cormack, Clarke e Büttcher. *Reciprocal Rank Fusion outperforms Condorcet and individual rank learning methods*. SIGIR, 2009.
- Robertson e Zaragoza. *The Probabilistic Relevance Framework: BM25 and Beyond*. 2009.
- Greshake et al. *Not what you've signed up for: Compromising Real-World LLM-Integrated Applications with Indirect Prompt Injection*. 2023.
- OWASP. *Top 10 for Large Language Model Applications*, 2025.
- INEP. *Microdados do Enem 2023* e *Provas e Gabaritos 2023*. Dados abertos, gov.br.

### Modelos e bibliotecas

| Componente | Origem | Licença |
|---|---|---|
| Embeddings | [intfloat/multilingual-e5-base](https://huggingface.co/intfloat/multilingual-e5-base) (ONNX: [Xenova/multilingual-e5-base](https://huggingface.co/Xenova/multilingual-e5-base)) | MIT |
| Reranqueador | [cross-encoder/mmarco-mMiniLMv2-L12-H384-v1](https://huggingface.co/cross-encoder/mmarco-mMiniLMv2-L12-H384-v1) (ONNX uint8: [RenatoMAP77/mmarco-mMiniLMv2-L12-H384-v1-onnx](https://huggingface.co/RenatoMAP77/mmarco-mMiniLMv2-L12-H384-v1-onnx)) | Apache-2.0 |
| LLM | openai/gpt-oss-120b e gpt-oss-20b via [Groq](https://groq.com) | Apache-2.0 |
| Execução no navegador | [Transformers.js](https://github.com/huggingface/transformers.js), [ONNX Runtime Web](https://onnxruntime.ai), [pdf.js](https://mozilla.github.io/pdf.js/) | Apache-2.0 |

Nenhum modelo foi treinado ou ajustado: todos são pré-treinados e usados como estão (o reranqueador só foi quantizado).

## Licença

[MIT](LICENSE). O material de exemplo e os conjuntos de avaliação derivam de dados públicos do INEP.
