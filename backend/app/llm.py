"""Adaptador de LLM: Groq (principal), Azure OpenAI (contingência, só se configurado) e simulado (CI).

Trocar de provedor não altera o restante do sistema (RNF11). Erros 429/5xx/timeout/JSON inválido
são tratados aqui com retry limitado e circuit breaker.
"""
from __future__ import annotations

import json
import logging
import re
import time

import httpx

from .config import rag, settings

log = logging.getLogger("estudaia.llm")


class LLMError(Exception):
    def __init__(self, msg: str, kind: str = "provider"):
        super().__init__(msg)
        self.kind = kind  # provider | rate_limit | timeout | invalid_json


class _Breaker:
    def __init__(self, threshold=3, cooldown=60):
        self.fail, self.until, self.threshold, self.cooldown = 0, 0.0, threshold, cooldown

    def open(self) -> bool:
        return time.time() < self.until

    def ok(self):
        self.fail = 0

    def ko(self):
        self.fail += 1
        if self.fail >= self.threshold:
            self.until = time.time() + self.cooldown
            self.fail = 0


_breakers = {"groq": _Breaker(), "azure": _Breaker()}


def _post_openai(url: str, headers: dict, payload: dict, timeout: float) -> dict:
    try:
        r = httpx.post(url, headers=headers, json=payload, timeout=timeout)
    except httpx.TimeoutException as exc:
        raise LLMError("tempo esgotado no provedor", "timeout") from exc
    except httpx.HTTPError as exc:
        raise LLMError(f"erro de rede: {type(exc).__name__}") from exc
    if r.status_code == 429:
        raise LLMError("limite de requisições do provedor", "rate_limit")
    if r.status_code >= 500:
        raise LLMError(f"provedor indisponível ({r.status_code})")
    if r.status_code >= 400:
        # Não registra o corpo (pode conter trechos); só o código.
        raise LLMError(f"requisição recusada pelo provedor ({r.status_code}): {r.text[:200]}")
    return r.json()


def _groq(messages, model, schema, max_tokens, temperature, timeout):
    payload = {"model": model, "messages": messages, "temperature": temperature,
               "max_completion_tokens": max_tokens}
    if model.startswith("openai/gpt-oss"):
        payload["reasoning_effort"] = rag()["generation"].get("reasoning_effort", "low")
        payload["include_reasoning"] = False
    if schema:
        payload["response_format"] = {"type": "json_schema",
                                      "json_schema": {"name": schema["name"], "strict": True,
                                                      "schema": schema["schema"]}}
    data = _post_openai(f"{settings.groq_base_url}/chat/completions",
                        {"Authorization": f"Bearer {settings.groq_api_key}"}, payload, timeout)
    return data["choices"][0]["message"].get("content") or "", data.get("usage", {})


def _azure(messages, model, schema, max_tokens, temperature, timeout):
    url = (f"{settings.azure_openai_endpoint.rstrip('/')}/openai/deployments/{settings.azure_openai_deployment}"
           "/chat/completions?api-version=2024-10-21")
    payload = {"messages": messages, "max_completion_tokens": max_tokens}
    if schema:
        payload["response_format"] = {"type": "json_schema",
                                      "json_schema": {"name": schema["name"], "strict": True,
                                                      "schema": schema["schema"]}}
    data = _post_openai(url, {"api-key": settings.azure_openai_key}, payload, timeout)
    return data["choices"][0]["message"].get("content") or "", data.get("usage", {})


def _mock(messages, model, schema, max_tokens, temperature, timeout):
    """LLM simulado e determinístico para CI: cita o primeiro trecho fornecido."""
    from . import mock_llm

    return mock_llm.respond(messages, schema), {"total_tokens": 0}


def chat(messages: list[dict], *, model: str | None = None, schema: dict | None = None,
         max_tokens: int | None = None, temperature: float | None = None, timeout: float = 25.0) -> tuple[str, dict]:
    gen = rag()["generation"]
    model = model or rag()["models"]["llm_answer"]
    max_tokens = max_tokens or gen["max_output_tokens"]
    temperature = gen["temperature"] if temperature is None else temperature

    if settings.llm_provider == "mock":
        return _mock(messages, model, schema, max_tokens, temperature, timeout)

    providers = []
    if settings.groq_api_key:
        providers.append(("groq", _groq, model))
    if settings.azure_openai_endpoint and settings.azure_openai_key and settings.azure_openai_deployment:
        providers.append(("azure", _azure, rag()["models"]["llm_fallback"]))
    if not providers:
        raise LLMError("nenhum provedor de LLM configurado")

    last: LLMError | None = None
    for name, fn, mdl in providers:
        if _breakers[name].open():
            continue
        for attempt in range(2):
            try:
                content, usage = fn(messages, mdl, schema, max_tokens, temperature, timeout)
                _breakers[name].ok()
                usage = dict(usage or {})
                usage["provider"] = name
                usage["model"] = mdl
                return content, usage
            except LLMError as exc:
                last = exc
                log.warning("llm falhou provider=%s tipo=%s tentativa=%s", name, exc.kind, attempt + 1)
                if exc.kind == "rate_limit" and attempt == 0:
                    time.sleep(2.0)
                    continue
                if exc.kind == "timeout" and attempt == 0:
                    continue
                break
        _breakers[name].ko()
    raise last or LLMError("provedores indisponíveis")


def parse_json(text: str) -> dict:
    text = (text or "").strip()
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        m = re.search(r"\{.*\}", text, re.S)
        if m:
            try:
                return json.loads(m.group(0))
            except json.JSONDecodeError:
                pass
    raise LLMError("resposta do modelo não é JSON válido", "invalid_json")
