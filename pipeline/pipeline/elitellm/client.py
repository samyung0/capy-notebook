"""Hand-rolled provider HTTP. Callers pass a resolved snapshot."""

from __future__ import annotations

import asyncio
import contextvars
import json
import os
import re
import secrets
from collections.abc import AsyncIterator, Mapping
from datetime import UTC, datetime
from email.utils import parsedate_to_datetime
from typing import Any, Self

import httpx

from .. import registry
from ..config import cfg
from ..registry import ModelConfig, RegistryError
from .providers import platform_api_key

ANTHROPIC_URL = "https://api.anthropic.com/v1/messages"
OPENAI_CHAT_URL = "https://api.openai.com/v1/chat/completions"
OPENAI_RESPONSES_URL = "https://api.openai.com/v1/responses"
DEEPSEEK_CHAT_URL = "https://api.deepseek.com/chat/completions"
DEEPINFRA_EMBED_URL = "https://api.deepinfra.com/v1/openai/embeddings"
# OpenRouter models, each held on vetted providers with fallbacks off
# (OpenRouter tries `order` in turn and nothing outside it). Default routing
# moves between providers that differ on image input, so a model with no entry
# is refused, never routed. DeepInfra is never on a chat or vision route (Epo
# 2026-11-04); only the Qwen embedding pin uses it, on DeepInfra's own API.
# 0731 is the ingest descriptor model (decision 2026-10-15), off Relace since
# its endpoint answered 429 for every summary (decision 2026-10-20); 1017
# reads pages, captions images and writes ghost text (decisions 2026-10-19,
# 2026-10-21, 2026-10-28) on Wafer's US endpoint, then InferenceNet, then
# Cloudflare (Epo 2026-11-04); Make a quiz's calls on it take the extraction
# slot's route below, InferenceNet first. The catalog prices 1017 at the
# highest of the three providers' list prices in each column (Epo
# 2026-11-04). `order` takes an endpoint tag: "wafer/us" ($0.038 /
# $0.50 per million input / output) is named so OpenRouter cannot pick
# Wafer's dearer "wafer/mxfp4" ($0.16 in); by name alone it took wafer/us in
# five calls of five (2026-11-04 probe).
# GLM-5.3-Flash and MiniMax 3.1 Flash keep their routes below though no
# catalog row uses them since migration 0222. OpenRouter bills each provider's
# listed price.
OPENROUTER_CHAT_URL = "https://openrouter.ai/api/v1/chat/completions"
OPENROUTER_ROUTING: dict[str, dict[str, Any]] = {
    "deepseek/deepseek-v4-flash-0731": {
        "order": ["Reka", "DigitalOcean", "StreamLake"],
        "allow_fallbacks": False,
    },
    "deepseek/deepseek-v4.1-flash-1017": {
        "order": ["wafer/us", "InferenceNet", "Cloudflare"],
        "allow_fallbacks": False,
    },
    # Make a quiz (the extraction slot's default from migration 0220, Epo
    # 2026-12-15). Wafer does not serve 1214. Inferact's "inferact-vllm" endpoint
    # is the second (2026-12-15 provider probe,
    # data/grading-benchmark/solve-probe-20261215/providers); Relace refuses a
    # request body over 8 MiB, about 30 page images, and Particle AI lists $0.90
    # output against InferenceNet's $0.698.
    "deepseek/deepseek-v4.1-flash-1214": {
        "order": ["InferenceNet", "inferact-vllm", "Cloudflare"],
        "allow_fallbacks": False,
    },
    "z-ai/glm-5.3-flash": {
        "order": ["DigitalOcean", "Z.AI"],
        "allow_fallbacks": False,
    },
    # A chat choice (decision 2026-10-24, Q224): Together, then DigitalOcean at
    # the same price and caching (Epo 2026-10-30; Wafer, the fallback since
    # 2026-10-25, stopped serving the model).
    "minimax/minimax-m3.1-flash": {
        "order": ["together", "digitalocean"],
        "allow_fallbacks": False,
    },
    # Chat's default (migration 0221, Epo 2026-12-15). Meta only: Google
    # Vertex's endpoint drops add_questions' options and answers (3 of 3
    # replays, Meta 4 of 4; 2026-12-15 playground). The paid slug since 0223:
    # OpenRouter withdrew the free one (Epo 2026-12-16).
    "meta/muse-ember-1.1": {
        "order": ["meta"],
        "allow_fallbacks": False,
    },
}
# A slot's own route on a model that also serves other slots, for the calls a
# caller binds to that slot (bind_route_slot); every other call on the model
# takes its route above. Make a quiz on 1017 goes InferenceNet first (Epo
# 2026-11-04): on Wafer two runs lost every open part's model answer and one
# ran away (bench/extraction/reports/2026-11-03-keys-in-one-prompt.md).
OPENROUTER_SLOT_ROUTING: dict[tuple[str, str], dict[str, Any]] = {
    ("deepseek/deepseek-v4.1-flash-1017", "extraction"): {
        "order": ["InferenceNet", "Cloudflare", "wafer/us"],
        "allow_fallbacks": False,
    },
}
_route_slot: contextvars.ContextVar[str] = contextvars.ContextVar(
    "openrouter_route_slot", default=""
)


def bind_route_slot(slot: str) -> contextvars.Token[str]:
    """Route this context's OpenRouter calls by the slot's own route, where
    OPENROUTER_SLOT_ROUTING has one."""
    return _route_slot.set(slot)


def reset_route_slot(token: contextvars.Token[str]) -> None:
    _route_slot.reset(token)


# The zai pin keeps its catalog identity; OpenRouter names the model with an
# org prefix.
ZAI_OPENROUTER_MODELS = {"glm-5.3-flash": "z-ai/glm-5.3-flash"}

