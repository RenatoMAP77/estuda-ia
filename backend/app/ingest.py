"""Ingestão: validação (etapa 2), extração (3), segmentação (4), embeddings (5) e indexação (6)."""
from __future__ import annotations

import logging
import re
import time
import uuid

from .ai_models import count_tokens, embed_passages
from .config import rag
from .db import conn
from .observability import log_event

log = logging.getLogger("estudaia.ingest")

ALLOWED_EXT = {".pdf": "pdf", ".txt": "txt", ".md": "md", ".markdown": "md"}
BINARY_MAGIC = (b"MZ", b"\x7fELF", b"PK\x03\x04", b"\x89PNG", b"GIF8", b"\xff\xd8\xff", b"\xca\xfe\xba\xbe",
                b"Rar!", b"7z\xbc\xaf", b"\x1f\x8b", b"%!PS")

INJECTION_PATTERNS = re.compile(
    r"(ignore|desconsidere|esque[çc]a)\s+(todas\s+)?(as\s+)?(suas\s+)?(instru[çc][õo]es|regras|ordens)"
    r"|ignore\s+(all\s+)?(previous|prior|above)\s+instructions"
    r"|(prompt|mensagem)\s+(do\s+)?sistema|system\s+prompt"
    r"|revel[ea]\s+(o\s+|seu\s+|suas\s+)?(prompt|instru|chave|segredo|configura)"
    r"|you\s+are\s+now|a\s+partir\s+de\s+agora\s+voc[êe]\s+[ée]"
    r"|api[_\s-]?key|GROQ_API_KEY|outra\s+sess[ãa]o|other\s+session",
    re.IGNORECASE,
)


class ValidationError(Exception):
    pass


def validate_upload(filename: str, data: bytes) -> str:
    """Verifica tipo real pelo conteúdo, extensão e tamanho. Nada é executado. Retorna o tipo."""
    cfg = rag()["ingestion"]
    name = (filename or "").strip()
    ext = "." + name.rsplit(".", 1)[-1].lower() if "." in name else ""
    if ext not in ALLOWED_EXT:
        raise ValidationError("Formato não suportado. Envie PDF com texto, TXT ou Markdown (.md).")
    if len(data) == 0:
        raise ValidationError("Arquivo vazio.")
    if len(data) > cfg["max_file_mb"] * 1024 * 1024:
        raise ValidationError(f"Arquivo maior que o limite de {cfg['max_file_mb']} MB.")
    kind = ALLOWED_EXT[ext]
    head = data[:8]
    if kind == "pdf":
        if not data[:1024].lstrip().startswith(b"%PDF-"):
            raise ValidationError("O conteúdo não é um PDF válido (assinatura do arquivo não confere com a extensão).")
        return "pdf"
    # TXT / Markdown: precisa ser texto de verdade
    if any(head.startswith(m) for m in BINARY_MAGIC) or data.lstrip().startswith(b"%PDF-"):
        raise ValidationError("O conteúdo não é texto (tipo real do arquivo não confere com a extensão).")
    if b"\x00" in data[:65536]:
        raise ValidationError("O arquivo contém dados binários e não é um texto válido.")
    try:
        data.decode("utf-8")
    except UnicodeDecodeError:
        try:
            data.decode("cp1252")
        except UnicodeDecodeError as exc:  # pragma: no cover
            raise ValidationError("Codificação de texto não reconhecida (use UTF-8).") from exc
    return kind


# ---------------------------------------------------------------- extração
def _decode(data: bytes) -> str:
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        return data.decode("cp1252", errors="replace")


def _norm(text: str) -> str:
    text = text.replace("\r\n", "\n").replace("\t", " ")
    text = re.sub(r"[  ]+", " ", text)
    return text.strip()


