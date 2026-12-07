"""Etapa 13: resumos (map-reduce) e questionários validados (RF08, RF09, RF10)."""
from __future__ import annotations

import random
import re
import time
import uuid

from psycopg.types.json import Jsonb

from . import quotas
from .ai_models import rerank
from .config import rag
from .db import conn
from .llm import chat, parse_json
from .observability import log_event
from .prompts import LEVELS, QUIZ_SCHEMA, QUIZ_SYSTEM, SUMMARY_MAP_SYSTEM, SUMMARY_REDUCE_SYSTEM, SUMMARY_SCHEMA
from .rag import hybrid_search, output_filter, rerank_candidates, verify

GROUP_TOKENS = 1500
MAX_GROUPS = 3


def _ctx_block(chunks: list[dict]) -> str:
    parts = []
    for c in chunks:
        loc = f'pagina="{c["page"]}"' if c["page"] else f'secao="{(c["section"] or "").replace(chr(34), "")}"'
        parts.append(f'<trecho id="{c["tid"]}" arquivo="{c["filename"]}" {loc}>\n{c["content"]}\n</trecho>')
    return "<trechos>\n" + "\n".join(parts) + "\n</trechos>"


def _cite_list(chunks_by_tid: dict, tids: list[str]) -> list[dict]:
    return [{"chunk_id": chunks_by_tid[t]["id"], "filename": chunks_by_tid[t]["filename"],
             "page": chunks_by_tid[t]["page"], "section": chunks_by_tid[t]["section"]} for t in tids]


# ---------------------------------------------------------------- resumo
def summarize(session: dict, level: str, document_id: str | None, theme: str | None) -> dict:
    corr = uuid.uuid4().hex[:12]
    t0 = time.perf_counter()
    sid = str(session["id"])
    if level not in LEVELS:
        raise ValueError("Nível inválido. Use curto, medio ou detalhado.")
    quotas.check_generation(sid)
    if theme:
        cands = rerank_candidates(theme, hybrid_search(sid, theme))
        tau = rag()["retrieval"]["tau"]
        chunks = [c for c in cands[:8] if c["score"] >= tau]
        if not chunks:
            return {"refused": True, "message": "Não encontrei nos seus materiais conteúdo sobre esse tema.",
                    "points": [], "corr_id": corr}
        chunks.sort(key=lambda c: (c["filename"], c["ord"]))
        total = len(chunks)  # só os trechos relevantes ao tema
    else:
        with conn() as c:
            chunks = c.execute(
                "SELECT ch.id, ch.content, ch.page, ch.section, ch.ord, ch.n_tokens, ch.embedding, d.filename "
                "FROM chunks ch JOIN documents d ON d.id=ch.document_id WHERE ch.session_id=%s AND d.id=%s "
                "ORDER BY ch.ord", (sid, document_id)).fetchall()
        if not chunks:
            raise ValueError("Documento não encontrado ou ainda não processado.")
        total = len(chunks)
    chunks = [dict(c) for c in chunks]
    # Seleciona trechos espaçados quando o material excede o orçamento (transparência: informado ao usuário)
    budget = GROUP_TOKENS * MAX_GROUPS
    if sum(c["n_tokens"] for c in chunks) > budget:
        n_fit = max(1, int(len(chunks) * budget / sum(c["n_tokens"] for c in chunks)))
        step = len(chunks) / n_fit
        chunks = [chunks[int(i * step)] for i in range(n_fit)]
    for i, c in enumerate(chunks, start=1):
        c["tid"] = f"T{i}"
    by_tid = {c["tid"]: c for c in chunks}
    groups, cur, ct = [], [], 0
    for c in chunks:
        if cur and ct + c["n_tokens"] > GROUP_TOKENS:
            groups.append(cur)
            cur, ct = [], 0
        cur.append(c)
        ct += c["n_tokens"]
    if cur:
        groups.append(cur)
    quotas.count_generation(sid)
    tokens = 0
    partial = []
    if len(groups) > 1:  # map
        for g in groups[:MAX_GROUPS]:
            content, usage = chat([{"role": "system", "content": SUMMARY_MAP_SYSTEM},
                                   {"role": "user", "content": _ctx_block(g) + "\n\nResuma os pontos principais "
                                                                                "destes trechos, citando os IDs."}],
                                  schema=SUMMARY_SCHEMA, max_tokens=1200)
            tokens += int(usage.get("total_tokens", 0))
            partial.extend(parse_json(content).get("points", []))
    if len(groups) > 1:  # reduce
        lines = "\n".join(f"- {p.get('text', '')} (fontes: {', '.join(p.get('citations', []))})" for p in partial)
        content, usage = chat([{"role": "system", "content": SUMMARY_REDUCE_SYSTEM},
                               {"role": "user", "content": f"Resumos parciais:\n{lines}\n\n{LEVELS[level]} "
                                                           "Mantenha em cada ponto os IDs de fonte."}],
                              schema=SUMMARY_SCHEMA, max_tokens=1600)
        tokens += int(usage.get("total_tokens", 0))
        final = parse_json(content).get("points", [])
    else:
        content, usage = chat([{"role": "system", "content": SUMMARY_MAP_SYSTEM},
                               {"role": "user", "content": _ctx_block(groups[0]) + f"\n\n{LEVELS[level]}"}],
                              schema=SUMMARY_SCHEMA, max_tokens=1600)
        tokens += int(usage.get("total_tokens", 0))
        final = parse_json(content).get("points", [])
    quotas.add_tokens(tokens)
    kept, stats = verify({"sentences": final}, chunks)
    kept = [k for k in kept if output_filter(k["text"])]
    points = [{"text": k["text"], "sources": _cite_list(by_tid, k["citations"])} for k in kept]
    lat = int((time.perf_counter() - t0) * 1000)
    log_event("summary", corr, session["anon_id"], ok=True, latency_ms=lat, tokens=tokens, cited=bool(points),
              detail={"level": level, "scope": "tema" if theme else "documento", "used_chunks": len(chunks),
                      "total_chunks": total, **stats})
    return {"refused": not points, "points": points, "level": level, "used_chunks": len(chunks),
            "total_chunks": total, "corr_id": corr,
            "message": None if points else "Não foi possível produzir um resumo verificável. Tente novamente."}