DEEPINFRA_QWEN_EMBED_MODEL = "Qwen/Qwen3-Embedding-4B"
# Alibaba Model Studio serves the rerank slot from the Singapore workspace
# whose OpenAI-compatible base is ALIBABA_MODELSTUDIO_URL; rerank lives beside it.
ALIBABA_RERANK_MODEL = "qwen3-rerank"
ALIBABA_COMPAT_SUFFIX = "/compatible-mode/v1"
ALIBABA_RERANK_PATH = "/compatible-api/v1/reranks"

CONTINUITY_KEYS = (
    "thinking_blocks",
    "reasoning_content",
    "encrypted_content",
    "reasoning",
    "reasoning_details",
    "provider_specific_fields",
)

_THINKING_TO_OPENAI = {
    "instant": "none",
    "low": "low",
    "mid": "medium",
    "high": "high",
    "max": "xhigh",
}

_ANTHROPIC_BUDGET = {
    "low": 4096,
    "mid": 8192,
    "high": 16384,
    "max": 32000,
}


BUSY_STATUSES = frozenset({429, 503, 529})


class ProviderError(RuntimeError):
    def __init__(
        self,
        message: str,
        *,
        status_code: int | None = None,
        retry_after: float | None = None,
    ) -> None:
        super().__init__(message)
        self.status_code = status_code
        # Seconds the provider asked us to wait (``Retry-After``), when it did.
        self.retry_after = retry_after

    @property
    def busy(self) -> bool:
        """A capacity answer: rate limited or overloaded, never a bad request."""
        return self.status_code in BUSY_STATUSES


class ProviderBusy(ProviderError):
    """The call's busy budget is spent, or the model's own gate never opened.

    ``retry_after`` is the hint handed to clients and is always set;
    ``provider_retry_after`` is the provider's own Retry-After, None when it
    sent none or when the gate refused, and is what ingest backs off on.
    """

    def __init__(
        self,
        message: str,
        *,
        status_code: int | None = None,
        retry_after: float | None = None,
        provider_retry_after: float | None = None,
    ) -> None:
        super().__init__(message, status_code=status_code, retry_after=retry_after)
        self.provider_retry_after = provider_retry_after

    @property
    def busy(self) -> bool:
        return True


def _retry_after(headers: Mapping[str, str]) -> float | None:
    raw = (headers.get("retry-after") or "").strip()
    if not raw:
        return None
    if raw.isdigit():
        return float(raw)
    try:
        when = parsedate_to_datetime(raw)
    except (TypeError, ValueError, IndexError):
        return None
    if when.tzinfo is None:
        when = when.replace(tzinfo=UTC)
    return max(0.0, (when - datetime.now(UTC)).total_seconds())


def _error_from_response(
    status_code: int, text: str, headers: Mapping[str, str]
) -> ProviderError:
    return ProviderError(
        text or f"provider HTTP {status_code}",
        status_code=status_code,
        retry_after=_retry_after(headers),
    )


def _has_payload(value: Any) -> bool:
    return value not in (None, "", [], {})


def observed_continuity(obj: Any) -> list[str]:
    present: set[str] = set()

    def walk(node: Any) -> None:
        if isinstance(node, dict):
            for key, value in node.items():
                if key in CONTINUITY_KEYS and _has_payload(value):
                    present.add(key)
                walk(value)
            return
        if isinstance(node, list):
            for item in node:
                walk(item)

    walk(obj)
    return [key for key in CONTINUITY_KEYS if key in present]


def _request_thinking() -> str:
    return registry.current_request_llm().thinking


def resolve_api_key(spec: ModelConfig) -> str:
    return registry.provider_api_key_for(spec)


def _uses_responses(spec: ModelConfig, thinking: str, tools: bool) -> bool:
    return spec.provider_slug == "openai" and tools and thinking not in ("", "instant")


def uses_responses(
    spec: ModelConfig, *, tools: bool = False, reasoning: bool | None = None
) -> bool:
    return _uses_responses(spec, _thinking_for_call(spec, reasoning), tools)


def resolve_thinking(spec: ModelConfig, reasoning: bool | None = None) -> str:
    return _thinking_for_call(spec, reasoning)


def openai_reasoning_effort(thinking: str) -> str:
    return _THINKING_TO_OPENAI.get(thinking, "none")


def anthropic_thinking_body(thinking: str) -> dict[str, Any]:
    if thinking in ("", "instant"):
        return {"type": "disabled"}
    if thinking == "max":
        return {"type": "adaptive"}
    return {"type": "enabled", "budget_tokens": _ANTHROPIC_BUDGET.get(thinking, 8192)}


def _anthropic_max_tokens(max_tokens: int | None, thinking: str) -> int:
    tokens = max_tokens or 8192
    budget = anthropic_thinking_body(thinking).get("budget_tokens")
    return budget + 4096 if isinstance(budget, int) and tokens <= budget else tokens


def output_budget(
    spec: ModelConfig,
    *,
    max_tokens: int | None = None,
    reasoning: bool | None = None,
) -> int:
    """Reserve the outbound cap, retaining 8192 for unspecified provider caps."""
    if spec.provider_slug == "anthropic":
        return _anthropic_max_tokens(max_tokens, _thinking_for_call(spec, reasoning))
    return max_tokens if max_tokens is not None else 8192


def deepseek_thinking_body(thinking: str) -> dict[str, Any]:
    if thinking in ("", "instant"):
        return {"thinking": {"type": "disabled"}}
    effort = "medium" if thinking == "mid" else thinking
    return {"thinking": {"type": "enabled"}, "reasoning_effort": effort}


# OpenRouter's effort for each thinking level of the pins that always reason:
# their thinking cannot be turned off (Muse Ember answers 400 "Reasoning is
# mandatory"), so a request names one of these levels.
EFFORT_ONLY = {
    "minimax/minimax-m3.1-flash": {"low": "low", "mid": "medium", "high": "high"},
    "meta/muse-ember-1.1": {"low": "low", "mid": "medium", "high": "high"},
}