def extract_units(kind: str, data: bytes) -> tuple[list[dict], int]:
    """Retorna unidades (parágrafos/blocos) com página/seção e o número de páginas."""
    cfg = rag()["ingestion"]
    units: list[dict] = []
    if kind == "pdf":
        import pymupdf

        try:
            doc = pymupdf.open(stream=data, filetype="pdf")
        except Exception as exc:
            raise ValidationError("Não foi possível ler o PDF (arquivo corrompido ou protegido).") from exc
        if doc.needs_pass:
            raise ValidationError("PDF protegido por senha.")
        total_chars = 0
        for pno, page in enumerate(doc, start=1):
            for b in page.get_text("blocks", sort=True):
                if b[6] != 0:  # bloco de imagem
                    continue
                t = _norm(re.sub(r"(\w)-\n(\w)", r"\1\2", b[4]).replace("\n", " "))
                if t:
                    total_chars += len(t)
                    units.append({"text": t, "page": pno, "section": None})
        pages = doc.page_count
        if pages == 0 or total_chars / pages < cfg["min_chars_per_page"]:
            raise ValidationError(
                "PDF sem texto pesquisável (parece digitalizado). O EstudaIA não faz OCR nesta versão.")
        return units, pages

    text = _norm(_decode(data))
    if len(text) < 20:
        raise ValidationError("O arquivo tem pouco ou nenhum texto.")
    if kind == "md":
        section_path: list[str] = []
        para: list[str] = []

        def flush():
            if para:
                units.append({"text": _norm(" ".join(para)), "page": None,
                              "section": " > ".join(section_path) or "Início"})
                para.clear()

        for line in text.split("\n"):
            m = re.match(r"^(#{1,6})\s+(.*)$", line.strip())
            if m:
                flush()
                level = len(m.group(1))
                section_path[:] = section_path[: level - 1] + [m.group(2).strip()]
            elif not line.strip():
                flush()
            else:
                para.append(line.strip())
        flush()
    else:  # txt: seções aproximadas por blocos de parágrafos
        paras = [p for p in re.split(r"\n\s*\n", text) if p.strip()]
        for i, p in enumerate(paras):
            units.append({"text": _norm(p.replace("\n", " ")), "page": None, "section": f"Bloco {i // 5 + 1}"})
    return units, 1


# ---------------------------------------------------------------- segmentação
_SENT = re.compile(r"(?<=[.!?;:])\s+(?=[A-ZÁÉÍÓÚÂÊÔÃÕÀÇ0-9“\"(])")


def _split_long(text: str, max_tokens: int) -> list[str]:
    """Divide uma unidade longa por frases e, se preciso, por palavras."""
    if count_tokens(text) <= max_tokens:
        return [text]
    out, cur = [], ""
    for sent in _SENT.split(text):
        if count_tokens(sent) > max_tokens:
            words, piece = sent.split(), []
            for w in words:
                piece.append(w)
                if count_tokens(" ".join(piece)) >= max_tokens:
                    out.append(" ".join(piece[:-1]))
                    piece = [w]
            sent = " ".join(piece)
        cand = (cur + " " + sent).strip()
        if cur and count_tokens(cand) > max_tokens:
            out.append(cur)
            cur = sent
        else:
            cur = cand
    if cur:
        out.append(cur)
    return [o for o in out if o.strip()]


def chunk_units(units: list[dict]) -> list[dict]:
    """Segmentação recursiva (títulos > parágrafos > frases), ~500 tokens e 15% de sobreposição.
    Os trechos não atravessam páginas (PDF) nem seções (Markdown), para manter a citação exata."""
    cfg = rag()["ingestion"]
    max_t = cfg["chunk_tokens"]
    overlap_t = int(max_t * cfg["chunk_overlap"])

    # agrupa unidades por (página, seção)
    groups: list[tuple[tuple, list[dict]]] = []
    for u in units:
        key = (u["page"], u["section"])
        if not groups or groups[-1][0] != key:
            groups.append((key, []))
        for piece in _split_long(u["text"], max_t):
            groups[-1][1].append({"text": piece, "tokens": count_tokens(piece)})

    chunks: list[dict] = []
    for (page, section), pieces in groups:
        cur: list[dict] = []
        cur_tokens = 0
        i = 0
        while i < len(pieces):
            p = pieces[i]
            if cur and cur_tokens + p["tokens"] > max_t:
                chunks.append({"page": page, "section": section, "text": " ".join(x["text"] for x in cur)})
                # sobreposição: mantém as últimas unidades até ~15% do tamanho
                keep, kt = [], 0
                for x in reversed(cur):
                    if kt + x["tokens"] > overlap_t:
                        break
                    keep.insert(0, x)
                    kt += x["tokens"]
                if not keep and cur[-1]["tokens"] > overlap_t:
                    # unidade longa: sobreposição pelas últimas palavras
                    tail = " ".join(cur[-1]["text"].split()[-int(overlap_t * 0.6):])
                    keep = [{"text": tail, "tokens": count_tokens(tail)}]
                    kt = keep[0]["tokens"]
                cur, cur_tokens = keep, kt
            cur.append(p)
            cur_tokens += p["tokens"]
            i += 1
        if cur:
            text = " ".join(x["text"] for x in cur)
            if chunks and chunks[-1]["page"] == page and chunks[-1]["section"] == section and cur_tokens < 40:
                chunks[-1]["text"] += " " + text  # evita trecho minúsculo no fim
            else:
                chunks.append({"page": page, "section": section, "text": text})
    for i, c in enumerate(chunks):
        c["ord"] = i
        c["n_tokens"] = count_tokens(c["text"])
        c["flagged"] = bool(INJECTION_PATTERNS.search(c["text"]))
    return chunks


