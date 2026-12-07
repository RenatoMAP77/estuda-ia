"""Modelos locais pré-treinados: embeddings (multilingual-e5-base) e reranqueador (cross-encoder mMiniLM).

Nenhum peso é treinado ou ajustado; o texto dos materiais não sai do servidor nesta etapa (RNF04).
"""
from __future__ import annotations

import hashlib
import math
import os
import re
import threading
from functools import lru_cache

import numpy as np

from .config import rag, settings

_lock = threading.Lock()


class _FakeTokenizer:
    def encode(self, text: str, add_special_tokens: bool = False):
        return re.findall(r"\w+|[^\w\s]", text)


class _FakeEmbedder:
    """Embeddings determinísticos por hashing de palavras (apenas para testes automatizados/CI)."""

    tokenizer = _FakeTokenizer()

    def encode(self, texts, batch_size=16, normalize_embeddings=True, show_progress_bar=False):
        out = []
        for t in texts:
            v = np.zeros(768, dtype=np.float32)
            for w in re.findall(r"\w+", t.lower()):
                if w in ("query", "passage") or len(w) < 3:
                    continue
                h = int(hashlib.md5(w.encode(), usedforsecurity=False).hexdigest(), 16)
                v[h % 768] += 1.0
            n = np.linalg.norm(v)
            out.append(v / n if n else v)
        return np.array(out)


class _FakeReranker:
    def predict(self, pairs, batch_size=16, show_progress_bar=False):
        scores = []
        for q, p in pairs:
            qw = {w for w in re.findall(r"\w+", q.lower()) if len(w) > 3}
            pw = set(re.findall(r"\w+", p.lower()))
            overlap = len(qw & pw) / max(1, len(qw))
            scores.append(overlap * 10 - 5)
        return np.array(scores)


@lru_cache
def embedder():
    if settings.use_fake_models:
        return _FakeEmbedder()
    from sentence_transformers import SentenceTransformer

    torch_threads = int(os.getenv("TORCH_THREADS", "2"))
    import torch

    torch.set_num_threads(torch_threads)
    with _lock:
        return SentenceTransformer(rag()["models"]["embedding"], device="cpu")


@lru_cache
def reranker():
    if settings.use_fake_models:
        return _FakeReranker()
    from sentence_transformers import CrossEncoder

    with _lock:
        return CrossEncoder(rag()["models"]["reranker"], device="cpu", max_length=512)


def tokenizer():
    return embedder().tokenizer


def count_tokens(text: str) -> int:
    return len(tokenizer().encode(text, add_special_tokens=False))


def embed_passages(texts: list[str]) -> np.ndarray:
    # O e5 exige o prefixo "passage: " para documentos e "query: " para perguntas.
    return embedder().encode([f"passage: {t}" for t in texts], batch_size=16, normalize_embeddings=True,
                             show_progress_bar=False)


def embed_query(text: str) -> np.ndarray:
    return embedder().encode([f"query: {text}"], normalize_embeddings=True, show_progress_bar=False)[0]


def rerank(query: str, passages: list[str]) -> list[float]:
    if not passages:
        return []
    scores = reranker().predict([(query, p) for p in passages], batch_size=16, show_progress_bar=False)
    return [float(s) for s in scores]


def cosine(a: np.ndarray, b: np.ndarray) -> float:
    na, nb = float(np.linalg.norm(a)), float(np.linalg.norm(b))
    if not na or not nb:
        return 0.0
    v = float(np.dot(a, b) / (na * nb))
    return v if math.isfinite(v) else 0.0


def warmup() -> None:
    embed_query("aquecimento")
    rerank("aquecimento", ["texto"])
