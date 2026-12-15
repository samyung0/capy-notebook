from __future__ import annotations

import asyncio
import json
import os

import httpx
import pytest

from pipeline.config import cfg
from pipeline.elitellm.client import (
    ANTHROPIC_URL,
    DEEPINFRA_EMBED_URL,
    OPENROUTER_CHAT_URL,
    OPENROUTER_ROUTING,
    ZAI_OPENROUTER_MODELS,
    _as_obj,
    _thinking_for_call,
    anthropic_endpoint,
    anthropic_request,
    anthropic_thinking_body,
    assistant_message_from_obj,
    bind_route_slot,
    deepseek_request,
    deepseek_thinking_body,
    embed_batch,
    jsonable,
    message_from_response,
    openai_chat_request,
    openai_reasoning_effort,
    openai_responses_request,
    openrouter_reasoning,
    openrouter_request,
    reset_route_slot,
    uses_responses,
)
from pipeline.elitellm.client import (
    complete as elitellm_complete,
)
from pipeline.elitellm.client import stream as elitellm_stream
from pipeline.elitellm.providers import platform_env_name, provider_spec
from pipeline.registry import (
    ModelConfig,
    RegistryError,
    bind_request_llm,
    provider_api_key_for,
)


def _spec(**overrides) -> ModelConfig:
    base = {
        "version": 1,
        "provider_name": "DeepSeek",
        "model_name": "Flash",
        "provider_slug": "deepseek",
        "model_slug": "deepseek-v4-flash",
        "thinking_levels": ("instant", "low", "mid", "high", "max"),
        "default_thinking": "instant",
        "slots": ("chat",),
        "params": {"temperature": 0.3},
    }
    base.update(overrides)
    return ModelConfig(**base)


def test_anthropic_uses_first_party_url_and_slug():
    bind_request_llm()
    spec = _spec(provider_slug="anthropic", model_slug="claude-opus-5")
    os.environ["ANTHROPIC_API_KEY"] = "sk-ant-platform"
    try:
        url, headers = anthropic_endpoint(spec)
    finally:
        os.environ.pop("ANTHROPIC_API_KEY", None)
    assert url == ANTHROPIC_URL
    assert headers["x-api-key"] == "sk-ant-platform"
    body = anthropic_request(
        spec,
        [{"role": "user", "content": "hi"}],
        temperature=None,
        tools=None,
        max_tokens=16,
        thinking="high",
    )
    assert body["model"] == "claude-opus-5"
    assert body["thinking"] == {"type": "enabled", "budget_tokens": 16384}
    assert body["max_tokens"] > body["thinking"]["budget_tokens"]
    assert "temperature" not in body


def test_a_tools_off_call_keeps_the_tools_and_forbids_calling_them():
    """Dropping the tools would change the request's start and miss the cache."""
    tool = {"type": "function", "function": {"name": "t", "parameters": {}}}
    message = [{"role": "user", "content": "hi"}]
    anthropic = anthropic_request(
        _spec(provider_slug="anthropic", model_slug="claude-opus-5"),
        message,
        temperature=None,
        tools=[tool],
        max_tokens=16,
        thinking="high",
        tool_choice="none",
    )
    assert anthropic["tools"] and anthropic["tool_choice"] == {"type": "none"}
    glm = openrouter_request(
        _spec(provider_slug="zai", model_slug="glm-5.3-flash"),
        message,
        temperature=None,
        tools=[tool],
        response_format=None,
        max_tokens=None,
        thinking="high",
        stream=True,
        tool_choice="none",
    )
    assert glm["tools"] == [tool] and glm["tool_choice"] == "none"


def test_openai_mid_maps_to_medium_and_max_to_xhigh():
    assert openai_reasoning_effort("mid") == "medium"
    assert openai_reasoning_effort("max") == "xhigh"
    assert openai_reasoning_effort("instant") == "none"


def test_no_reasoning_uses_provider_off_or_lowest_setting():
    vision = _spec(
        provider_slug="openai",
        model_slug="gpt-5.6-luna",
        thinking_levels=(),
        default_thinking="",
        slots=("captioning",),
    )

    # The receipt needs a known level: the gateway refuses an empty one.
    assert _thinking_for_call(vision, False) == "instant"
    assert _thinking_for_call(_spec(slots=("editor",)), False) == "instant"
    assert (
        _thinking_for_call(_spec(thinking_levels=("low", "high")), False) == "instant"
    )
    zai_vision = _spec(
        provider_slug="zai",
        model_slug="glm-5.3-flash",
        thinking_levels=("low", "high", "max"),
        default_thinking="max",
        slots=("chat", "captioning"),
    )
    assert _thinking_for_call(zai_vision, False) == "low"
    assert _thinking_for_call(zai_vision, None) == "max"


