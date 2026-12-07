"""Acesso ao PostgreSQL (pgvector + full-text em português)."""
from __future__ import annotations

from contextlib import contextmanager

import psycopg
from pgvector.psycopg import register_vector
from psycopg.rows import dict_row
from psycopg_pool import ConnectionPool

from .config import settings

SCHEMA = """
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS sessions (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    token_hash  text UNIQUE NOT NULL,
    anon_id     text NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    last_seen   timestamptz NOT NULL DEFAULT now(),
    is_sample   boolean NOT NULL DEFAULT false
);

CREATE TABLE IF NOT EXISTS documents (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    session_id  uuid NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    filename    text NOT NULL,
    kind        text NOT NULL,              -- pdf | txt | md
    size_bytes  integer NOT NULL,
    status      text NOT NULL DEFAULT 'aguardando',  -- aguardando | processando | concluido | erro
    error       text,
    pages       integer,
    n_chunks    integer,
    blob        bytea,                      -- apagado logo após a extração (minimização)
    timings     jsonb,
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS documents_session_idx ON documents(session_id);

CREATE TABLE IF NOT EXISTS chunks (
    id          bigserial PRIMARY KEY,
    document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    session_id  uuid NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    ord         integer NOT NULL,
    page        integer,
    section     text,
    content     text NOT NULL,
    n_tokens    integer NOT NULL,
    flagged     boolean NOT NULL DEFAULT false,   -- contém padrão de injeção (tratado como dado)
    tsv         tsvector GENERATED ALWAYS AS (to_tsvector('portuguese', content)) STORED,
    embedding   vector(768)
);
CREATE INDEX IF NOT EXISTS chunks_session_idx ON chunks(session_id);
CREATE INDEX IF NOT EXISTS chunks_tsv_idx ON chunks USING gin(tsv);
CREATE INDEX IF NOT EXISTS chunks_hnsw_idx ON chunks USING hnsw (embedding vector_cosine_ops);

CREATE TABLE IF NOT EXISTS messages (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    session_id  uuid NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    role        text NOT NULL,      -- user | assistant
    content     jsonb NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS messages_session_idx ON messages(session_id, created_at);

CREATE TABLE IF NOT EXISTS quizzes (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    session_id  uuid NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    items       jsonb NOT NULL,     -- inclui gabarito; nunca enviado antes da submissão
    submitted   boolean NOT NULL DEFAULT false,
    created_at  timestamptz NOT NULL DEFAULT now()
);

-- Eventos anônimos (RF14/RNF12): sem texto de documentos ou conversas.
CREATE TABLE IF NOT EXISTS events (
    id          bigserial PRIMARY KEY,
    ts          timestamptz NOT NULL DEFAULT now(),
    corr_id     text NOT NULL,
    anon_session text,
    kind        text NOT NULL,      -- question | upload | index | summary | quiz | feedback | error | delete
    ok          boolean NOT NULL DEFAULT true,
    latency_ms  integer,
    cited       boolean,
    refused     boolean,
    tokens      integer,
    rating      text,
    reason      text,
    error       text,
    detail      jsonb
);
CREATE INDEX IF NOT EXISTS events_ts_idx ON events(ts);
"""

_pool: ConnectionPool | None = None


def _configure(conn: psycopg.Connection) -> None:
    register_vector(conn)
    conn.execute("SET hnsw.ef_search = 100")
    conn.commit()


def pool() -> ConnectionPool:
    global _pool
    if _pool is None:
        _pool = ConnectionPool(
            settings.database_url,
            min_size=1,
            max_size=8,
            kwargs={"row_factory": dict_row, "autocommit": False},
            configure=_configure,
            open=True,
        )
    return _pool


@contextmanager
def conn():
    with pool().connection() as c:
        yield c


def init_schema() -> None:
    with psycopg.connect(settings.database_url, autocommit=True) as c:
        c.execute("SELECT pg_advisory_lock(424242)")
        try:
            c.execute(SCHEMA)
        finally:
            c.execute("SELECT pg_advisory_unlock(424242)")
