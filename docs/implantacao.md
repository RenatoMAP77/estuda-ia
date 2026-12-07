# Implantação (edição web)

Custo zero, sem cartão de crédito: Cloudflare Workers no plano gratuito (arquivos estáticos + função `/api/*` +
Durable Object com SQLite para métricas e cotas) e Groq no plano gratuito.

## Pré-requisitos

- Conta Cloudflare e um token de API com o modelo **Edit Cloudflare Workers**.
- Chave de API do Groq (https://console.groq.com/keys).
- Node 20+.

## Passos

```powershell
# 1. Credenciais só no .env local (ignorado pelo git)
#    CLOUDFLARE_API_TOKEN=...  CLOUDFLARE_ACCOUNT_ID=...  GROQ_API_KEY=...  ADMIN_TOKEN=...

# 2. Build da interface (edição web) e publicação
cd frontend; npm ci; npm run build:edge
cd ../edge; npm ci; npx wrangler deploy

# 3. Segredos da função (lidos do .env, sem exibir os valores)
powershell -ExecutionPolicy Bypass -File edge/scripts/set-secrets.ps1
```

`wrangler.toml` define as variáveis não secretas: teto diário global de tokens (`DAILY_TOKEN_CAP`, 170 mil, abaixo dos
200 mil/dia do plano gratuito do Groq), cotas por acesso (`IP_QUESTIONS_PER_DAY`, `IP_GENERATIONS_PER_DAY`) e os
modelos. O IP nunca é armazenado: as cotas usam um hash do IP com o dia.

## Cabeçalhos

A função adiciona `Cross-Origin-Opener-Policy: same-origin` e `Cross-Origin-Embedder-Policy: credentialless`
(isolamento de origem, necessário para threads do WebAssembly), além de HSTS, `nosniff`, `no-referrer` e
`X-Frame-Options: DENY`.

## Métricas

`GET /api/admin/metrics.csv` com o cabeçalho `x-admin-token` devolve os eventos anônimos (pergunta, recusa, citação,
latência, tokens, avaliação útil/não útil) dos últimos 30 dias. Eventos com mais de 90 dias são apagados por um alarme
diário do Durable Object.

## Material de exemplo

O índice pré-computado do caderno do Enem fica em `frontend/public/sample/`. Para regenerar com o mesmo código do
navegador: `cd frontend && npm run sample`.
