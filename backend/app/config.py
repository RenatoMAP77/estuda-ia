"""Configuração: parâmetros versionados (config/rag.yaml) + segredos em variáveis de ambiente."""
from __future__ import annotations

import os
from functools import lru_cache
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]


def _find_rag_yaml() -> Path:
    env = os.getenv("RAG_CONFIG")
    if env:
        return Path(env)
    for cand in (ROOT / "config" / "rag.yaml", ROOT.parent / "config" / "rag.yaml", Path("/app/config/rag.yaml")):
        if cand.exists():
            return cand
    raise FileNotFoundError("config/rag.yaml não encontrado")


@lru_cache
def rag() -> dict:
    with open(_find_rag_yaml(), encoding="utf-8") as fh:
        cfg = yaml.safe_load(fh)
    # Permite sobrescrever tau por ambiente (usado na calibração)
    if os.getenv("RAG_TAU"):
        cfg["retrieval"]["tau"] = float(os.environ["RAG_TAU"])
    return cfg


class Settings:
    database_url: str = os.getenv("DATABASE_URL", "postgresql://estudaia:estudaia@localhost:5432/estudaia")
    redis_url: str = os.getenv("REDIS_URL", "redis://localhost:6379/0")
    llm_provider: str = os.getenv("LLM_PROVIDER", "groq")  # groq | mock
    groq_api_key: str = os.getenv("GROQ_API_KEY", "")
    groq_base_url: str = os.getenv("GROQ_BASE_URL", "https://api.groq.com/openai/v1")
    azure_openai_endpoint: str = os.getenv("AZURE_OPENAI_ENDPOINT", "")
    azure_openai_key: str = os.getenv("AZURE_OPENAI_API_KEY", "")
    azure_openai_deployment: str = os.getenv("AZURE_OPENAI_DEPLOYMENT", "")
    admin_token: str = os.getenv("ADMIN_TOKEN", "")
    cookie_secure: bool = os.getenv("COOKIE_SECURE", "1") == "1"
    sample_dir: str = os.getenv("SAMPLE_DIR", "/app/sample_data")
    use_fake_models: bool = os.getenv("FAKE_MODELS", "0") == "1"  # só para testes de CI


settings = Settings()