def test_glm_goes_to_openrouter_named_with_an_effort():
    """GLM keeps its zai identity; OpenRouter serves it on DigitalOcean, then
    Z.AI, and every request names an effort (decision 2026-10-21)."""
    spec = _spec(
        provider_slug="zai",
        model_slug="glm-5.3-flash",
        thinking_levels=("low", "high", "max"),
        default_thinking="high",
        slots=("chat", "captioning"),
    )
    messages = [
        {
            "role": "user",
            "content": [
                {"type": "text", "text": "Describe this image."},
                {
                    "type": "image_url",
                    "image_url": {"url": "data:image/png;base64,eA=="},
                },
            ],
        }
    ]
    body = openrouter_request(
        spec,
        messages,
        temperature=0.2,
        tools=None,
        response_format=None,
        max_tokens=None,
        thinking="low",
        stream=False,
        tool_choice=None,
    )

    assert body["model"] == "z-ai/glm-5.3-flash"
    assert body["messages"] == messages
    assert body["provider"] == {
        "order": ["DigitalOcean", "Z.AI"],
        "allow_fallbacks": False,
    }
    assert body["reasoning"] == {"effort": "low"}
    assert "reasoning_effort" not in body and "thinking" not in body
    # A request without an effort would reason as at max; there is no "off".
    for level in ("", "instant", "mid"):
        with pytest.raises(RegistryError, match="supports only low"):
            openrouter_reasoning(spec, level)


@pytest.mark.asyncio
async def test_glm_complete_posts_to_openrouter_with_its_key(
    monkeypatch: pytest.MonkeyPatch,
):
    spec = _spec(
        provider_slug="zai",
        model_slug="glm-5.3-flash",
        thinking_levels=("low", "high", "max"),
        default_thinking="high",
        slots=("chat", "captioning"),
    )
    seen: dict[str, object] = {}

    async def post_json(url, headers, body):
        seen.update(url=url, headers=headers, body=body)
        return {
            "choices": [{"message": {"role": "assistant", "content": "caption"}}],
            "usage": {"prompt_tokens": 1, "completion_tokens": 1},
        }

    bind_request_llm()
    monkeypatch.setenv("OPENROUTER_API_KEY", "sk-or")
    monkeypatch.setattr("pipeline.elitellm.client._post_json", post_json)

    response = await elitellm_complete(
        spec,
        [{"role": "user", "content": "caption"}],
        reasoning=False,
    )

    assert seen["url"] == OPENROUTER_CHAT_URL
    assert seen["headers"] == {
        "authorization": "Bearer sk-or",
        "content-type": "application/json",
    }
    assert seen["body"]["model"] == "z-ai/glm-5.3-flash"
    # Reasoning off runs at GLM's low floor.
    assert seen["body"]["reasoning"] == {"effort": "low"}
    assert response.choices[0].message.content == "caption"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("model_slug", "providers"),
    [
        ("deepseek/deepseek-v4-flash-0731", ["Reka", "DigitalOcean", "StreamLake"]),
        (
            "deepseek/deepseek-v4.1-flash-1017",
            ["wafer/us", "InferenceNet", "Cloudflare"],
        ),
        (
            "deepseek/deepseek-v4.1-flash-1214",
            ["InferenceNet", "inferact-vllm", "Cloudflare"],
        ),
    ],
)
async def test_openrouter_pins_send_their_slug_held_on_vetted_providers(
    monkeypatch: pytest.MonkeyPatch, model_slug: str, providers: list[str]
):
    spec = _spec(
        provider_slug="openrouter",
        model_slug=model_slug,
        thinking_levels=("instant",),
        slots=("ingest", "captioning"),
    )
    seen: dict[str, object] = {}

    async def post_json(url, headers, body):
        seen.update(url=url, headers=headers, body=body)
        return {
            "choices": [{"message": {"role": "assistant", "content": "descriptor"}}],
            "usage": {"prompt_tokens": 1, "completion_tokens": 1},
        }

    bind_request_llm()
    monkeypatch.setenv("OPENROUTER_API_KEY", "sk-or")
    monkeypatch.setattr("pipeline.elitellm.client._post_json", post_json)

    await elitellm_complete(
        spec, [{"role": "user", "content": "describe"}], max_tokens=400, reasoning=False
    )

    assert seen["url"] == OPENROUTER_CHAT_URL
    assert seen["headers"]["authorization"] == "Bearer sk-or"
    assert seen["body"]["model"] == model_slug
    assert seen["body"]["provider"] == {"order": providers, "allow_fallbacks": False}
    assert seen["body"]["reasoning"] == {"enabled": False}
    assert seen["body"]["max_tokens"] == 400
    # Every slug an operator may register has a provider pin.
    zai_models = {
        ZAI_OPENROUTER_MODELS[slug]
        for slug in provider_spec("zai")["allowedModelSlugs"]
    }
    assert set(provider_spec("openrouter")["allowedModelSlugs"]) | zai_models == set(
        OPENROUTER_ROUTING
    )