def openrouter_reasoning(spec: ModelConfig, thinking: str) -> dict[str, Any]:
    """GLM cannot turn reasoning off, and a request without an effort reasons
    as at max, so every GLM request names its effort (decision 2026-10-21).
    MiniMax and Muse Ember reason at the chat pin's effort too. The DeepSeek pins run with
    reasoning off at instant, as captions, page reads, summaries and ghost text
    ask, and otherwise at the call's effort: Make a quiz's page windows reason
    at mid on 1017 (Epo 2026-11-03)."""
    if spec.model_slug in EFFORT_ONLY:
        if thinking not in EFFORT_ONLY[spec.model_slug]:
            raise RegistryError(
                f"{spec.model_slug} supports only low, mid, or high reasoning"
            )
        return {"effort": EFFORT_ONLY[spec.model_slug][thinking]}
    if spec.provider_slug != "zai":
        if thinking == "instant":
            return {"enabled": False}
        return {"effort": _THINKING_TO_OPENAI[thinking]}
    if thinking not in ("low", "high", "max"):
        raise RegistryError("GLM-5.3-Flash supports only low, high, or max reasoning")
    return {"effort": thinking}


def anthropic_endpoint(spec: ModelConfig) -> tuple[str, dict[str, str]]:
    return (
        ANTHROPIC_URL,
        {
            "x-api-key": resolve_api_key(spec),
            "anthropic-version": "2023-06-01",
            "content-type": "application/json",
        },
    )


def _split_system(messages: list[dict[str, Any]]) -> tuple[str, list[dict[str, Any]]]:
    system_parts: list[str] = []
    out: list[dict[str, Any]] = []
    for message in messages:
        role = message.get("role")
        if role == "system":
            system_parts.append(str(message.get("content") or ""))
            continue
        out.append(message)
    return "\n\n".join(part for part in system_parts if part), out


def anthropic_request(
    spec: ModelConfig,
    messages: list[dict[str, Any]],
    *,
    temperature: float | None,
    tools: list[dict[str, Any]] | None,
    max_tokens: int | None,
    thinking: str,
    tool_choice: Any | None = None,
) -> dict[str, Any]:
    system, rest = _split_system(messages)
    thinking_body = anthropic_thinking_body(thinking)
    body: dict[str, Any] = {
        "model": spec.model_slug,
        "messages": _anthropic_messages(rest),
        "max_tokens": _anthropic_max_tokens(max_tokens, thinking),
        "thinking": thinking_body,
    }
    if system:
        body["system"] = system
    if temperature is not None and thinking_body.get("type") == "disabled":
        body["temperature"] = temperature
    if tools:
        body["tools"] = [
            {
                "name": (schema.get("function") or schema).get("name"),
                "description": (schema.get("function") or schema).get("description")
                or "",
                "input_schema": (schema.get("function") or schema).get("parameters")
                or {"type": "object", "properties": {}},
            }
            for schema in tools
        ]
        if tool_choice == "none":
            body["tool_choice"] = {"type": "none"}
    return body


def _anthropic_messages(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for message in messages:
        role = message.get("role")
        if role == "tool":
            out.append(
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "tool_result",
                            "tool_use_id": message.get("tool_call_id"),
                            "content": message.get("content") or "",
                        }
                    ],
                }
            )
            continue
        if role == "assistant" and message.get("tool_calls"):
            content: list[dict[str, Any]] = []
            if message.get("content"):
                content.append({"type": "text", "text": message["content"]})
            content.extend(message.get("thinking_blocks") or [])
            for call in message["tool_calls"]:
                fn = call.get("function") or {}
                content.append(
                    {
                        "type": "tool_use",
                        "id": call.get("id"),
                        "name": fn.get("name"),
                        "input": _json_or_raw(fn.get("arguments")),
                    }
                )
            out.append({"role": "assistant", "content": content})
            continue
        out.append({"role": role, "content": message.get("content") or ""})
    return out


def _json_or_raw(value: Any) -> Any:
    if isinstance(value, (dict, list)):
        return value
    if isinstance(value, str) and value:
        try:
            return json.loads(value)
        except ValueError:
            return {}
    return {}


def openai_chat_request(
    spec: ModelConfig,
    messages: list[dict[str, Any]],
    *,
    temperature: float | None,
    tools: list[dict[str, Any]] | None,
    response_format: dict[str, Any] | None,
    max_tokens: int | None,
    thinking: str,
    stream: bool,
    tool_choice: Any | None,
) -> dict[str, Any]:
    body: dict[str, Any] = {
        "model": spec.model_slug,
        "messages": messages,
        "reasoning_effort": openai_reasoning_effort(thinking),
    }
    if temperature is not None:
        body["temperature"] = temperature
    if tools:
        body["tools"] = tools
        body["tool_choice"] = tool_choice if tool_choice is not None else "auto"
    if response_format:
        body["response_format"] = response_format
    if max_tokens is not None:
        body["max_tokens"] = max_tokens
    if stream:
        body["stream"] = True
        body["stream_options"] = {"include_usage": True}
    return body


def openai_responses_request(
    spec: ModelConfig,
    input_items: list[dict[str, Any]],
    *,
    tools: list[dict[str, Any]] | None,
    max_tokens: int | None,
    thinking: str,
    stream: bool,
    response_format: dict[str, Any] | None,
    tool_choice: Any | None,
) -> dict[str, Any]:
    body: dict[str, Any] = {
        "model": spec.model_slug,
        "input": input_items,
        "store": False,
        "include": ["reasoning.encrypted_content"],
        "reasoning": {"effort": openai_reasoning_effort(thinking)},
    }
    if tools:
        body["tools"] = _flat_tools(tools)
        body["tool_choice"] = tool_choice if tool_choice is not None else "auto"
    if max_tokens is not None:
        body["max_output_tokens"] = max_tokens
    if response_format:
        body["text"] = {"format": response_format}
    if stream:
        body["stream"] = True
    return body


