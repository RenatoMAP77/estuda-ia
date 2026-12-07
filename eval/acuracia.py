"""Acurácia das respostas do E1 em relação ao gabarito oficial do INEP (análise posterior, sem chamar modelos).

A métrica principal do E1 (citação compatível) mede se a resposta cita a página certa; ela não diz se a alternativa
escolhida é a correta. Este script identifica, em cada resposta, qual alternativa foi adotada:

1. menção explícita ("alternativa C", "alternativa AA", "(D)");
2. senão, a alternativa cujas palavras de conteúdo aparecem na resposta com cobertura >= 0,6 e pelo menos
   0,2 acima da segunda colocada.

Respostas que não se encaixam em nenhum critério ficam como "indeterminada" (não contam como acerto).

    python eval/acuracia.py eval/results/E1_*.json
"""
from __future__ import annotations

import json
import re
import sys
import unicodedata
from pathlib import Path

AQUI = Path(__file__).parent
STOP = set("""a o e é de da do das dos em no na nos nas um uma uns umas para por com sem que se ao aos à às ou como mais
menos seu sua seus suas pelo pela pelos pelas entre sobre sob este esta isso esse essa ele ela eles elas the of and
""".split())


def toks(s: str) -> set[str]:
    s = unicodedata.normalize("NFKD", s.lower())
    s = "".join(c for c in s if not unicodedata.combining(c))
    return {t for t in re.findall(r"[a-z0-9]+", s) if len(t) > 2 and t not in STOP}


def chosen(answer: str, options: dict[str, str]) -> tuple[str | None, str]:
    m = re.search(r"(?i:alternativa)\s*\(?\s*([A-E])\1?\b\)?", answer) or re.search(r"\(([A-E])\)", answer)
    if m:
        return m.group(1).upper(), "letra"
    a = toks(answer)
    cov = sorted(((len(toks(t) & a) / max(1, len(toks(t))), k) for k, t in options.items()), reverse=True)
    if cov[0][0] >= 0.6 and cov[0][0] - cov[1][0] >= 0.2:
        return cov[0][1], f"cobertura {cov[0][0]:.2f}"
    return None, f"indeterminada (melhor {cov[0][1]} {cov[0][0]:.2f}, 2ª {cov[1][1]} {cov[1][0]:.2f})"


def main(files: list[str]) -> None:
    items = {it["id"]: it for it in json.loads((AQUI / "datasets" / "teste_E1_fundamentacao.json").read_text("utf-8"))}
    rows = [r for f in files for r in json.loads(Path(f).read_text("utf-8"))["rows"]]
    out = []
    for r in rows:
        it = items[r["id"]]
        if r.get("error"):
            status, letter, how = "erro", None, r["error"]
        elif r["refused"]:
            status, letter, how = "recusa", None, r.get("reason") or ""
        else:
            letter, how = chosen(r["answer"] or "", it["options"])
            status = "indeterminada" if letter is None else ("acerto" if letter == it["gabarito"] else "erro_de_alternativa")
        out.append({"id": r["id"], "gabarito": it["gabarito"], "escolhida": letter, "status": status, "criterio": how,
                    "citation_ok": r.get("citation_ok")})
    n = len(out)
    cont = {s: sum(o["status"] == s for o in out) for s in ["acerto", "erro_de_alternativa", "indeterminada", "recusa", "erro"]}
    resp = cont["acerto"] + cont["erro_de_alternativa"] + cont["indeterminada"]
    summary = {"n": n, **cont,
               "acuracia_sobre_total_pct": round(100 * cont["acerto"] / n, 1) if n else 0,
               "acuracia_entre_respondidas_pct": round(100 * cont["acerto"] / resp, 1) if resp else 0,
               "arquivos": [Path(f).name for f in files]}
    dest = AQUI / "results" / "E1_acuracia_gabarito.json"
    dest.write_text(json.dumps({"summary": summary, "rows": out}, ensure_ascii=False, indent=2), "utf-8")
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    for o in out:
        print(o["id"], o["gabarito"], o["escolhida"], o["status"], o["criterio"])


if __name__ == "__main__":
    main(sys.argv[1:])
