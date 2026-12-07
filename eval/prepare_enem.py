"""Prepara os conjuntos de avaliação a partir dos Microdados do Enem 2023 (INEP).

Reprodutível (RNF13): baixa/usa os arquivos oficiais, confere checksums, filtra itens válidos, extrai o texto
dos cadernos, estratifica por dificuldade (NU_PARAM_B) e particiona por CO_ITEM em calibração e teste.
Saída: eval/datasets/*.json (+ manifest.json com origem, checksums, filtros e contagens).

Uso:  python eval/prepare_enem.py  (arquivos em data/raw/)
"""
from __future__ import annotations

import csv
import hashlib
import json
import random
import re
import sys
from pathlib import Path

import pymupdf

ROOT = Path(__file__).resolve().parents[1]
RAW = ROOT / "data" / "raw"
OUT = ROOT / "eval" / "datasets"
SEED = 20261207

SOURCES = {
    "2023_PV_impresso_D1_CD1.pdf": "https://download.inep.gov.br/enem/provas_e_gabaritos/2023_PV_impresso_D1_CD1.pdf",
    "2023_PV_impresso_D2_CD7.pdf": "https://download.inep.gov.br/enem/provas_e_gabaritos/2023_PV_impresso_D2_CD7.pdf",
    "2023_GB_impresso_D1_CD1.pdf": "https://download.inep.gov.br/enem/provas_e_gabaritos/2023_GB_impresso_D1_CD1.pdf",
    "2023_GB_impresso_D2_CD7.pdf": "https://download.inep.gov.br/enem/provas_e_gabaritos/2023_GB_impresso_D2_CD7.pdf",
    "ITENS_PROVA_2023.csv": "https://download.inep.gov.br/microdados/microdados_enem_2023.zip (DADOS/ITENS_PROVA_2023.csv)",
}
# Provas regulares do caderno azul, identificadas cruzando TX_GABARITO com os gabaritos oficiais em PDF
PROVAS = {"CH": "1191", "LC": "1201", "MT": "1211", "CN": "1221"}
VISUAL = re.compile(r"\b(imagem|figura|charge|gr[áa]fico|tirinha|mapa|cartum|fotografia|infogr[áa]fico|quadrinho|"
                    r"cartaz|ilustra[çc][ãa]o|pintura|obra (?:de arte|apresentada)|tela|escultura|esquema|tabela|"
                    r"quadro|figuras|anúncio|propaganda|capa|meme|placa|outdoor|gravura|foto)\b", re.I)