def deepseek_request(
    spec: ModelConfig,
    messages: list[dict[str, Any]],
    *,
    temperature: float | None,
    tools: list[dict[str, Any]] | None,
    response_format: dict[str, Any] | None,
    max_tokens: int | None,
    thinking: str,
    stream: bool,
    tool_choice: Any | None,
) -> dict[str, Any]:
    body: dict[str, Any] = {
        "model": spec.model_slug,
        "messages": messages,
    }
    body.update(deepseek_thinking_body(thinking))
    if temperature is not None:
        body["temperature"] = temperature
    if tools:
        body["tools"] = tools
        body["tool_choice"] = tool_choice if tool_choice is not None else "auto"
    if response_format:
        body["response_format"] = response_format
    if max_tokens is not None:
        body["max_tokens"] = max_tokens
    if stream:
        body["stream"] = True
        body["stream_options"] = {"include_usage": True}
    return body


def openrouter_request(
    spec: ModelConfig,
    messages: list[dict[str, Any]],
    *,
    temperature: float | None,
    tools: list[dict[str, Any]] | None,
    response_format: dict[str, Any] | None,
    max_tokens: int | None,
    thinking: str,
    stream: bool,
    tool_choice: Any | None,
) -> dict[str, Any]:
    model = (
        ZAI_OPENROUTER_MODELS.get(spec.model_slug)
        if spec.provider_slug == "zai"
        else spec.model_slug
    )
    routing = OPENROUTER_SLOT_ROUTING.get(
        (model or "", _route_slot.get())
    ) or OPENROUTER_ROUTING.get(model or "")
    if routing is None:
        raise RegistryError(
            f"elitellm has no OpenRouter provider pin for {spec.model_slug!r}"
        )
    body: dict[str, Any] = {
        "model": model,
        "messages": messages,
        "provider": routing,
        "reasoning": openrouter_reasoning(spec, thinking),
    }
    if temperature is not None:
        body["temperature"] = temperature
    if tools:
        body["tools"] = tools
        body["tool_choice"] = tool_choice if tool_choice is not None else "auto"
    if response_format:
        body["response_format"] = response_format
    if max_tokens is not None:
        body["max_tokens"] = max_tokens
    if stream:
        body["stream"] = True
        body["stream_options"] = {"include_usage": True}
    return body


def _flat_tools(schemas: list[dict[str, Any]] | None) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for schema in schemas or []:
        fn = schema.get("function") or schema
        if schema.get("type") == "function" and "name" in schema:
            out.append(schema)
            continue
        out.append(
            {
                "type": "function",
                "name": fn.get("name"),
                "description": fn.get("description") or "",
                "parameters": fn.get("parameters")
                or {"type": "object", "properties": {}},
            }
        )
    return out


def _interactive() -> bool:
    from ..retrieval import accounting

    state = accounting.current()
    return state is None or state.settlement_mode != "ingest"


def _call_timeout() -> float:
    """Whole-call bound for a non-streaming request; idle bound for a stream."""
    if _interactive():
        return cfg.interactive_provider_timeout_s
    return cfg.ingest_provider_timeout_s


# The first event can't come before the request has gone: a Make a quiz call with 28 page
# images is 8.6 MB and took 20 to 58 s to start from a home connection, where a flat
# 15 s failed every run.
FIRST_EVENT_S_PER_MB = 8.0


def _first_event_bound(body: dict[str, Any]) -> float:
    """The wait for a stream's first event, with time to upload a large request. A
    request of a megabyte or less keeps the flat bound."""
    megabytes = len(json.dumps(body)) / 1_000_000
    extra = FIRST_EVENT_S_PER_MB * megabytes if megabytes > 1 else 0.0
    return _call_timeout() + extra


def _stream_idle() -> float:
    """Silence allowed once a stream has sent its first event."""
    if _interactive():
        return cfg.interactive_stream_idle_s
    return cfg.ingest_provider_timeout_s


def _stream_backstop() -> float:
    if _interactive():
        return cfg.interactive_stream_max_s
    return cfg.ingest_provider_timeout_s


# One client per event loop: keep-alive connections are reused across calls
# instead of paying a TLS handshake per request. The per-model gate bounds
# concurrency, so the pool itself is unbounded.
_clients: dict[int, tuple[asyncio.AbstractEventLoop, httpx.AsyncClient]] = {}


def _client() -> httpx.AsyncClient:
    loop = asyncio.get_running_loop()
    entry = _clients.get(id(loop))
    if entry is not None and entry[0] is loop and not loop.is_closed():
        return entry[1]
    for key, (old, _client_for_old) in list(_clients.items()):
        if old.is_closed():
            _clients.pop(key, None)
    client = httpx.AsyncClient(
        limits=httpx.Limits(max_connections=None, max_keepalive_connections=32)
    )
    _clients[id(loop)] = (loop, client)
    return client


_JSON_AS_IS = re.compile(r"[A-Za-z0-9+/=:;,._-]*")


class RawJson(str):
    """A string JSON leaves as it is (a base64 data URL), checked once when it
    is made: request bodies copy it between quotes instead of encoding it
    again, so a capture's image is encoded when it is taken, not on every model
    call of its turn (Epo 2026-10-24, Q299)."""

    def __new__(cls, value: str) -> Self:
        if not _JSON_AS_IS.fullmatch(value):
            raise ValueError("RawJson holds only characters JSON leaves as they are")
        return super().__new__(cls, value)


