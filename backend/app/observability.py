"""Logs estruturados e eventos anônimos (RF14, RNF12). Nunca registra texto de documentos ou conversas."""
from __future__ import annotations

import csv
import io
import json
import logging
import sys
import time

from psycopg.types.json import Jsonb


class JsonFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        base = {"ts": time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(record.created)), "level": record.levelname,
                "logger": record.name, "msg": record.getMessage()}
        for k in ("corr_id", "stage", "latency_ms", "anon_session"):
            if hasattr(record, k):
                base[k] = getattr(record, k)
        if record.exc_info:
            base["exc"] = record.exc_info[0].__name__ if record.exc_info[0] else None
        return json.dumps(base, ensure_ascii=False)


def setup_logging() -> None:
    h = logging.StreamHandler(sys.stdout)
    h.setFormatter(JsonFormatter())
    root = logging.getLogger()
    root.handlers[:] = [h]
    root.setLevel(logging.INFO)
    logging.getLogger("httpx").setLevel(logging.WARNING)


log = logging.getLogger("estudaia.events")


def log_event(kind: str, corr_id: str, anon_session: str | None, *, ok: bool = True, latency_ms: int | None = None,
              cited: bool | None = None, refused: bool | None = None, tokens: int | None = None,
              rating: str | None = None, reason: str | None = None, error: str | None = None,
              detail: dict | None = None) -> None:
    from .db import conn

    log.info(kind, extra={"corr_id": corr_id, "stage": kind, "latency_ms": latency_ms, "anon_session": anon_session})
    try:
        with conn() as c:
            c.execute(
                "INSERT INTO events (corr_id, anon_session, kind, ok, latency_ms, cited, refused, tokens, rating, reason,"
                " error, detail) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)",
                (corr_id, anon_session, kind, ok, latency_ms, cited, refused, tokens, rating, reason,
                 (error or "")[:200] or None, Jsonb(detail) if detail else None))
            c.commit()
    except Exception:  # observabilidade nunca derruba o fluxo principal
        log.exception("falha ao gravar evento")


CSV_FIELDS = ["ts", "corr_id", "anon_session", "kind", "ok", "latency_ms", "cited", "refused", "tokens", "rating",
              "reason", "error", "detail"]


def export_csv(days: int = 30) -> str:
    from .db import conn

    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(CSV_FIELDS)
    with conn() as c:
        rows = c.execute(f"SELECT {', '.join(CSV_FIELDS)} FROM events WHERE ts > now() - make_interval(days => %s) "
                         "ORDER BY ts", (days,)).fetchall()
    for r in rows:
        w.writerow([json.dumps(r[f], ensure_ascii=False) if f == "detail" and r[f] else r[f] for f in CSV_FIELDS])
    return buf.getvalue()