def test_1017_reasons_at_the_extraction_solve_effort():
    """Make a quiz's map and solve calls run on 1017 at mid (Epo 2026-11-03), sent as
    OpenRouter's medium effort, on the extraction slot's own route,
    InferenceNet first (Epo 2026-11-04)."""
    spec = _spec(
        provider_slug="openrouter",
        model_slug="deepseek/deepseek-v4.1-flash-1017",
        thinking_levels=("instant", "low", "mid"),
        slots=("captioning", "extraction"),
    )
    token = bind_route_slot("extraction")
    try:
        body = openrouter_request(
            spec,
            [{"role": "user", "content": "q"}],
            temperature=None,
            tools=None,
            response_format=None,
            max_tokens=None,
            thinking="mid",
            stream=False,
            tool_choice=None,
        )
    finally:
        reset_route_slot(token)
    assert body["reasoning"] == {"effort": "medium"}
    assert body["provider"] == {
        "order": ["InferenceNet", "Cloudflare", "wafer/us"],
        "allow_fallbacks": False,
    }


@pytest.mark.parametrize(
    ("model_slug", "providers"),
    [
        # Q224: Together, then DigitalOcean (Epo 2026-10-30).
        ("minimax/minimax-m3.1-flash", ["together", "digitalocean"]),
        # Chat's default from migration 0221: Meta alone (Epo 2026-12-15).
        ("meta/muse-ember-1.1:free", ["meta"]),
    ],
)
def test_effort_only_chat_pins_run_on_their_providers_at_the_chat_pins_effort(
    model_slug: str, providers: list[str]
):
    """The OpenRouter chat pins that always reason map their thinking levels
    onto OpenRouter's efforts and refuse any other level."""
    spec = _spec(
        provider_slug="openrouter",
        model_slug=model_slug,
        thinking_levels=("low", "mid", "high"),
        slots=("chat",),
    )
    body = openrouter_request(
        spec,
        [{"role": "user", "content": "q"}],
        temperature=0.2,
        tools=None,
        response_format=None,
        max_tokens=None,
        thinking="mid",
        stream=True,
        tool_choice=None,
    )
    assert body["model"] == model_slug
    assert body["provider"] == {"order": providers, "allow_fallbacks": False}
    assert body["reasoning"] == {"effort": "medium"}
    assert body["temperature"] == 0.2
    for level in ("", "instant", "max"):
        with pytest.raises(RegistryError, match="supports only low, mid, or high"):
            openrouter_reasoning(spec, level)


def test_an_openrouter_slug_without_a_provider_pin_is_refused():
    spec = _spec(provider_slug="openrouter", model_slug="deepseek/deepseek-v4.1-flash")
    with pytest.raises(RegistryError, match="deepseek/deepseek-v4.1-flash"):
        openrouter_request(
            spec,
            [{"role": "user", "content": "hi"}],
            temperature=None,
            tools=None,
            response_format=None,
            max_tokens=None,
            thinking="instant",
            stream=False,
            tool_choice=None,
        )