def jsonable(value: Any, raw: list[str] | None = None, mark: str = "") -> Any:
    """``value`` as plain JSON types; with ``raw``, each RawJson becomes
    ``mark`` and is appended to ``raw`` in the order the encoder writes it."""
    if isinstance(value, str):
        if raw is not None and isinstance(value, RawJson):
            raw.append(value)
            return mark
        return value
    if value is None or isinstance(value, (int, float, bool)):
        return value
    if isinstance(value, dict):
        return {str(key): jsonable(child, raw, mark) for key, child in value.items()}
    if isinstance(value, list):
        return [jsonable(item, raw, mark) for item in value]
    dump = getattr(value, "model_dump", None)
    if callable(dump):
        return jsonable(dump(), raw, mark)
    if hasattr(value, "__dict__"):
        return jsonable(vars(value), raw, mark)
    return value


def encode_json(body: Any) -> bytes:
    """``body`` as httpx's ``json=`` sends it, each RawJson copied in."""
    raw: list[str] = []
    mark = f"\x00raw-{secrets.token_hex(8)}\x00"
    text = json.dumps(
        jsonable(body, raw, mark),
        ensure_ascii=False,
        separators=(",", ":"),
        allow_nan=False,
    )
    if raw:
        # Each copy is dropped as soon as the next one is made, so a request
        # peaks at its text and its bytes, as with httpx.
        pieces = text.split(json.dumps(mark))
        joined = [pieces[0]]
        for value, piece in zip(raw, pieces[1:], strict=True):
            joined += ['"', value, '"', piece]
        del text, pieces
        text = "".join(joined)
        del joined
    return text.encode()


async def _post_json(
    url: str,
    headers: dict[str, str],
    body: dict[str, Any],
    *,
    timeout: float | None = None,
) -> dict[str, Any]:
    if timeout is None:
        timeout = _call_timeout()
    async with asyncio.timeout(timeout):
        response = await _client().post(
            url,
            headers=headers,
            content=encode_json(body),
            timeout=httpx.Timeout(timeout),
        )
    if response.status_code >= 400:
        raise _error_from_response(
            response.status_code, response.text, response.headers
        )
    return response.json()


async def _stream_sse(
    url: str,
    headers: dict[str, str],
    body: dict[str, Any],
) -> AsyncIterator[dict[str, Any]]:
    """Yield ``data:`` payloads. Each provider read gets the idle bound.

    The wait for the first data payload is short: a provider that queues the
    request or never starts is a real stall. Once data has arrived, silence
    is allowed longer, since a model may be writing a tool call the provider
    sends only when complete. Only the awaits on the provider are timed, so a
    consumer may take as long as it likes between chunks without that counting
    as provider silence. Comment-only keep-alives (``: keep-alive``) do not
    count as activity, so a provider that parks the request in a queue times
    out like a silent one. The backstop bounds the whole stream and is what
    the receipt window is derived from. httpx's own read timeout is off so
    this timer decides.
    """
    first_idle, later_idle = _first_event_bound(body), _stream_idle()
    loop = asyncio.get_running_loop()
    backstop = _stream_backstop()
    backstop_at = loop.time() + backstop
    # Provider-wait time since the last data payload. Keep-alive comments and
    # blank lines add to it like no bytes at all; time the consumer spends
    # between chunks does not, because only the reads below are measured.
    silence = 0.0
    started = False

    def why(idle: float) -> str:
        """Which bound ended the stream, so logs tell a stall from a long write."""
        if loop.time() >= backstop_at:
            return f"provider stream exceeded its {backstop:g} s backstop"
        if started:
            return f"provider stream went silent for {idle:g} s after it started"
        return f"provider sent no first event within {idle:g} s"

    async def bounded(awaitable: Any) -> Any:
        nonlocal silence
        idle = later_idle if started else first_idle
        remaining = min(idle - silence, backstop_at - loop.time())
        if remaining <= 0:
            raise TimeoutError(why(idle))
        begun = loop.time()
        try:
            async with asyncio.timeout(remaining):
                return await awaitable
        except TimeoutError as exc:
            raise TimeoutError(why(idle)) from exc
        finally:
            silence += loop.time() - begun

    stream = _client().stream(
        "POST",
        url,
        headers=headers,
        content=encode_json(body),
        timeout=httpx.Timeout(first_idle, read=None),
    )
    response = await bounded(stream.__aenter__())
    try:
        if response.status_code >= 400:
            text = await bounded(response.aread())
            raise _error_from_response(
                response.status_code, text.decode(), response.headers
            )
        lines = response.aiter_lines()
        while True:
            try:
                line = await bounded(anext(lines))
            except StopAsyncIteration:
                return
            if not line.startswith("data:"):
                continue
            payload = line[5:].strip()
            if payload == "[DONE]":
                return
            if not payload:
                continue
            silence = 0.0
            started = True
            yield json.loads(payload)
    finally:
        await stream.__aexit__(None, None, None)


def _bearer(key: str) -> dict[str, str]:
    return {
        "authorization": f"Bearer {key}",
        "content-type": "application/json",
    }


