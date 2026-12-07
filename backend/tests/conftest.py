import os
import sys
from pathlib import Path

os.environ.setdefault("FAKE_MODELS", "1")
os.environ.setdefault("LLM_PROVIDER", "mock")
os.environ.setdefault("COOKIE_SECURE", "0")
os.environ.setdefault("RAG_CONFIG", str(Path(__file__).resolve().parents[2] / "config" / "rag.yaml"))
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import pytest  # noqa: E402


@pytest.fixture(autouse=True)
def _fake_model_thresholds(monkeypatch):
    """Com embeddings falsos (hashing), a similaridade frase x trecho é menor que a dos modelos reais;
    o limiar do verificador é ajustado só nos testes. A calibração real fica em config/rag.yaml."""
    from app.config import rag

    monkeypatch.setitem(rag()["generation"], "claim_similarity_min", 0.3)
    yield