@pytest.mark.asyncio
async def test_glm_stream_sends_its_default_effort_to_openrouter(
    monkeypatch: pytest.MonkeyPatch,
):
    spec = _spec(
        provider_slug="zai",
        model_slug="glm-5.3-flash",
        thinking_levels=("low", "high", "max"),
        default_thinking="high",
        slots=("chat", "captioning"),
    )
    seen: dict[str, object] = {}

    async def stream_sse(url, headers, body):
        seen.update(url=url, headers=headers, body=body)
        yield {"choices": [{"delta": {"content": "ok"}}]}

    bind_request_llm()
    monkeypatch.setenv("OPENROUTER_API_KEY", "sk-or")
    monkeypatch.setattr("pipeline.elitellm.client._stream_sse", stream_sse)

    chunks = [
        chunk
        async for chunk in elitellm_stream(spec, [{"role": "user", "content": "hi"}])
    ]

    assert len(chunks) == 1
    assert seen["url"] == OPENROUTER_CHAT_URL
    assert seen["headers"]["authorization"] == "Bearer sk-or"
    assert seen["body"]["model"] == "z-ai/glm-5.3-flash"
    assert seen["body"]["reasoning"] == {"effort": "high"}
    assert seen["body"]["stream"] is True


@pytest.mark.asyncio
async def test_qwen_embedding_uses_exact_deepinfra_route(
    monkeypatch: pytest.MonkeyPatch,
):
    seen: dict[str, object] = {}

    async def post_json(url, headers, body, *, timeout=None):
        seen.update(url=url, headers=headers, body=body, timeout=timeout)
        return {"data": [{"embedding": [0.0, 1.0]}], "usage": {}}

    monkeypatch.setenv("DEEPINFRA_API_KEY", "sk-deepinfra")
    monkeypatch.setattr("pipeline.elitellm.client._post_json", post_json)
    spec = _spec(
        provider_slug="deepinfra",
        model_slug="Qwen/Qwen3-Embedding-4B",
        thinking_levels=(),
        default_thinking="",
        slots=("retrieval",),
    )

    await embed_batch(spec, ["one", "two"], dimensions=2560)

    # An interactive embedding waits 30 s, not the 15 s other interactive
    # calls get (Epo 2026-10-30).
    assert seen["timeout"] == 30.0
    assert cfg.interactive_provider_timeout_s == 15.0
    assert seen["url"] == DEEPINFRA_EMBED_URL
    assert seen["body"] == {
        "model": "Qwen/Qwen3-Embedding-4B",
        "input": ["one", "two"],
        "dimensions": 2560,
        "encoding_format": "float",
    }


async def test_qwen3_rerank_uses_the_alibaba_workspace_route(monkeypatch):
    from pipeline.elitellm import client as transport
    from pipeline.retrieval.usage_extract import extract_usage

    seen: dict[str, object] = {}

    def handler(request: httpx.Request):
        seen.update(
            url=str(request.url),
            auth=request.headers["authorization"],
            body=json.loads(request.content),
        )
        # Shape of a live answer, 2026-10-30: results ordered by score.
        return httpx.Response(
            200,
            json={
                "id": "r1",
                "model": "qwen3-rerank",
                "results": [
                    {"index": 2, "relevance_score": 0.927},
                    {"index": 0, "relevance_score": 0.557},
                    {"index": 1, "relevance_score": 0.199},
                ],
                "usage": {"total_tokens": 100},
            },
        )

    monkeypatch.setenv("ALIBABA_MODELSTUDIO_KEY", "sk-alibaba")
    monkeypatch.setenv(
        "ALIBABA_MODELSTUDIO_URL",
        "https://ws-x.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/",
    )
    _mock_client(monkeypatch, handler)
    spec = _spec(
        provider_slug="alibaba",
        model_slug="qwen3-rerank",
        thinking_levels=(),
        default_thinking="",
        slots=("rerank",),
    )

    raw = await transport.rerank(spec, "q", ["a", "b", "c"])

    assert seen == {
        "url": "https://ws-x.ap-southeast-1.maas.aliyuncs.com/compatible-api/v1/reranks",
        "auth": "Bearer sk-alibaba",
        "body": {
            "model": "qwen3-rerank",
            "query": "q",
            "documents": ["a", "b", "c"],
            "top_n": 3,
        },
    }
    assert raw["scores"] == [0.557, 0.199, 0.927]
    assert extract_usage(raw, provider="alibaba").input_tokens == 100


