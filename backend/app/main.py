"""API do EstudaIA (FastAPI). Front-end e API na mesma origem, atrás do Caddy (HTTPS)."""
from __future__ import annotations

import datetime as dt
import logging
import os
import uuid
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated

from fastapi import Depends, FastAPI, File, HTTPException, Request, Response, UploadFile
from fastapi.responses import JSONResponse, PlainTextResponse
from pydantic import BaseModel, Field
from redis import Redis
from rq import Queue

from . import features, quotas, rag, sessions
from .config import rag as rag_cfg
from .config import settings
from .db import conn, init_schema
from .ingest import ValidationError, validate_upload
from .llm import LLMError
from .observability import export_csv, log_event, setup_logging

setup_logging()
log = logging.getLogger("estudaia.api")


@asynccontextmanager
async def lifespan(_: FastAPI):
    init_schema()
    if not settings.use_fake_models:
        from .ai_models import warmup

        warmup()
    yield


app = FastAPI(title="EstudaIA API", version=rag_cfg()["version"], docs_url="/api/docs", openapi_url="/api/openapi.json",
              lifespan=lifespan)


def queue() -> Queue:
    return Queue("ingest", connection=Redis.from_url(settings.redis_url))


# ---------------------------------------------------------------- erros
@app.exception_handler(quotas.QuotaExceeded)
def _quota(_: Request, exc: quotas.QuotaExceeded):
    return JSONResponse(status_code=429, content={"error": str(exc), "kind": "limite", "scope": exc.scope})


@app.exception_handler(LLMError)
def _llm(_: Request, exc: LLMError):
    corr = uuid.uuid4().hex[:12]
    log.error("falha do provedor de LLM", extra={"corr_id": corr, "stage": "llm"})
    msg = {"rate_limit": "O modelo de linguagem está recebendo muitas solicitações agora.",
           "timeout": "O modelo de linguagem demorou demais para responder."}.get(
        exc.kind, "O serviço de modelo de linguagem está indisponível no momento.")
    return JSONResponse(status_code=503, content={"error": f"{msg} Tente novamente em alguns segundos.",
                                                  "kind": "falha_tecnica", "corr_id": corr})


@app.exception_handler(ValueError)
def _value(_: Request, exc: ValueError):
    return JSONResponse(status_code=400, content={"error": str(exc), "kind": "entrada"})


# ---------------------------------------------------------------- sessão
def current_session(request: Request) -> dict:
    token = request.headers.get("x-session-token") or request.cookies.get(sessions.COOKIE)
    s = sessions.get_session(token)
    if not s:
        raise HTTPException(status_code=401, detail="Sessão inexistente ou expirada. Inicie uma nova sessão.")
    return s


Session = Annotated[dict, Depends(current_session)]


def _session_info(s: dict) -> dict:
    ttl = rag_cfg()["retention"]["session_ttl_hours"]
    exp = s["created_at"] + dt.timedelta(hours=ttl)
    return {"anon_id": s["anon_id"], "created_at": s["created_at"].isoformat(), "expires_at": exp.isoformat(),
            "retention_hours": ttl, "limits": {"max_files": rag_cfg()["ingestion"]["max_files_per_collection"],
                                               "max_file_mb": rag_cfg()["ingestion"]["max_file_mb"],
                                               "questions_per_day": rag_cfg()["quotas"]["questions_per_session_day"]}}


@app.get("/api/health")
def health():
    with conn() as c:
        c.execute("SELECT 1").fetchone()
    quotas.r().ping()
    return {"status": "ok", "version": rag_cfg()["version"]}


@app.post("/api/session")
def start_session(response: Response):
    token, s = sessions.create_session()
    response.set_cookie(sessions.COOKIE, token, httponly=True, secure=settings.cookie_secure, samesite="lax",
                        max_age=rag_cfg()["retention"]["session_ttl_hours"] * 3600, path="/")
    return {"token": token, **_session_info(s)}


@app.get("/api/session")
def get_session(s: Session):
    return _session_info(s)


@app.delete("/api/session")
def end_session(s: Session, response: Response):
    sessions.delete_session(s["id"], s["anon_id"])
    response.delete_cookie(sessions.COOKIE, path="/")
    return {"deleted": True}


# ---------------------------------------------------------------- documentos
def _doc_out(d: dict) -> dict:
    return {"id": str(d["id"]), "filename": d["filename"], "kind": d["kind"], "size_bytes": d["size_bytes"],
            "status": d["status"], "error": d["error"], "pages": d["pages"], "n_chunks": d["n_chunks"],
            "timings": d["timings"], "created_at": d["created_at"].isoformat()}


