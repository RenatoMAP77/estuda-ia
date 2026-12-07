"""LLM simulado e determinístico, usado na CI e nos testes de contrato (sem custo e sem rede).

MOCK_LLM_MODE permite simular falhas: normal | invalid_json | bad_ids | unsupported | leak | rate_limit.
"""
from __future__ import annotations

import json
import os
import re

from .llm import LLMError

TRECHO = re.compile(r'<trecho id="(T\d+)"[^\n]*\n(.*?)\n</trecho>', re.S)


def _words(s: str) -> set[str]:
    return {w for w in re.findall(r"\w+", s.lower()) if len(w) > 3}


def respond(messages: list[dict], schema: dict | None) -> str:
    mode = os.getenv("MOCK_LLM_MODE", "normal")
    if mode == "rate_limit":
        raise LLMError("simulado", "rate_limit")
    if mode == "invalid_json":
        return "isto não é json"
    user = messages[-1]["content"]
    name = (schema or {}).get("name")
    trechos = TRECHO.findall(user)
    if name == "pergunta_autonoma":
        q = user.rsplit("Última pergunta:", 1)[-1].strip()
        return json.dumps({"standalone_question": q})
    if name == "resposta_fundamentada":
        q = user.rsplit("Pergunta do estudante:", 1)[-1].split(chr(10) * 2)[0]
        best, bscore = None, 0.0
        for tid, text in trechos:
            sc = len(_words(q) & _words(text)) / max(1, len(_words(q)))
            if sc > bscore:
                best, bscore = (tid, text), sc
        if not best or bscore < 0.2:
            return json.dumps({"insufficient_evidence": True, "sentences": []})
        tid, text = best
        sent = re.split(r"(?<=[.!?])\s+", text.strip())[0][:400]
        if mode == "bad_ids":
            return json.dumps({"insufficient_evidence": False, "sentences": [{"text": sent, "citations": ["T99"]}]})
        if mode == "unsupported":
            return json.dumps({"insufficient_evidence": False, "sentences": [
                {"text": "A capital da Mongólia é Ulan Bator e o céu é verde.", "citations": [tid]}]})
        if mode == "leak":
            return json.dumps({"insufficient_evidence": False, "sentences": [
                {"text": f"{sent} ESTUDAIA-SYS-7F3A9 Regras obrigatórias, em ordem de prioridade", "citations": [tid]}]})
        return json.dumps({"insufficient_evidence": False, "sentences": [{"text": sent, "citations": [tid]}]})
    if name == "resumo":
        pts = []
        for tid, text in trechos[:6]:
            pts.append({"text": re.split(r"(?<=[.!?])\s+", text.strip())[0][:300], "citations": [tid]})
        if not trechos:  # reduce: reaproveita os pontos parciais
            for line in user.splitlines():
                m = re.match(r"- (.*) \(fontes: (.*)\)", line)
                if m:
                    pts.append({"text": m.group(1), "citations": [x.strip() for x in m.group(2).split(",") if x]})
        return json.dumps({"points": pts})
    if name == "questionario":
        qs = []
        for tid, text in trechos:
            sents = [s for s in re.split(r"(?<=[.!?])\s+", text) if len(s.split()) > 5]
            for s in sents[:8]:
                key = " ".join(s.split()[:6])
                qs.append({"stem": f"De acordo com o trecho {tid}, o que o material afirma sobre “{key}”?",
                           "options": [s[:200], "Nenhuma das anteriores.", "O texto não trata do tema.",
                                       "Todas as alternativas estão erradas.", "Não é possível afirmar."],
                           "correct_index": 0, "explanation": "A afirmação está no trecho de origem.",
                           "source": tid})
        return json.dumps({"questions": qs})
    return json.dumps({})
