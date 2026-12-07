"""Cotas por sessão, teto diário de tokens e cache de perguntas idênticas (RNF14), no Redis."""
from __future__ import annotations

import datetime as dt
import hashlib
import json
from functools import lru_cache

import redis

from .config import rag, settings


class QuotaExceeded(Exception):
    def __init__(self, msg: str, scope: str):
        super().__init__(msg)
        self.scope = scope  # session | daily


@lru_cache
def r() -> redis.Redis:
    return redis.Redis.from_url(settings.redis_url, decode_responses=True)


def _day() -> str:
    return dt.datetime.utcnow().strftime("%Y%m%d")


def check_question(session_id: str) -> None:
    q = rag()["quotas"]
    used = int(r().get(f"q:{session_id}:{_day()}") or 0)
    if used >= q["questions_per_session_day"]:
        raise QuotaExceeded(
            f"Você atingiu o limite de {q['questions_per_session_day']} perguntas desta sessão hoje. "
            "Isso não é uma falha: o limite protege o custo do serviço. Tente novamente amanhã.", "session")
    check_daily()


def check_generation(session_id: str) -> None:
    q = rag()["quotas"]
    used = int(r().get(f"g:{session_id}:{_day()}") or 0)
    if used >= q["generations_per_session_day"]:
        raise QuotaExceeded(
            f"Você atingiu o limite de {q['generations_per_session_day']} resumos/questionários desta sessão hoje. "
            "Tente novamente amanhã.", "session")
    check_daily()


def check_daily() -> None:
    cap = rag()["quotas"]["daily_token_cap"]
    if int(r().get(f"tok:{_day()}") or 0) >= cap:
        raise QuotaExceeded(
            "O EstudaIA atingiu o teto diário de uso do modelo de linguagem (controle de custo). "
            "As consultas voltam a funcionar à 0h UTC (21h de Brasília). Seus arquivos continuam salvos até expirarem.",
            "daily")


def count_question(session_id: str) -> None:
    k = f"q:{session_id}:{_day()}"
    r().incr(k)
    r().expire(k, 172800)


def count_generation(session_id: str) -> None:
    k = f"g:{session_id}:{_day()}"
    r().incr(k)
    r().expire(k, 172800)


def add_tokens(n: int) -> None:
    if n:
        k = f"tok:{_day()}"
        r().incrby(k, int(n))
        r().expire(k, 172800)


def tokens_today() -> int:
    return int(r().get(f"tok:{_day()}") or 0)


def cache_key(session_id: str, question: str, docs_version: str) -> str:
    norm = " ".join(question.lower().split())
    return "c:" + hashlib.sha256(f"{session_id}|{docs_version}|{norm}".encode()).hexdigest()


def cache_get(key: str) -> dict | None:
    v = r().get(key)
    return json.loads(v) if v else None


def cache_set(session_id: str, key: str, value: dict) -> None:
    r().setex(key, 3600, json.dumps(value, ensure_ascii=False))
    r().sadd(f"cs:{session_id}", key)
    r().expire(f"cs:{session_id}", 3600)


def purge_session(session_id: str) -> None:
    """Remove contadores e respostas em cache da sessão (exclusão em cascata também no Redis)."""
    for k in r().smembers(f"cs:{session_id}"):
        r().delete(k)
    r().delete(f"cs:{session_id}")
    for pattern in (f"q:{session_id}:*", f"g:{session_id}:*"):
        for k in r().scan_iter(pattern):
            r().delete(k)