# ---------------------------------------------------------------- questionário
def _norm(s: str) -> str:
    return " ".join(re.findall(r"\w+", s.lower()))


def _strip_label(o: str) -> str:
    """Remove rótulos copiados do caderno ("AA texto", "B) texto"); a interface já numera as alternativas."""
    return re.sub(r"^\s*(?:([A-E])\1|[A-Ea-e]\s*[).:\-–])\s+", "", o).strip()


def _jacc(a: str, b: str) -> float:
    sa, sb = set(_norm(a).split()), set(_norm(b).split())
    return len(sa & sb) / max(1, len(sa | sb))


def validate_questions(qs: list[dict], by_tid: dict, n: int) -> tuple[list[dict], dict]:
    """Descarta itens mal formados, duplicados, ambíguos ou cuja resposta não é confirmada pelo trecho."""
    stats = {"generated": len(qs), "malformed": 0, "duplicate": 0, "unsupported": 0, "ambiguous": 0}
    tau = rag()["retrieval"]["tau"]
    margin = rag().get("quiz", {}).get("ambiguity_margin", 0.0)
    out: list[dict] = []
    for q in qs:
        opts = [_strip_label(str(o)) for o in q.get("options", [])]
        ci = q.get("correct_index")
        src = q.get("source")
        if (len(opts) != 5 or not isinstance(ci, int) or not 0 <= ci < 5 or src not in by_tid
                or not str(q.get("stem", "")).strip() or len({_norm(o) for o in opts}) != 5
                or not all(output_filter(x) for x in [q.get("stem", ""), *opts, q.get("explanation", "")])):
            stats["malformed"] += 1
            continue
        if any(_jacc(q["stem"], o["stem"]) > 0.7 for o in out):
            stats["duplicate"] += 1
            continue
        chunk = by_tid[src]["content"]
        scores = [rerank(f"{q['stem']} {o}", [chunk])[0] for o in opts]
        if scores[ci] < tau:
            stats["unsupported"] += 1
            continue
        if any(scores[j] > scores[ci] + margin for j in range(5) if j != ci):
            stats["ambiguous"] += 1
            continue
        out.append({"stem": q["stem"].strip(), "options": opts, "correct_index": ci,
                    "explanation": str(q.get("explanation", "")).strip(), "source_tid": src})
        if len(out) >= n:
            break
    return out, stats


