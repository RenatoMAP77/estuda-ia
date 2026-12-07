"""Worker RQ: indexação assíncrona (etapas 3–6) e tarefa agendada de exclusão após 24 h (etapa 14)."""
from __future__ import annotations

import logging
import threading
import time

from redis import Redis
from rq import Queue, SimpleWorker

from .config import rag, settings
from .db import init_schema
from .observability import setup_logging
from .sessions import cleanup_expired

log = logging.getLogger("estudaia.worker")


def _retention_loop():
    interval = rag()["retention"]["cleanup_interval_minutes"] * 60
    while True:
        try:
            n = cleanup_expired()
            if n:
                log.info("sessões expiradas removidas: %s", n)
        except Exception:
            log.exception("falha na limpeza agendada")
        time.sleep(interval)


def _requeue_interrupted(q: Queue) -> None:
    """Jobs interrompidos por reinício do worker não ficam presos em 'processando' (INT-19)."""
    from .db import conn

    with conn() as c:
        rows = c.execute("UPDATE documents SET status='aguardando' WHERE status IN ('aguardando','processando') "
                         "AND blob IS NOT NULL RETURNING id").fetchall()
        c.commit()
    for r in rows:
        q.enqueue("app.ingest.index_document", str(r["id"]), job_timeout=900, result_ttl=600, failure_ttl=3600)
    if rows:
        log.info("jobs reenfileirados após reinício: %s", len(rows))


def main():
    setup_logging()
    init_schema()
    if not settings.use_fake_models:
        from .ai_models import embed_passages

        embed_passages(["aquecimento"])
    threading.Thread(target=_retention_loop, daemon=True).start()
    redis = Redis.from_url(settings.redis_url)
    _requeue_interrupted(Queue("ingest", connection=redis))
    # SimpleWorker executa o job no próprio processo: o modelo de embeddings fica carregado uma única vez e
    # evita o deadlock de threads do PyTorch após fork().
    SimpleWorker([Queue("ingest", connection=redis)], connection=redis).work(with_scheduler=False)


if __name__ == "__main__":
    main()