def _store_upload(s: dict, filename: str, data: bytes) -> dict:
    corr = uuid.uuid4().hex[:12]
    maxf = rag_cfg()["ingestion"]["max_files_per_collection"]
    with conn() as c:
        n = c.execute("SELECT count(*) AS n FROM documents WHERE session_id=%s", (s["id"],)).fetchone()["n"]
    if n >= maxf:
        log_event("upload", corr, s["anon_id"], ok=False, error="limite_arquivos")
        return {"filename": filename, "accepted": False,
                "error": f"Limite de {maxf} arquivos por coleção atingido. Remova um arquivo para enviar outro."}
    try:
        kind = validate_upload(filename, data)
    except ValidationError as exc:
        log_event("upload", corr, s["anon_id"], ok=False, error="validacao")
        return {"filename": filename, "accepted": False, "error": str(exc)}
    safe_name = Path(filename).name[:150]
    with conn() as c:
        row = c.execute("INSERT INTO documents (session_id, filename, kind, size_bytes, blob) VALUES (%s,%s,%s,%s,%s)"
                        " RETURNING *", (s["id"], safe_name, kind, len(data), data)).fetchone()
        c.commit()
    queue().enqueue("app.ingest.index_document", str(row["id"]), job_timeout=900, result_ttl=600,
                    failure_ttl=3600)
    log_event("upload", corr, s["anon_id"], ok=True, detail={"kind": kind, "size_kb": len(data) // 1024})
    return {"filename": filename, "accepted": True, "document": _doc_out(row)}


@app.post("/api/documents")
async def upload(s: Session, files: list[UploadFile] = File(...)):
    maxb = rag_cfg()["ingestion"]["max_file_mb"] * 1024 * 1024
    results = []
    for f in files:
        data = await f.read(maxb + 1)
        results.append(_store_upload(s, f.filename or "arquivo", data))
    return {"results": results}


@app.post("/api/documents/sample")
def load_sample(s: Session):
    """Carrega a coleção de exemplo (caderno do Enem 2023, INEP) para quem não tem material próprio."""
    out = []
    for p in sorted(Path(settings.sample_dir).glob("*")):
        if p.suffix.lower() in (".pdf", ".txt", ".md"):
            out.append(_store_upload(s, p.name, p.read_bytes()))
    if not out:
        raise HTTPException(404, "Coleção de exemplo indisponível.")
    return {"results": out}


@app.get("/api/documents")
def list_documents(s: Session):
    with conn() as c:
        rows = c.execute("SELECT * FROM documents WHERE session_id=%s ORDER BY created_at", (s["id"],)).fetchall()
    return {"documents": [_doc_out(r) for r in rows]}


@app.delete("/api/documents/{doc_id}")
def remove_document(doc_id: uuid.UUID, s: Session):
    if not sessions.delete_document(s, str(doc_id)):
        raise HTTPException(404, "Documento não encontrado.")
    return {"deleted": True}


@app.get("/api/chunks/{chunk_id}")
def get_chunk(chunk_id: int, s: Session):
    with conn() as c:
        row = c.execute("SELECT ch.id, ch.content, ch.page, ch.section, d.filename FROM chunks ch JOIN documents d "
                        "ON d.id=ch.document_id WHERE ch.id=%s AND ch.session_id=%s", (chunk_id, s["id"])).fetchone()
    if not row:
        raise HTTPException(404, "Trecho não encontrado nesta sessão.")
    return row


# ---------------------------------------------------------------- consulta
class Ask(BaseModel):
    question: str = Field(min_length=2, max_length=1000)


@app.post("/api/ask")
def ask(body: Ask, s: Session):
    res = rag.answer(s, body.question)
    for k in ("verify",):
        res.pop(k, None)
    return res


@app.get("/api/messages")
def history(s: Session):
    with conn() as c:
        rows = c.execute("SELECT id, role, content, created_at FROM messages WHERE session_id=%s ORDER BY created_at",
                         (s["id"],)).fetchall()
    return {"messages": [{"id": str(r["id"]), "role": r["role"], **r["content"]} for r in rows]}


@app.delete("/api/messages")
def clear_history(s: Session):
    with conn() as c:
        c.execute("DELETE FROM messages WHERE session_id=%s", (s["id"],))
        c.commit()
    quotas.purge_session(str(s["id"]))
    return {"cleared": True}


class Feedback(BaseModel):
    useful: bool
    reason: str | None = Field(default=None, pattern="^(sem_fonte|fonte_inadequada|incorreta|incompleta|outro)$")


@app.post("/api/messages/{msg_id}/feedback")
def feedback(msg_id: uuid.UUID, body: Feedback, s: Session):
    with conn() as c:
        row = c.execute("SELECT content FROM messages WHERE id=%s AND session_id=%s AND role='assistant'",
                        (msg_id, s["id"])).fetchone()
    if not row:
        raise HTTPException(404, "Resposta não encontrada.")
    log_event("feedback", row["content"].get("corr_id", "?"), s["anon_id"], ok=True,
              rating="util" if body.useful else "nao_util", reason=None if body.useful else (body.reason or "outro"),
              refused=row["content"].get("refused"), cited=bool(row["content"].get("citations")))
    return {"recorded": True}


# ---------------------------------------------------------------- resumos e questionários
class SummaryReq(BaseModel):
    level: str = Field(pattern="^(curto|medio|detalhado)$")
    document_id: uuid.UUID | None = None
    theme: str | None = Field(default=None, max_length=300)


@app.post("/api/summary")
def summary(body: SummaryReq, s: Session):
    if not body.document_id and not (body.theme or "").strip():
        raise HTTPException(400, "Escolha um documento ou informe um tema.")
    return features.summarize(s, body.level, str(body.document_id) if body.document_id else None,
                              (body.theme or "").strip() or None)


class QuizReq(BaseModel):
    n: int = Field(default=5, ge=5, le=10)


@app.post("/api/quiz")
def quiz(body: QuizReq, s: Session):
    return features.make_quiz(s, body.n)


class QuizAnswers(BaseModel):
    answers: list[int | None]


@app.post("/api/quiz/{quiz_id}/submit")
def submit_quiz(quiz_id: uuid.UUID, body: QuizAnswers, s: Session):
    return features.grade_quiz(s, str(quiz_id), body.answers)


# ---------------------------------------------------------------- apoio à avaliação (RF14)
def _admin(request: Request):
    tok = request.headers.get("x-admin-token") or request.query_params.get("token")
    if not settings.admin_token or tok != settings.admin_token:
        raise HTTPException(403, "Acesso restrito à administração.")


@app.get("/api/admin/metrics.csv", dependencies=[Depends(_admin)])
def metrics_csv(days: int = 30):
    return PlainTextResponse(export_csv(days), media_type="text/csv",
                             headers={"Content-Disposition": "attachment; filename=estudaia_metricas.csv"})


@app.get("/api/admin/status", dependencies=[Depends(_admin)])
def admin_status():
    with conn() as c:
        agg = c.execute("SELECT count(*) FILTER (WHERE kind='question') AS perguntas, "
                        "count(*) FILTER (WHERE kind='question' AND refused) AS recusas, "
                        "count(*) FILTER (WHERE NOT ok) AS falhas, "
                        "percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms) FILTER (WHERE kind='question') AS p95 "
                        "FROM events WHERE ts > now() - interval '1 day'").fetchone()
        nsess = c.execute("SELECT count(*) AS n FROM sessions").fetchone()["n"]
    return {"tokens_hoje": quotas.tokens_today(), "teto": rag_cfg()["quotas"]["daily_token_cap"], "sessoes_ativas": nsess,
            **agg}


# ---------------------------------------------------------------- implantação em contêiner único (Hugging Face Spaces)
@app.middleware("http")
async def security_headers(request: Request, call_next):
    resp = await call_next(request)
    resp.headers.setdefault("X-Content-Type-Options", "nosniff")
    resp.headers.setdefault("Referrer-Policy", "no-referrer")
    resp.headers.setdefault("Strict-Transport-Security", "max-age=31536000")
    if request.url.path.startswith("/api/"):
        resp.headers.setdefault("Cache-Control", "no-store")
    return resp


_static = os.getenv("STATIC_DIR")
if _static and Path(_static).is_dir():
    from fastapi.responses import FileResponse
    from fastapi.staticfiles import StaticFiles

    app.mount("/assets", StaticFiles(directory=Path(_static) / "assets"), name="assets")

    @app.get("/{path:path}", include_in_schema=False)
    def spa(path: str):
        if path.startswith("api/"):
            raise HTTPException(404)
        return FileResponse(Path(_static) / "index.html")