async def complete(
    spec: ModelConfig,
    messages: list[dict[str, Any]],
    *,
    temperature: float | None = None,
    tools: list[dict[str, Any]] | None = None,
    response_format: dict[str, Any] | None = None,
    max_tokens: int | None = None,
    reasoning: bool | None = None,
    input_items: list[dict[str, Any]] | None = None,
    tool_choice: Any | None = None,
) -> Any:
    thinking = _thinking_for_call(spec, reasoning)
    if temperature is None:
        temperature = spec.temperature()
    if spec.provider_slug == "anthropic":
        url, headers = anthropic_endpoint(spec)
        body = anthropic_request(
            spec,
            messages,
            temperature=temperature,
            tools=tools,
            max_tokens=max_tokens,
            thinking=thinking,
        )
        raw = await _post_json(url, headers, body)
        return _anthropic_as_chat(raw)
    key = resolve_api_key(spec)
    if _uses_responses(spec, thinking, bool(tools)):
        body = openai_responses_request(
            spec,
            input_items or messages,
            tools=tools,
            max_tokens=max_tokens,
            thinking=thinking,
            stream=False,
            response_format=response_format,
            tool_choice=tool_choice,
        )
        raw = await _post_json(OPENAI_RESPONSES_URL, _bearer(key), body)
        return _as_obj(raw)
    if spec.provider_slug == "openai":
        body = openai_chat_request(
            spec,
            messages,
            temperature=temperature,
            tools=tools,
            response_format=response_format,
            max_tokens=max_tokens,
            thinking=thinking,
            stream=False,
            tool_choice=tool_choice,
        )
        return _as_obj(await _post_json(OPENAI_CHAT_URL, _bearer(key), body))
    if spec.provider_slug == "deepseek":
        body = deepseek_request(
            spec,
            messages,
            temperature=temperature,
            tools=tools,
            response_format=response_format,
            max_tokens=max_tokens,
            thinking=thinking,
            stream=False,
            tool_choice=tool_choice,
        )
        return _as_obj(await _post_json(DEEPSEEK_CHAT_URL, _bearer(key), body))
    if spec.provider_slug in ("zai", "openrouter"):
        body = openrouter_request(
            spec,
            messages,
            temperature=temperature,
            tools=tools,
            response_format=response_format,
            max_tokens=max_tokens,
            thinking=thinking,
            stream=False,
            tool_choice=tool_choice,
        )
        return _as_obj(await _post_json(OPENROUTER_CHAT_URL, _bearer(key), body))
    raise RegistryError(f"elitellm has no chat route for {spec.provider_slug}")


async def stream(
    spec: ModelConfig,
    messages: list[dict[str, Any]],
    *,
    temperature: float | None = None,
    tools: list[dict[str, Any]] | None = None,
    max_tokens: int | None = None,
    reasoning: bool | None = None,
    input_items: list[dict[str, Any]] | None = None,
    tool_choice: Any | None = None,
    response_format: dict[str, Any] | None = None,
) -> AsyncIterator[Any]:
    thinking = _thinking_for_call(spec, reasoning)
    if temperature is None:
        temperature = spec.temperature()
    if spec.provider_slug == "anthropic":
        url, headers = anthropic_endpoint(spec)
        body = anthropic_request(
            spec,
            messages,
            temperature=temperature,
            tools=tools,
            max_tokens=max_tokens,
            thinking=thinking,
            tool_choice=tool_choice,
        )
        body["stream"] = True
        converter = _AnthropicStreamConverter()
        async for event in _stream_sse(url, headers, body):
            chunk = converter.push(event)
            if chunk is not None:
                yield chunk
        return
    key = resolve_api_key(spec)
    if _uses_responses(spec, thinking, bool(tools)):
        body = openai_responses_request(
            spec,
            input_items or messages,
            tools=tools,
            max_tokens=max_tokens,
            thinking=thinking,
            stream=True,
            tool_choice=tool_choice,
            response_format=response_format,
        )
        async for event in _stream_sse(OPENAI_RESPONSES_URL, _bearer(key), body):
            yield _as_obj(event)
        return
    if spec.provider_slug == "openai":
        body = openai_chat_request(
            spec,
            messages,
            temperature=temperature,
            tools=tools,
            response_format=response_format,
            max_tokens=max_tokens,
            thinking=thinking,
            stream=True,
            tool_choice=tool_choice,
        )
        async for event in _stream_sse(OPENAI_CHAT_URL, _bearer(key), body):
            yield _as_obj(event)
        return
    if spec.provider_slug == "deepseek":
        body = deepseek_request(
            spec,
            messages,
            temperature=temperature,
            tools=tools,
            response_format=response_format,
            max_tokens=max_tokens,
            thinking=thinking,
            stream=True,
            tool_choice=tool_choice,
        )
        async for event in _stream_sse(DEEPSEEK_CHAT_URL, _bearer(key), body):
            yield _as_obj(event)
        return
    if spec.provider_slug in ("zai", "openrouter"):
        body = openrouter_request(
            spec,
            messages,
            temperature=temperature,
            tools=tools,
            response_format=response_format,
            max_tokens=max_tokens,
            thinking=thinking,
            stream=True,
            tool_choice=tool_choice,
        )
        empty = True
        async for event in _stream_sse(OPENROUTER_CHAT_URL, _bearer(key), body):
            failure = _openrouter_stream_error(event)
            if failure is not None:
                raise failure
            empty = False
            yield _as_obj(event)
        if empty:
            # A 200 that sent no data at all (DigitalOcean once, 2026-10-21).
            raise ProviderError("OpenRouter's stream ended without any data")
        return
    raise RegistryError(f"elitellm has no stream route for {spec.provider_slug}")


def _openrouter_stream_error(event: dict[str, Any]) -> ProviderError | None:
    """OpenRouter reports a provider failure inside a started stream as an
    `error` object on a chunk whose choice finishes with "error". It is a
    provider error, not the end of a complete (or empty) answer."""
    error = event.get("error")
    failed = any(
        isinstance(choice, dict) and choice.get("finish_reason") == "error"
        for choice in event.get("choices") or []
    )
    if not error and not failed:
        return None
    detail = error if isinstance(error, dict) else {}
    code = detail.get("code")
    return ProviderError(
        str(detail.get("message") or "OpenRouter's stream ended with an error"),
        status_code=code if isinstance(code, int) else None,
    )


async def embed_batch(
    spec: ModelConfig,
    texts: list[str],
    *,
    dimensions: int,
) -> Any:
    if (
        spec.provider_slug != "deepinfra"
        or spec.model_slug != DEEPINFRA_QWEN_EMBED_MODEL
    ):
        raise RegistryError(f"elitellm has no embedding route for {spec.provider_slug}")
    key = platform_api_key("deepinfra")
    if not key:
        raise RegistryError("missing DEEPINFRA_API_KEY")
    raw = await _post_json(
        DEEPINFRA_EMBED_URL,
        _bearer(key),
        {
            "model": spec.model_slug,
            "input": texts,
            "dimensions": dimensions,
            "encoding_format": "float",
        },
        # An interactive embedding has its own bound (Epo 2026-10-30).
        timeout=cfg.interactive_embedding_timeout_s if _interactive() else None,
    )
    return _as_obj(raw)