async def test_alibaba_rerank_missing_a_document_score_is_an_error(monkeypatch):
    from pipeline.elitellm import client as transport

    def handler(request: httpx.Request):
        return httpx.Response(
            200, json={"results": [{"index": 0, "relevance_score": 0.5}]}
        )

    monkeypatch.setenv("ALIBABA_MODELSTUDIO_KEY", "sk-alibaba")
    monkeypatch.setenv(
        "ALIBABA_MODELSTUDIO_URL",
        "https://ws-x.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1",
    )
    _mock_client(monkeypatch, handler)
    spec = _spec(
        provider_slug="alibaba",
        model_slug="qwen3-rerank",
        thinking_levels=(),
        default_thinking="",
        slots=("rerank",),
    )

    with pytest.raises(transport.ProviderError):
        await transport.rerank(spec, "q", ["a", "b"])


def test_openai_uses_responses_only_with_tools_and_thinking():
    spec = _spec(provider_slug="openai", model_slug="gpt-5.6-sol")
    bind_request_llm(thinking="mid")
    assert uses_responses(spec, tools=True) is True
    assert uses_responses(spec, tools=False) is False
    bind_request_llm(thinking="instant")
    assert uses_responses(spec, tools=True) is False


def test_invalid_request_thinking_is_rejected_instead_of_defaulted():
    spec = _spec(
        thinking_levels=("low", "high"),
        default_thinking="high",
    )
    bind_request_llm(thinking="instant")
    with pytest.raises(RegistryError, match="does not support thinking"):
        _thinking_for_call(spec, None)
    with pytest.raises(RegistryError, match="does not support thinking"):
        uses_responses(spec, tools=True)


def test_openai_responses_body_includes_encrypted_content():
    spec = _spec(provider_slug="openai", model_slug="gpt-5.6-sol")
    body = openai_responses_request(
        spec,
        [{"role": "user", "content": "q"}],
        tools=[{"type": "function", "name": "search_workspace", "parameters": {}}],
        max_tokens=16,
        thinking="mid",
        stream=True,
        response_format=None,
        tool_choice=None,
    )
    assert body["model"] == "gpt-5.6-sol"
    assert body["store"] is False
    assert body["include"] == ["reasoning.encrypted_content"]
    assert body["reasoning"] == {"effort": "medium"}


def test_openai_chat_body_sends_reasoning_effort():
    spec = _spec(provider_slug="openai", model_slug="gpt-5.6-sol")
    body = openai_chat_request(
        spec,
        [{"role": "user", "content": "q"}],
        temperature=0.3,
        tools=None,
        response_format=None,
        max_tokens=16,
        thinking="high",
        stream=False,
        tool_choice=None,
    )
    assert body["reasoning_effort"] == "high"
    assert "messages" in body


def test_deepseek_sends_thinking_and_effort():
    spec = _spec()
    on = deepseek_thinking_body("mid")
    assert on == {"thinking": {"type": "enabled"}, "reasoning_effort": "medium"}
    off = deepseek_thinking_body("instant")
    assert off == {"thinking": {"type": "disabled"}}
    assert deepseek_thinking_body("max") == {
        "thinking": {"type": "enabled"},
        "reasoning_effort": "max",
    }
    body = deepseek_request(
        spec,
        [{"role": "user", "content": "q"}],
        temperature=0.0,
        tools=None,
        response_format=None,
        max_tokens=16,
        thinking="high",
        stream=False,
        tool_choice=None,
    )
    assert body["model"] == "deepseek-v4-flash"
    assert body["thinking"] == {"type": "enabled"}
    assert body["reasoning_effort"] == "high"


def test_deepseek_flash_41_accepts_the_legacy_vision_request_shape():
    messages = [
        {
            "role": "user",
            "content": [
                {"type": "text", "text": "caption"},
                {"type": "image_url", "image_url": {"url": "data:image/png;base64,xx"}},
            ],
        }
    ]
    common = {
        "temperature": 0.3,
        "tools": None,
        "response_format": None,
        "max_tokens": 16,
        "thinking": "instant",
        "stream": False,
        "tool_choice": None,
    }
    flash = deepseek_request(_spec(), messages, **common)
    vision = deepseek_request(_spec(model_slug="deepseek-flash"), messages, **common)
    assert vision["model"] == "deepseek-flash"
    assert vision["messages"] == flash["messages"] == messages
    assert {key: value for key, value in vision.items() if key != "model"} == {
        key: value for key, value in flash.items() if key != "model"
    }


def test_anthropic_max_is_adaptive():
    assert anthropic_thinking_body("max") == {"type": "adaptive"}
    assert anthropic_thinking_body("instant") == {"type": "disabled"}