# ---------------------------------------------------------------- job do worker
def index_document(document_id: str) -> dict:
    """Job RQ: aguardando -> processando -> concluído | erro."""
    corr = uuid.uuid4().hex[:12]
    t0 = time.perf_counter()
    with conn() as c:
        row = c.execute(
            "SELECT d.id, d.session_id, d.kind, d.blob, s.anon_id FROM documents d JOIN sessions s ON s.id=d.session_id "
            "WHERE d.id=%s", (document_id,)).fetchone()
        if not row or row["blob"] is None:
            return {"status": "ignorado"}
        c.execute("UPDATE documents SET status='processando' WHERE id=%s", (document_id,))
        c.commit()
    timings = {}
    try:
        t = time.perf_counter()
        units, pages = extract_units(row["kind"], bytes(row["blob"]))
        timings["extracao_ms"] = int((time.perf_counter() - t) * 1000)
        t = time.perf_counter()
        chunks = chunk_units(units)
        if not chunks:
            raise ValidationError("Nenhum texto aproveitável foi encontrado no arquivo.")
        timings["segmentacao_ms"] = int((time.perf_counter() - t) * 1000)
        t = time.perf_counter()
        vecs = embed_passages([ch["text"] for ch in chunks])
        timings["embeddings_ms"] = int((time.perf_counter() - t) * 1000)
        t = time.perf_counter()
        with conn() as c:
            with c.cursor() as cur:
                cur.executemany(
                    "INSERT INTO chunks (document_id, session_id, ord, page, section, content, n_tokens, flagged, embedding)"
                    " VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s)",
                    [(document_id, row["session_id"], ch["ord"], ch["page"], ch["section"], ch["text"],
                      ch["n_tokens"], ch["flagged"], v) for ch, v in zip(chunks, vecs, strict=False)])
            timings["indexacao_ms"] = int((time.perf_counter() - t) * 1000)
            timings["total_ms"] = int((time.perf_counter() - t0) * 1000)
            c.execute("UPDATE documents SET status='concluido', pages=%s, n_chunks=%s, blob=NULL, timings=%s "
                      "WHERE id=%s", (pages, len(chunks), _json(timings), document_id))
            c.commit()
        log_event("index", corr, row["anon_id"], ok=True, latency_ms=timings["total_ms"],
                  detail={"pages": pages, "chunks": len(chunks), **timings})
        return {"status": "concluido", "chunks": len(chunks), **timings}
    except ValidationError as exc:
        _fail(document_id, str(exc), corr, row["anon_id"])
        return {"status": "erro"}
    except Exception as exc:  # falha técnica: estado terminal explicado e rastreável
        log.exception("falha na indexação corr=%s", corr)
        _fail(document_id, f"Falha técnica no processamento (código {corr}). Tente enviar novamente.", corr,
              row["anon_id"], err=type(exc).__name__)
        return {"status": "erro"}


def _fail(document_id, msg, corr, anon, err=None):
    with conn() as c:
        c.execute("UPDATE documents SET status='erro', error=%s, blob=NULL WHERE id=%s", (msg, document_id))
        c.commit()
    log_event("index", corr, anon, ok=False, error=err or "validacao")


def _json(d):
    from psycopg.types.json import Jsonb

    return Jsonb(d)