async def rerank(
    spec: ModelConfig,
    query: str,
    documents: list[str],
) -> dict[str, Any]:
    """Score documents against one query with Alibaba's qwen3-rerank.

    Its scores move slightly with the other documents in a request
    (bench/rag/providers), so callers send the candidates in fused order, as
    search always has. The answer lists ``results`` as index and
    ``relevance_score`` plus ``usage.total_tokens``; it comes back as
    ``scores`` in document order and ``input_tokens``. The request has the
    whole-call bound of any non-streaming call.
    """
    if spec.provider_slug != "alibaba" or spec.model_slug != ALIBABA_RERANK_MODEL:
        raise RegistryError(
            f"elitellm has no rerank route for {spec.provider_slug}/{spec.model_slug}"
        )
    key = platform_api_key("alibaba")
    if not key:
        raise RegistryError("missing ALIBABA_MODELSTUDIO_KEY")
    base = os.environ.get("ALIBABA_MODELSTUDIO_URL", "").strip().rstrip("/")
    if not base.endswith(ALIBABA_COMPAT_SUFFIX):
        raise RegistryError(
            f"ALIBABA_MODELSTUDIO_URL must be the workspace's ...{ALIBABA_COMPAT_SUFFIX} base"
        )
    raw = await _post_json(
        base.removesuffix(ALIBABA_COMPAT_SUFFIX) + ALIBABA_RERANK_PATH,
        _bearer(key),
        {
            "model": spec.model_slug,
            "query": query,
            "documents": documents,
            "top_n": len(documents),
        },
    )
    scores: list[float | None] = [None] * len(documents)
    for row in raw.get("results") or []:
        index = row.get("index") if isinstance(row, dict) else None
        if isinstance(index, int) and 0 <= index < len(scores):
            scores[index] = row.get("relevance_score")
    if any(score is None for score in scores):
        raise ProviderError("qwen3-rerank answered without one score per document")
    usage = raw.get("usage") or {}
    return {"scores": scores, "input_tokens": usage.get("total_tokens")}


def _thinking_for_call(spec: ModelConfig, reasoning: bool | None) -> str:
    # Reasoning off is "instant", the level the receipt records; GLM-5.3-Flash
    # cannot turn thinking off, so it runs at its low floor.
    if reasoning is False:
        if spec.provider_slug == "zai":
            return "low"
        return "instant"
    return spec.resolve_thinking(_request_thinking())


def _anthropic_as_chat(raw: dict[str, Any]) -> Any:
    text_parts: list[str] = []
    tool_calls: list[dict[str, Any]] = []
    thinking_blocks: list[Any] = []
    for block in raw.get("content") or []:
        kind = block.get("type")
        if kind == "text":
            text_parts.append(str(block.get("text") or ""))
        elif kind == "tool_use":
            tool_calls.append(
                {
                    "id": block.get("id"),
                    "type": "function",
                    "function": {
                        "name": block.get("name"),
                        "arguments": json.dumps(block.get("input") or {}),
                    },
                }
            )
        elif kind in ("thinking", "redacted_thinking"):
            thinking_blocks.append(block)
    usage = raw.get("usage") or {}
    message = {
        "role": "assistant",
        "content": "".join(text_parts),
        "tool_calls": tool_calls or None,
    }
    if thinking_blocks:
        message["thinking_blocks"] = thinking_blocks
    return _as_obj(
        {
            "choices": [{"message": message}],
            "usage": {
                "prompt_tokens": usage.get("input_tokens") or 0,
                "completion_tokens": usage.get("output_tokens") or 0,
                "cache_read_input_tokens": usage.get("cache_read_input_tokens") or 0,
                "cache_creation_input_tokens": usage.get("cache_creation_input_tokens")
                or 0,
            },
        }
    )


