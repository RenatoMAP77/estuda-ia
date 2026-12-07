#!/usr/bin/env sh
# Executa a suíte (unitários + integração com PostgreSQL/Redis reais e LLM simulado) dentro da imagem da API.
set -e
cd "$(dirname "$0")/.."
docker compose up -d postgres redis
PG_PASS=$(grep -E '^POSTGRES_PASSWORD=' .env | cut -d= -f2)
MSYS_NO_PATHCONV=1 docker run --rm --network estudaia_default \
  -e DATABASE_URL="postgresql://estudaia:${PG_PASS:-estudaia}@postgres:5432/estudaia" \
  -e REDIS_URL=redis://redis:6379/1 -e RAG_CONFIG=/app/config/rag.yaml \
  -v "$(pwd -W 2>/dev/null || pwd)/backend/tests:/app/tests" -v "$(pwd -W 2>/dev/null || pwd)/backend/app:/app/app" -u root estudaia-api:latest \
  sh -c "pip install -q --root-user-action=ignore pytest pytest-cov && python -m pytest -q -p no:cacheprovider --cov=app --cov-report=term-missing ${PYTEST_ARGS:-tests}"