def test_anthropic_platform_env_is_first_party():
    assert platform_env_name("anthropic") == "ANTHROPIC_API_KEY"
    assert platform_env_name("openai") == "OPENAI_API_KEY"
    # GLM keeps its zai identity but is served through OpenRouter.
    assert platform_env_name("zai") == "OPENROUTER_API_KEY"


def test_platform_key_for_anthropic_reads_anthropic_env(monkeypatch):
    bind_request_llm()
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant")
    key = provider_api_key_for(
        _spec(provider_slug="anthropic", model_slug="claude-opus-5")
    )
    assert key == "sk-ant"


def test_unknown_provider_is_rejected(monkeypatch):
    bind_request_llm()
    with pytest.raises(RegistryError, match="unknown elitellm provider"):
        provider_api_key_for(_spec(provider_slug="mystery", model_slug="mystery"))


def test_assistant_message_from_complete_is_jsonable():
    raw = _as_obj(
        {
            "choices": [
                {
                    "message": {
                        "role": "assistant",
                        "content": "",
                        "tool_calls": [
                            {
                                "id": "c1",
                                "type": "function",
                                "function": {
                                    "name": "search_workspace",
                                    "arguments": "{}",
                                },
                            }
                        ],
                        "reasoning_content": "think",
                    }
                }
            ]
        }
    )
    msg = assistant_message_from_obj(message_from_response(raw))
    json.dumps(msg)
    assert jsonable(msg)["tool_calls"][0]["function"]["name"] == "search_workspace"
    assert msg["reasoning_content"] == "think"


# ---- transport: busy answers and the idle timer ---------------------------


class _Chunks(httpx.AsyncByteStream):
    """Emit SSE bytes on a schedule so the timers can be observed."""

    def __init__(self, parts: list[tuple[float, bytes]]) -> None:
        self._parts = parts

    async def __aiter__(self):
        for delay, chunk in self._parts:
            await asyncio.sleep(delay)
            yield chunk


_mock_clients: list[httpx.AsyncClient] = []


@pytest.fixture(autouse=True)
async def _close_mock_clients():
    yield
    while _mock_clients:
        await _mock_clients.pop().aclose()


def _mock_client(monkeypatch, handler):
    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    _mock_clients.append(client)
    monkeypatch.setattr("pipeline.elitellm.client._client", lambda: client)
    return client


async def test_busy_answers_carry_retry_after(monkeypatch):
    from pipeline.elitellm import client as transport

    def handler(_request):
        return httpx.Response(429, headers={"retry-after": "7"}, text="slow down")

    _mock_client(monkeypatch, handler)
    with pytest.raises(transport.ProviderError) as caught:
        await transport._post_json("https://example.test/v1", {}, {"a": 1})
    assert caught.value.busy
    assert caught.value.retry_after == 7.0
    assert caught.value.status_code == 429

    def http_date(_request):
        return httpx.Response(
            503, headers={"retry-after": "Thu, 01 Jan 2099 00:00:00 GMT"}
        )

    _mock_client(monkeypatch, http_date)
    with pytest.raises(transport.ProviderError) as caught:
        await transport._post_json("https://example.test/v1", {}, {})
    assert caught.value.busy and caught.value.retry_after > 0

    def bad_request(_request):
        return httpx.Response(400, text="nope")

    _mock_client(monkeypatch, bad_request)
    with pytest.raises(transport.ProviderError) as caught:
        await transport._post_json("https://example.test/v1", {}, {})
    assert not caught.value.busy and caught.value.retry_after is None


def _sse(payloads: list[tuple[float, str]]) -> _Chunks:
    return _Chunks([(delay, f"data: {body}\n\n".encode()) for delay, body in payloads])


async def _collect(monkeypatch, stream: httpx.AsyncByteStream) -> list[dict]:
    from pipeline.elitellm import client as transport

    def handler(_request):
        return httpx.Response(200, stream=stream)

    _mock_client(monkeypatch, handler)
    return [
        event
        async for event in transport._stream_sse("https://example.test/v1", {}, {})
    ]


async def test_stream_idle_timer_restarts_on_every_data_event(monkeypatch):
    monkeypatch.setattr(cfg, "interactive_provider_timeout_s", 0.5)
    monkeypatch.setattr(cfg, "interactive_stream_idle_s", 0.5)
    monkeypatch.setattr(cfg, "interactive_stream_max_s", 10.0)
    # Eight events 0.1 s apart run 0.8 s in total, past the idle bound, with a
    # five-fold margin on each gap for a slow CI scheduler.
    events = await _collect(
        monkeypatch, _sse([(0.1, f'{{"n": {n}}}') for n in range(8)])
    )
    assert [event["n"] for event in events] == list(range(8))


