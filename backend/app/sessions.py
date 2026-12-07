"""Etapa 1 (sessão anônima) e etapa 14 (exclusão em cascata e retenção de 24 h)."""
from __future__ import annotations

import hashlib
import logging
import secrets
import uuid

from . import quotas
from .config import rag
from .db import conn
from .observability import log_event

log = logging.getLogger("estudaia.sessions")
COOKIE = "estudaia_sid"


def _hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def create_session() -> tuple[str, dict]:
    token = secrets.token_urlsafe(32)
    anon = uuid.uuid4().hex[:10]
    with conn() as c:
        row = c.execute("INSERT INTO sessions (token_hash, anon_id) VALUES (%s,%s) RETURNING *",
                        (_hash(token), anon)).fetchone()
        c.commit()
    log_event("session", uuid.uuid4().hex[:12], anon, ok=True)
    return token, dict(row)


def get_session(token: str | None) -> dict | None:
    if not token:
        return None
    ttl = rag()["retention"]["session_ttl_hours"]
    with conn() as c:
        row = c.execute("UPDATE sessions SET last_seen=now() WHERE token_hash=%s "
                        "AND created_at > now() - make_interval(hours => %s) RETURNING *", (_hash(token), ttl)).fetchone()
        c.commit()
    return dict(row) if row else None


def delete_document(session: dict, document_id: str) -> bool:
    with conn() as c:
        n = c.execute("DELETE FROM documents WHERE id=%s AND session_id=%s", (document_id, session["id"])).rowcount
        if n:  # histórico pode conter trechos do documento: é limpo junto
            c.execute("DELETE FROM messages WHERE session_id=%s", (session["id"],))
        c.commit()
    quotas.purge_session(str(session["id"]))
    log_event("delete", uuid.uuid4().hex[:12], session["anon_id"], ok=bool(n), detail={"scope": "documento"})
    return bool(n)


def delete_session(session_id, anon_id: str | None = None, reason: str = "usuario") -> None:
    """Remove sessão; ON DELETE CASCADE apaga documentos, trechos, embeddings, histórico e questionários."""
    with conn() as c:
        c.execute("DELETE FROM sessions WHERE id=%s", (session_id,))
        c.commit()
    try:
        quotas.purge_session(str(session_id))
    except Exception:
        log.exception("falha ao limpar redis")
    log_event("delete", uuid.uuid4().hex[:12], anon_id, ok=True, detail={"scope": "sessao", "motivo": reason})


def cleanup_expired() -> int:
    ttl = rag()["retention"]["session_ttl_hours"]
    with conn() as c:
        rows = c.execute("SELECT id, anon_id FROM sessions WHERE created_at < now() - make_interval(hours => %s)",
                         (ttl,)).fetchall()
    for r in rows:
        delete_session(r["id"], r["anon_id"], reason="ttl_24h")
    # eventos anônimos ficam 30 dias para métricas (sem conteúdo)
    with conn() as c:
        c.execute("DELETE FROM events WHERE ts < now() - interval '30 days'")
        c.commit()
    return len(rows)