def make_quiz(session: dict, n: int) -> dict:
    corr = uuid.uuid4().hex[:12]
    t0 = time.perf_counter()
    sid = str(session["id"])
    n = max(5, min(10, int(n)))
    quotas.check_generation(sid)
    with conn() as c:
        rows = c.execute(
            "SELECT ch.id, ch.content, ch.page, ch.section, ch.ord, ch.n_tokens, ch.document_id, d.filename "
            "FROM chunks ch JOIN documents d ON d.id=ch.document_id WHERE ch.session_id=%s AND NOT ch.flagged "
            "AND ch.n_tokens > 120", (sid,)).fetchall()
    if not rows:
        raise ValueError("Não há conteúdo processado suficiente para gerar um questionário.")
    rng = random.Random()
    rows = [dict(r) for r in rows]
    rng.shuffle(rows)
    picked, used = [], 0
    for r in rows:
        if used + r["n_tokens"] > 2000:
            continue
        picked.append(r)
        used += r["n_tokens"]
        if len(picked) >= 4:
            break
    picked.sort(key=lambda r: (r["filename"], r["ord"]))
    for i, r in enumerate(picked, start=1):
        r["tid"] = f"T{i}"
    by_tid = {r["tid"]: r for r in picked}
    quotas.count_generation(sid)
    content, usage = chat([{"role": "system", "content": QUIZ_SYSTEM},
                           {"role": "user", "content": _ctx_block(picked) + f"\n\nCrie {n + 3} questões objetivas, "
                                                                            "distribuídas entre os trechos."}],
                          schema=QUIZ_SCHEMA, max_tokens=3500, timeout=40)
    tokens = int(usage.get("total_tokens", 0))
    quotas.add_tokens(tokens)
    items, stats = validate_questions(parse_json(content).get("questions", []), by_tid, n)
    if len(items) < 5:
        log_event("quiz", corr, session["anon_id"], ok=False, tokens=tokens, error="poucos_itens_validos",
                  detail=stats)
        raise ValueError(
            f"Só {len(items)} questões passaram na validação automática (mínimo 5): de {stats['generated']} geradas, "
            f"{stats['duplicate']} duplicadas, {stats['ambiguous']} ambíguas, {stats['unsupported']} sem apoio no "
            f"trecho e {stats['malformed']} mal formadas foram descartadas. Tente gerar novamente.")
    for it in items:
        src = by_tid[it.pop("source_tid")]
        it["source"] = {"chunk_id": src["id"], "filename": src["filename"], "page": src["page"],
                        "section": src["section"]}
    with conn() as c:
        row = c.execute("INSERT INTO quizzes (session_id, items) VALUES (%s,%s) RETURNING id",
                        (sid, Jsonb(items))).fetchone()
        c.commit()
    lat = int((time.perf_counter() - t0) * 1000)
    log_event("quiz", corr, session["anon_id"], ok=True, latency_ms=lat, tokens=tokens, detail=stats)
    # O gabarito fica no servidor até o envio das respostas
    return {"quiz_id": str(row["id"]), "corr_id": corr, "validation": stats,
            "questions": [{"n": i + 1, "stem": it["stem"], "options": it["options"]} for i, it in enumerate(items)]}


def grade_quiz(session: dict, quiz_id: str, answers: list[int | None]) -> dict:
    sid = str(session["id"])
    with conn() as c:
        row = c.execute("SELECT items FROM quizzes WHERE id=%s AND session_id=%s", (quiz_id, sid)).fetchone()
        if not row:
            raise ValueError("Questionário não encontrado nesta sessão.")
        c.execute("UPDATE quizzes SET submitted=true WHERE id=%s", (quiz_id,))
        c.commit()
    items = row["items"]
    results, score = [], 0
    for i, it in enumerate(items):
        a = answers[i] if i < len(answers) else None
        ok = a == it["correct_index"]
        score += ok
        results.append({"n": i + 1, "your_answer": a, "correct_index": it["correct_index"], "correct": ok,
                        "explanation": it["explanation"], "source": it["source"]})
    return {"score": score, "total": len(items), "results": results}