async def test_consumer_stalls_are_not_provider_silence(monkeypatch):
    from pipeline.elitellm import client as transport

    monkeypatch.setattr(cfg, "interactive_provider_timeout_s", 0.3)
    monkeypatch.setattr(cfg, "interactive_stream_max_s", 10.0)

    def handler(_request):
        return httpx.Response(200, stream=_sse([(0, '{"n": 0}'), (0, '{"n": 1}')]))

    _mock_client(monkeypatch, handler)
    seen = []
    async for event in transport._stream_sse("https://example.test/v1", {}, {}):
        seen.append(event["n"])
        # Longer than the idle bound: only reads from the provider are timed.
        await asyncio.sleep(0.5)
    assert seen == [0, 1]


async def test_stream_silence_past_the_idle_bound_times_out(monkeypatch):
    monkeypatch.setattr(cfg, "interactive_provider_timeout_s", 0.5)
    monkeypatch.setattr(cfg, "interactive_stream_idle_s", 0.5)
    monkeypatch.setattr(cfg, "interactive_stream_max_s", 10.0)
    with pytest.raises(TimeoutError, match="went silent for 0.5 s after it started"):
        await _collect(monkeypatch, _sse([(0.05, '{"n": 0}'), (1.5, '{"n": 1}')]))


async def test_a_started_stream_may_stay_silent_longer_than_the_first_wait(monkeypatch):
    # A model writing a tool call the provider sends whole: silent after its
    # reasoning, well past the first-event bound.
    monkeypatch.setattr(cfg, "interactive_provider_timeout_s", 0.3)
    monkeypatch.setattr(cfg, "interactive_stream_idle_s", 3.0)
    monkeypatch.setattr(cfg, "interactive_stream_max_s", 10.0)
    events = await _collect(monkeypatch, _sse([(0.05, '{"n": 0}'), (0.9, '{"n": 1}')]))
    assert [event["n"] for event in events] == [0, 1]


async def test_a_stream_that_never_starts_times_out_on_the_first_wait(monkeypatch):
    monkeypatch.setattr(cfg, "interactive_provider_timeout_s", 0.3)
    monkeypatch.setattr(cfg, "interactive_stream_idle_s", 3.0)
    monkeypatch.setattr(cfg, "interactive_stream_max_s", 10.0)
    with pytest.raises(TimeoutError, match="no first event within 0.3 s"):
        await _collect(monkeypatch, _sse([(0.9, '{"n": 0}')]))


async def test_keep_alive_comments_do_not_count_as_activity(monkeypatch):
    monkeypatch.setattr(cfg, "interactive_provider_timeout_s", 0.5)
    monkeypatch.setattr(cfg, "interactive_stream_idle_s", 0.5)
    monkeypatch.setattr(cfg, "interactive_stream_max_s", 10.0)
    # Comment keep-alives and empty data frames both leave the clock running.
    parts = [(0.05, b'data: {"n": 0}\n\n')] + [
        (0.05, b": keep-alive\n\n"),
        (0.05, b"data:\n\n"),
    ] * 12
    with pytest.raises(TimeoutError):
        await _collect(monkeypatch, _Chunks(parts))


async def test_stream_backstop_bounds_a_trickling_stream(monkeypatch):
    monkeypatch.setattr(cfg, "interactive_provider_timeout_s", 5.0)
    monkeypatch.setattr(cfg, "interactive_stream_idle_s", 5.0)
    monkeypatch.setattr(cfg, "interactive_stream_max_s", 0.5)
    with pytest.raises(TimeoutError, match="backstop"):
        await _collect(monkeypatch, _sse([(0.05, f'{{"n": {n}}}') for n in range(60)]))


async def test_stream_error_status_is_a_busy_provider_error(monkeypatch):
    from pipeline.elitellm import client as transport

    def handler(_request):
        return httpx.Response(529, headers={"retry-after": "2"}, text="overloaded")

    _mock_client(monkeypatch, handler)
    with pytest.raises(transport.ProviderError) as caught:
        async for _event in transport._stream_sse("https://example.test/v1", {}, {}):
            pass
    assert caught.value.busy and caught.value.retry_after == 2.0