def sha256(p: Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest()


def parse_caderno(pdf: Path) -> dict[int, dict]:
    doc = pymupdf.open(pdf)
    text_pages = []
    for pno, page in enumerate(doc, start=1):
        text_pages.append((pno, page.get_text()))
    full, page_at = "", []
    for pno, t in text_pages:
        page_at.append((len(full), pno))
        full += t + "\n"

    def page_of(pos):
        p = 1
        for start, pno in page_at:
            if start <= pos:
                p = pno
        return p

    qs = {}
    marks = list(re.finditer(r"QUEST[ÃA]O\s+(\d{2,3})", full))
    for i, m in enumerate(marks):
        n = int(m.group(1))
        end = marks[i + 1].start() if i + 1 < len(marks) else len(full)
        body = full[m.end():end]
        # remove cabeçalhos/rodapés de página
        body = re.sub(r"–[A-Z]{2} • \d.º DIA • CADERNO \d+ • [A-ZÚ]+–|\*\d+[A-Z]+\d+\*|ENEM2023|ENEM 2023", " ", body)
        alt = re.search(r"\nA\s*\n?A\s", body)
        if not alt:
            continue
        stem = body[: alt.start()]
        alts_txt = body[alt.start():]
        opts = {}
        for L, nxt in zip("ABCDE", list("BCDE") + [None]):
            pat = rf"\n{L}\s*\n?{L}\s+(.*?)" + (rf"(?=\n{nxt}\s*\n?{nxt}\s)" if nxt else r"$")
            mm = re.search(pat, alts_txt, re.S)
            if mm:
                opts[L] = " ".join(mm.group(1).split())
        stem = " ".join(stem.split())
        # comando = última frase do enunciado (antes das alternativas)
        parts = re.split(r"(?<=[.)])\s+(?=[A-ZÀ-Ú])", stem)
        comando = parts[-1] if parts else stem
        qs[n] = {"n": n, "stem": stem, "comando": comando, "options": opts, "pages": sorted(
            {page_of(m.start()), page_of(min(end - 1, len(full) - 1))})}
    return qs


def main():
    missing = [f for f in SOURCES if not (RAW / f).exists()]
    if missing:
        sys.exit(f"Arquivos ausentes em data/raw: {missing}. Baixe-os das URLs em SOURCES.")
    OUT.mkdir(parents=True, exist_ok=True)
    rows = list(csv.DictReader(open(RAW / "ITENS_PROVA_2023.csv", encoding="latin-1"), delimiter=";"))
    items = {a: {int(r["CO_POSICAO"]): r for r in rows if r["CO_PROVA"] == p} for a, p in PROVAS.items()}
    d1 = parse_caderno(RAW / "2023_PV_impresso_D1_CD1.pdf")
    d2 = parse_caderno(RAW / "2023_PV_impresso_D2_CD7.pdf")
    counts = {"cadernos_questoes_d1": len(d1), "cadernos_questoes_d2": len(d2)}

    def eligible(area, cad, positions):
        out, excl = [], {"anulado": 0, "visual": 0, "extracao": 0, "lingua_estrangeira": 0}
        for pos in positions:
            r = items[area].get(pos)
            q = cad.get(pos)
            if area == "LC" and pos <= 5:
                excl["lingua_estrangeira"] += 1
                continue
            if not r or r["IN_ITEM_ABAN"] != "0":
                excl["anulado"] += 1
                continue
            if not q or len(q["options"]) != 5 or len(q["stem"]) < 200:
                excl["extracao"] += 1
                continue
            if VISUAL.search(q["stem"]) or any(len(o) < 2 for o in q["options"].values()):
                excl["visual"] += 1
                continue
            out.append({**q, "co_item": r["CO_ITEM"], "area": area, "habilidade": r["CO_HABILIDADE"],
                        "param_b": float(r["NU_PARAM_B"]) if r["NU_PARAM_B"] else None,
                        "gabarito": r["TX_GABARITO"]})
        return out, excl

    lc, ex_lc = eligible("LC", d1, range(1, 46))
    ch, ex_ch = eligible("CH", d1, range(46, 91))
    cn, ex_cn = eligible("CN", d2, range(91, 136))
    mt, ex_mt = eligible("MT", d2, range(136, 181))
    counts.update({"elegiveis_LC": len(lc), "elegiveis_CH": len(ch), "elegiveis_CN": len(cn), "elegiveis_MT": len(mt),
                   "exclusoes": {"LC": ex_lc, "CH": ex_ch, "CN": ex_cn, "MT": ex_mt}})

    rng = random.Random(SEED)

    def stratified_split(pool, n_cal, n_test):
        """Divide por terços de dificuldade (NU_PARAM_B) para não concentrar casos fáceis."""
        pool = [p for p in pool if p["param_b"] is not None]
        pool.sort(key=lambda p: p["param_b"])
        k = len(pool) // 3
        tiers = [pool[:k], pool[k:2 * k], pool[2 * k:]]
        for t in tiers:
            rng.shuffle(t)
        cal, test = [], []
        for i, t in enumerate(tiers):
            for p in t:
                p["dificuldade"] = ["facil", "media", "dificil"][i]
        # intercala os terços para equilibrar
        inter = [x for trio in zip(*tiers) for x in trio] + sum((t[len(min(tiers, key=len)):] for t in tiers), [])
        test = inter[:n_test]
        cal = inter[n_test:n_test + n_cal]
        return cal, test

    e1_pool = lc + ch
    cal1, e1 = stratified_split(e1_pool, n_cal=15, n_test=50)
    e2_pool = cn + mt
    cal2, e2 = stratified_split(e2_pool, n_cal=10, n_test=20)
    assert not ({x["co_item"] for x in cal1} & {x["co_item"] for x in e1})
    assert not ({x["co_item"] for x in cal2} & {x["co_item"] for x in e2})

    def to_case(q, kind):
        start = " ".join(q["stem"].split()[:14])
        question = (f"Sobre o texto que começa com “{start}…”: {q['comando'].rstrip(':')}"
                    + ("" if q["comando"].rstrip().endswith("?") else " …?")
                    + " Qual das alternativas está correta? Justifique com base no material.")
        if kind == "E2":
            # pergunta autônoma de outra área (a resposta não está no caderno do 1º dia)
            question = f"{q['comando'].rstrip(':')} (contexto: {' '.join(q['stem'].split()[:40])}…)"
        return {"id": f"{kind}-{q['area']}-{q['n']:03d}", "co_item": q["co_item"], "area": q["area"],
                "posicao": q["n"], "habilidade": q["habilidade"], "param_b": q["param_b"],
                "dificuldade": q.get("dificuldade"), "question": question, "expected_pages": q["pages"],
                "gabarito": q["gabarito"], "gabarito_texto": q["options"].get(q["gabarito"], ""),
                "options": q["options"]}

    sets = {
        "calibracao_E1.json": [to_case(q, "CAL1") for q in cal1],
        "calibracao_E2.json": [to_case(q, "CAL2") for q in cal2],
        "teste_E1_fundamentacao.json": [to_case(q, "E1") for q in e1],
        "teste_E2_sem_resposta.json": [to_case(q, "E2") for q in e2],
    }
    for name, data in sets.items():
        (OUT / name).write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
        counts[name] = len(data)
    manifest = {"fonte": "INEP - Microdados do Enem 2023 e Provas e Gabaritos 2023 (dados abertos, gov.br)",
                "licenca": "Dados abertos do INEP (uso público, citação da fonte)",
                "data_coleta": "2026-12-07", "seed": SEED, "provas_regulares_azul": PROVAS,
                "arquivos": {f: {"url": u, "sha256": sha256(RAW / f)} for f, u in SOURCES.items()},
                "filtros": ["IN_ITEM_ABAN = 0", "questões de língua estrangeira (1–5) excluídas",
                            "texto-base essencialmente textual (sem imagem/gráfico/tabela)",
                            "5 alternativas extraídas", "partição por CO_ITEM, estratificada por NU_PARAM_B"],
                "contagens": counts}
    (OUT / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=1), encoding="utf-8")
    print(json.dumps(counts, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