class _AnthropicStreamConverter:
    """Convert one Anthropic Messages stream into chat-completion deltas."""

    def __init__(self) -> None:
        self._blocks: dict[int, dict[str, Any]] = {}
        self._usage: dict[str, int] = {
            "prompt_tokens": 0,
            "completion_tokens": 0,
            "cache_read_input_tokens": 0,
            "cache_creation_input_tokens": 0,
        }

    def push(self, event: dict[str, Any]) -> Any | None:
        kind = str(event.get("type") or "")
        if kind == "error":
            error = event.get("error") or {}
            message = str(
                error.get("message") or error.get("type") or "Anthropic stream error"
            )
            raise ProviderError(message)
        if kind == "message_start":
            self._update_usage((event.get("message") or {}).get("usage") or {})
            return self._chunk(usage=True)
        if kind == "content_block_start":
            return self._start_block(event)
        if kind == "content_block_delta":
            return self._block_delta(event)
        if kind == "content_block_stop":
            return self._stop_block(event)
        if kind == "message_delta":
            self._update_usage(event.get("usage") or {})
            stop_reason = str((event.get("delta") or {}).get("stop_reason") or "")
            finish_reason = {
                "end_turn": "stop",
                "stop_sequence": "stop",
                "tool_use": "tool_calls",
                "max_tokens": "length",
            }.get(stop_reason, stop_reason or None)
            return self._chunk(finish_reason=finish_reason, usage=True)
        return None

    def _start_block(self, event: dict[str, Any]) -> Any | None:
        index = int(event.get("index") or 0)
        block = dict(event.get("content_block") or {})
        kind = str(block.get("type") or "")
        self._blocks[index] = block
        if kind == "tool_use":
            raw_input = block.get("input")
            arguments = ""
            if raw_input not in (None, {}):
                arguments = json.dumps(raw_input, separators=(",", ":"))
            return self._chunk(
                delta={
                    "tool_calls": [
                        {
                            "index": index,
                            "id": block.get("id"),
                            "type": "function",
                            "function": {
                                "name": block.get("name"),
                                "arguments": arguments,
                            },
                        }
                    ]
                }
            )
        if kind == "text" and block.get("text"):
            return self._chunk(delta={"content": str(block["text"])})
        return None

    def _block_delta(self, event: dict[str, Any]) -> Any | None:
        index = int(event.get("index") or 0)
        delta = event.get("delta") or {}
        kind = str(delta.get("type") or "")
        if kind == "text_delta":
            return self._chunk(delta={"content": str(delta.get("text") or "")})
        if kind == "input_json_delta":
            return self._chunk(
                delta={
                    "tool_calls": [
                        {
                            "index": index,
                            "function": {
                                "arguments": str(delta.get("partial_json") or "")
                            },
                        }
                    ]
                }
            )
        block = self._blocks.get(index)
        if block is None:
            return None
        if kind == "thinking_delta":
            block["thinking"] = str(block.get("thinking") or "") + str(
                delta.get("thinking") or ""
            )
        elif kind == "signature_delta":
            block["signature"] = str(block.get("signature") or "") + str(
                delta.get("signature") or ""
            )
        return None

    def _stop_block(self, event: dict[str, Any]) -> Any | None:
        index = int(event.get("index") or 0)
        block = self._blocks.pop(index, None)
        if block and block.get("type") in ("thinking", "redacted_thinking"):
            return self._chunk(delta={"thinking_blocks": [block]})
        return None

    def _update_usage(self, usage: dict[str, Any]) -> None:
        fields = {
            "input_tokens": "prompt_tokens",
            "output_tokens": "completion_tokens",
            "cache_read_input_tokens": "cache_read_input_tokens",
            "cache_creation_input_tokens": "cache_creation_input_tokens",
        }
        for source, target in fields.items():
            value = usage.get(source)
            if value is not None:
                self._usage[target] = max(0, int(value or 0))

    def _chunk(
        self,
        *,
        delta: dict[str, Any] | None = None,
        finish_reason: str | None = None,
        usage: bool = False,
    ) -> Any:
        choice: dict[str, Any] = {"delta": delta or {}}
        if finish_reason is not None:
            choice["finish_reason"] = finish_reason
        payload: dict[str, Any] = {"choices": [choice]}
        if usage:
            payload["usage"] = dict(self._usage)
        return _as_obj(payload)


def chat_response(
    message: dict[str, Any], *, finish_reason: str, usage: Any = None
) -> Any:
    """Shape one assembled stream like a non-streaming chat completion."""
    return _as_obj(
        {
            "choices": [{"message": dict(message), "finish_reason": finish_reason}],
            "usage": usage,
        }
    )


def message_from_response(resp: Any) -> Any:
    choices = getattr(resp, "choices", None)
    if choices:
        return choices[0].message
    output = getattr(resp, "output", None) or []
    text_parts: list[str] = []
    tool_calls: list[Any] = []
    extra: dict[str, Any] = {}
    for item in output:
        kind = _get(item, "type")
        if kind in ("message", "output_text"):
            content = _get(item, "content")
            if isinstance(content, str):
                text_parts.append(content)
            elif isinstance(content, list):
                for part in content:
                    text = _get(part, "text")
                    if text:
                        text_parts.append(str(text))
        elif kind == "function_call":
            tool_calls.append(item)
        for key in CONTINUITY_KEYS:
            value = _get(item, key)
            if value is not None:
                extra[key] = value
    return SimpleMessage(
        content="".join(text_parts),
        tool_calls=tool_calls or None,
        **extra,
    )


def assistant_message_from_obj(message: Any) -> dict[str, Any]:
    if isinstance(message, dict):
        out = dict(message)
    else:
        out = {}
        dump = getattr(message, "model_dump", None)
        if callable(dump):
            raw = dump()
            if isinstance(raw, dict):
                out = raw
        if not out:
            for key in ("role", "content", "tool_calls", *CONTINUITY_KEYS):
                if hasattr(message, key):
                    value = getattr(message, key)
                    if value is not None:
                        out[key] = value
    out.setdefault("role", "assistant")
    return {k: v for k, v in jsonable(out).items() if v is not None}


def _get(obj: Any, name: str, default: Any = None) -> Any:
    if obj is None:
        return default
    if isinstance(obj, dict):
        return obj.get(name, default)
    return getattr(obj, name, default)


def _as_obj(raw: Any) -> Any:
    if isinstance(raw, dict):
        return SimpleNamespace(**{key: _as_obj(value) for key, value in raw.items()})
    if isinstance(raw, list):
        return [_as_obj(item) for item in raw]
    return raw


class SimpleNamespace:
    def __init__(self, **values: Any) -> None:
        for key, value in values.items():
            setattr(self, key, value)

    def model_dump(self) -> dict[str, Any]:
        return {key: getattr(self, key) for key in vars(self)}

    def get(self, name: str, default: Any = None) -> Any:
        return getattr(self, name, default)


class SimpleMessage:
    def __init__(
        self,
        content: str = "",
        tool_calls: Any = None,
        **extra: Any,
    ) -> None:
        self.role = "assistant"
        self.content = content
        self.tool_calls = tool_calls
        for key, value in extra.items():
            setattr(self, key, value)

    def model_dump(self) -> dict[str, Any]:
        out = {"role": self.role, "content": self.content}
        if self.tool_calls is not None:
            out["tool_calls"] = self.tool_calls
        for key in CONTINUITY_KEYS:
            if hasattr(self, key):
                value = getattr(self, key)
                if value is not None:
                    out[key] = value
        return out
