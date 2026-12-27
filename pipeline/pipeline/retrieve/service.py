"""Retrieval HTTP service. The Go gateway proxies /chat/stream, /generate and /plate-ai here.

Chat runs a capped tool loop over the workspace index (see retrieval/agent.py).
Generation runs fixed workflows instead, because its output has to parse.

Run: ``uvicorn pipeline.retrieve.service:app --host 0.0.0.0 --port 8001``
"""

from __future__ import annotations

import asyncio
import base64
import functools
import json
import logging
import re
import secrets
import threading
from contextlib import asynccontextmanager
from dataclasses import dataclass
from typing import Annotated, Any, Literal

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, Field, model_validator
from starlette.exceptions import HTTPException

from .. import elitellm, obs, registry, use_compatible_event_loop
from ..config import cfg
from ..generated.limits import (
    CHAT_CHARACTER_LIMIT,
    DRAWN_PICTURE_MAX,
    GENERATE_INSTRUCTIONS_MAX,
    QUESTION_CANVASES_MAX,
    QUESTION_IMAGES_MAX,
)
from ..prompts import generate as generate_prompts
from ..retrieval import (
    accounting,
    compact,
    contract,
    extraction,
    grading,
    library,
    limits,
    mcp,
    models,
    paper,
    pending,
    scripted,
    store,
    tools,
    workflows,
)
from ..retrieval.agent import (
    CLIENT_ERROR,
    CLIENT_ERROR_CODE,
    ClientDrop,
    busy_error,
    close_cut_edits,
    run_agent,
    with_turn_state,
)
from ..retrieval.browser_pages import BrowserPages
from ..retrieval.chunking import estimate_tokens
from ..retrieval.events import error as client_error
from ..retrieval.events import phase
from ..retrieval.scope import AccountScope, ScopeWorkspace
from ..retrieval.tools import ToolContext
from .ai_adapter import router as plate_ai_router

obs.init_logging("retrieval")
obs.init_sentry("retrieval")

log = logging.getLogger("capy.retrieve")

# uvicorn imports this module before it builds its event loop, which is the only
# point at which the policy can still be chosen.
use_compatible_event_loop()


@asynccontextmanager
async def lifespan(app: FastAPI):
    registry.registry.start()
    threading.Thread(
        target=registry.poll_forever, name="model-registry", daemon=True
    ).start()
    await store.pool()
    # Embedding is deliberately absent: it is a per-workspace pin now, not a
    # process-wide choice, so there is no single value to report here.
    log.info("retrieval up — tools=%s", "on" if cfg.gateway_url else "read-only")
    try:
        yield
    finally:
        await store.close_pool()
        await library.close_pool()


app = FastAPI(title="Capy Notebook retrieval", lifespan=lifespan)

_SECRET_HEADER = "X-Pipeline-Secret"
_PUBLIC_PATHS = {"/healthz"}


def pipeline_secret_ok(got: str) -> bool:
    expected = cfg.pipeline_secret
    return (
        bool(expected)
        and len(got) == len(expected)
        and secrets.compare_digest(got, expected)
    )


@app.middleware("http")
async def require_pipeline_secret(request: Request, call_next):
    if request.url.path in _PUBLIC_PATHS:
        return await call_next(request)
    if not pipeline_secret_ok(request.headers.get(_SECRET_HEADER, "")):
        return JSONResponse({"message": "unauthorized"}, status_code=401)
    return await call_next(request)


@app.exception_handler(HTTPException)
async def http_error_handler(_request: Request, exc: HTTPException):
    headers = dict(exc.headers or {})
    code = exc.detail.get("code") if isinstance(exc.detail, dict) else None
    if exc.status_code >= 500 and code != "provider_busy":
        headers.update(obs.error_headers(exc.__cause__ or exc))
    return JSONResponse(
        {"detail": exc.detail}, status_code=exc.status_code, headers=headers
    )


@app.exception_handler(Exception)
async def unexpected_error_handler(request: Request, exc: Exception):
    # ServerErrorMiddleware re-raises after this response; the same exception's
    # identity makes the SDK's later automatic capture a no-op.
    obs.set_trace(obs.parse_traceparent(request.headers.get(obs.TRACEPARENT_HEADER)))
    obs.bind_error_context()
    return JSONResponse(
        {"message": "internal server error"},
        status_code=500,
        headers=obs.error_headers(exc),
    )


@app.exception_handler(compact.ContextTooLarge)
async def context_too_large_handler(_request: Request, exc: compact.ContextTooLarge):
    return JSONResponse(
        {"code": "context_too_large", "message": str(exc)}, status_code=400
    )


@app.exception_handler(pending.SourceChanged)
async def source_changed_handler(_request: Request, exc: pending.SourceChanged):
    return JSONResponse({"code": exc.code, "message": str(exc)}, status_code=409)


@app.exception_handler(workflows.GenerateEmpty)
async def generate_empty_handler(_request: Request, exc: workflows.GenerateEmpty):
    return JSONResponse(
        {"code": "generate_empty", "message": str(exc)},
        status_code=502,
        headers=obs.error_headers(exc),
    )


@app.exception_handler(workflows.InvalidGenerateScope)
async def invalid_generate_scope_handler(
    _request: Request, exc: workflows.InvalidGenerateScope
):
    return JSONResponse({"code": "invalid_scope", "message": str(exc)}, status_code=400)


@app.exception_handler(workflows.GenerateNoContent)
async def generate_no_content_handler(
    _request: Request, exc: workflows.GenerateNoContent
):
    return JSONResponse(
        {"code": "scope_has_no_indexed_content", "message": str(exc)},
        status_code=400,
    )


@app.exception_handler(extraction.ExtractionRefused)
async def extraction_refused_handler(
    _request: Request, exc: extraction.ExtractionRefused
):
    return JSONResponse({"code": exc.code, "message": str(exc)}, status_code=400)


@app.exception_handler(elitellm.ProviderBusy)
async def provider_busy_handler(_request: Request, exc: elitellm.ProviderBusy):
    """The call's busy budget is spent: tell the gateway how long to wait."""
    seconds = models.busy_retry_after_s(exc)
    return JSONResponse(
        {
            "code": models.BUSY_ERROR_CODE,
            "message": models.BUSY_ERROR,
            "retryable": True,
            "retryAfterSeconds": seconds,
        },
        status_code=503,
        headers={"Retry-After": str(seconds)},
    )


@app.middleware("http")
async def request_context(request: Request, call_next):
    """Continue the gateway's trace and open a usage accumulator per request.

    A contextvar accumulator is what lets ``models.py`` capture tokens without
    every call site threading a ledger object through. Requests that never call
    a model simply finish with an empty one.
    """
    obs.set_trace(obs.parse_traceparent(request.headers.get(obs.TRACEPARENT_HEADER)))
    obs.start_usage()
    obs.bind_error_context()
    response = await call_next(request)
    response.headers["X-Request-Id"] = obs.trace_id()
    return response


app.include_router(plate_ai_router)


ThinkingLevel = Literal["instant", "low", "mid", "high", "max"]


class LLMPin(BaseModel):
    providerSlug: str | None = None
    modelSlug: str | None = None
    configVersion: int | None = None
    userId: str | None = None
    thinking: ThinkingLevel


def _bind_llm(req: LLMPin) -> None:
    registry.bind_request_llm(req.thinking)


class ChatScopeWorkspace(BaseModel):
    id: str = Field(min_length=1)
    name: str
    canEdit: bool


class ChatScope(BaseModel):
    """What the turn reaches (todo-account-chat.md): one workspace, or the
    caller's account (owned and member workspaces plus their standalone
    files), resolved by Go."""

    kind: Literal["workspace", "account"]
    workspaceId: str | None = None
    # An account turn's workspaces, with names and edit rights.
    workspaces: list[ChatScopeWorkspace] = Field(default_factory=list)
    userId: str | None = None


class ChatStreamReq(LLMPin):
    thinking: Literal["low", "mid", "high", "max"]
    query: str = Field(min_length=1, max_length=65_536)
    # A workspace turn's workspace; an account turn has none.
    workspaceId: str | None = None
    scope: ChatScope | None = None
    # Trusted context from the gateway, never from model arguments: the shared
    # agent-tool contract version it speaks and the resource operations the
    # actor's effective role grants for this turn. Both are required so an
    # older gateway fails loudly instead of running with guessed permissions.
    contractVersion: int
    operations: list[str]
    # None is the whole workspace; a list (even empty) is a restricted scope.
    fileIds: list[str] | None = None
    model: str | None = None  # ignored; the provider/model/version pin is authoritative
    # Prior turns as OpenAI-style role/content pairs, sent to the LLM only.
    history: list[dict] | None = None
    checkpoint: dict | None = None
    assistantMessageId: str | None = None
    spendSessionId: str
    # Account locale from the gateway (users.locale). Do not trust a browser field.
    locale: str | None = None
    # The per-message Workspace only switch: on, only the workspace is a source.
    workspaceOnly: bool = False
    # The file or material the learner has open: {"id", "kind", "title"}.
    openResource: dict | None = None
    # The requester's saved study preferences; missing fields take defaults.
    studyPreferences: dict | None = None
    # An earlier turn of the conversation was offered the Office tools.
    officeTools: bool = False
    # An earlier turn was offered the writes the editing skill covers.
    editTools: bool = False
    # The requester's workspace role: owner, editor or viewer (workspace turns).
    role: Literal["owner", "editor", "viewer"] | None = None

    @model_validator(mode="after")
    def _scoped(self) -> ChatStreamReq:
        """A workspace turn names its workspace and role; an account turn its
        caller. Missing ones fail the request rather than guess a scope."""
        if self.account:
            if not self.scope.userId or self.scope.userId != self.userId:
                raise ValueError("an account turn's scope names its caller")
            return self
        named = self.scope.workspaceId if self.scope else self.workspaceId
        if not named or (self.workspaceId and named != self.workspaceId):
            raise ValueError("a workspace turn names one workspace")
        if self.role is None:
            raise ValueError("a workspace turn carries the requester's role")
        self.workspaceId = named
        return self

    @property
    def account(self) -> bool:
        return self.scope is not None and self.scope.kind == "account"


def _bind_accounting(session_id: str):
    if not session_id:
        return None
    return accounting.bind(session_id)


QUERY_MAX_ESTIMATED_TOKENS = 8192
QUERY_MAX_BYTES = 65_536


def _reset_accounting(token) -> None:
    if token is not None:
        accounting.reset(token)


class GenerateReq(LLMPin):
    workspaceId: str
    readsHidden: bool = False
    # The dialog's Questions, required (the gateway refuses a request without it).
    count: int = Field(ge=1, le=50)
    levels: list[str] | None = None
    types: list[str] = Field(min_length=1)
    topics: list[str] | None = None
    fileIds: list[str] | None = None
    # The names of fileIds, for the prompt's scope line.
    fileNames: list[str] | None = None
    # The user's own words to the model, trimmed by the gateway (Epo 2026-11-21).
    instructions: str = Field(default="", max_length=GENERATE_INSTRUCTIONS_MAX)
    locale: str | None = None
    spendSessionId: str = ""


_VALID_LEVELS = {"recall", "application", "analysis"}


def _cognitive_levels(req: GenerateReq) -> list[str]:
    if not req.levels:
        return []
    invalid = [lvl for lvl in req.levels if lvl not in _VALID_LEVELS]
    if invalid:
        raise ValueError(f"invalid levels: {invalid}")
    return list(req.levels)


def _sse(payload: dict) -> str:
    return f"data: {json.dumps(payload)}\n\n"


@app.get("/healthz")
def healthz():
    return {"ok": True}


async def _relay_until_disconnect(
    agen, client: ClientDrop, queue: asyncio.Queue[object]
):
    """Write SSE until the agent ends. Never cancel the agent pump. ``queue``
    carries the agent's events and those a running tool sends (page_request).

    There is no periodic disconnect check (Epo 2026-10-21): when Go hangs up,
    Starlette cancels this generator, the client is marked and the current
    provider call settles. The agent sees ``client.dropped`` and does not
    start another call.
    """

    async def _pump() -> None:
        try:
            async for event in agen:
                await queue.put(event)
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001 - relay to the SSE writer
            await queue.put(exc)
        finally:
            await queue.put(None)

    pump = asyncio.create_task(_pump())
    try:
        while True:
            item = await queue.get()
            if item is None:
                return
            if isinstance(item, BaseException):
                raise item
            yield _sse(item)
    finally:
        if not pump.done():
            client.mark()
            await asyncio.shield(pump)


@dataclass
class _Turn:
    client: ClientDrop
    pages: BrowserPages


# The running turns by assistant message id. The retrieval service runs one
# process; several would need a shared channel for /chat/stop and /chat/page.
_running: dict[str, _Turn] = {}


class ChatStopReq(BaseModel):
    assistantMessageId: str


@app.post("/chat/stop")
async def chat_stop(req: ChatStopReq):
    """The user pressed Stop (Epo 2026-10-21): the turn starts no further model
    or tool call and sends what its running calls did, then ends."""
    turn = _running.get(req.assistantMessageId)
    if turn is None:
        return JSONResponse({"code": "not_running"}, status_code=404)
    turn.client.stop()
    return {"stopped": True}


class ChatPageReq(BaseModel):
    """A page a turn asked its user's browser to draw. Go checked the JPEG and
    read its size from its header; "" is a browser that couldn't draw it."""

    assistantMessageId: str
    callId: str
    jpeg: str = ""
    width: int = 0
    height: int = 0


@app.post("/chat/page")
async def chat_page(req: ChatPageReq):
    turn = _running.get(req.assistantMessageId)
    drawn = (base64.b64decode(req.jpeg), (req.width, req.height)) if req.jpeg else None
    if turn is None or not turn.pages.answer(req.callId, drawn):
        return JSONResponse({"code": "not_waiting"}, status_code=404)
    return {"taken": True}


async def _chat_events(req: ChatStreamReq):
    if (
        len(req.query) > CHAT_CHARACTER_LIMIT
        or len(req.query.encode("utf-8")) > QUERY_MAX_BYTES
        or estimate_tokens(req.query) > QUERY_MAX_ESTIMATED_TOKENS
    ):
        yield _sse(
            client_error(
                "The message is too long. Shorten it and try again.",
                "query_too_long",
            )
        )
        return
    if req.contractVersion != contract.VERSION:
        yield _sse(
            client_error(
                "The chat service and gateway disagree on the tool contract.",
                "contract_mismatch",
            )
        )
        return
    unknown = sorted(set(req.operations) - contract.OPERATIONS)
    if unknown:
        yield _sse(
            client_error(
                f"Unknown resource operations: {', '.join(unknown)}.",
                "contract_mismatch",
            )
        )
        return
    try:
        script = scripted.parse(req.query)
    except scripted.ScriptError as exc:
        yield _sse(client_error(f"Invalid UAT script: {exc}", "invalid_script"))
        return
    _bind_llm(req)
    accounting_token = None
    client = ClientDrop()
    outgoing: asyncio.Queue[object] = asyncio.Queue()
    pages = BrowserPages(outgoing.put_nowait, client.left)
    ctx = ToolContext(
        workspace_id=req.workspaceId or "",
        scope=AccountScope(
            req.userId or "",
            tuple(
                ScopeWorkspace(w.id, w.name, w.canEdit) for w in req.scope.workspaces
            ),
        )
        if req.account
        else None,
        user_id=req.userId or "",
        operations=frozenset(req.operations),
        file_ids=None if req.fileIds is None else list(req.fileIds),
        assistant_message_id=req.assistantMessageId or "",
        workspace_only=req.workspaceOnly,
        open_resource=dict(req.openResource or {}),
        study_preferences=dict(req.studyPreferences or {}),
        office_tools=req.officeTools,
        edit_tools=req.editTools,
        pages=pages,
        **({"role": req.role} if req.role else {}),
    )
    turn_id = req.assistantMessageId or ""
    turn = _Turn(client, pages)
    if turn_id:
        _running[turn_id] = turn
    # Hidden from members (Epo 2026-11-03): the turn reads hidden items only
    # in the workspaces its user edits.
    readers = (
        [w.id for w in req.scope.workspaces if w.canEdit]
        if req.account
        else [req.workspaceId]
        if req.role in ("owner", "editor")
        else []
    )
    hidden_token = store.bind_hidden_readers(readers)
    try:
        accounting_token = accounting.bind(req.spendSessionId)
        if req.account:
            # An account session has no embedding pin (Go, Epo 2026-10-27).
            accounting.unpin_embeddings()
        agen = run_agent(
            query=req.query,
            ctx=ctx,
            history=req.history,
            model=models.resolve_query_model(
                req.providerSlug, req.modelSlug, req.configVersion
            ),
            locale=req.locale,
            checkpoint=req.checkpoint,
            client=client,
            script=script,
        )
        async for chunk in _relay_until_disconnect(agen, client, outgoing):
            yield chunk
    except Exception as exc:
        log.exception("chat stream failed")
        event = obs.reported_event(client_error(CLIENT_ERROR, CLIENT_ERROR_CODE), exc)
        if not client.dropped:
            for frame in close_cut_edits(ctx):
                yield _sse(frame)
            yield _sse(with_turn_state(event, ctx))
    finally:
        store.reset_hidden_readers(hidden_token)
        if _running.get(turn_id) is turn:
            del _running[turn_id]
        if accounting_token is not None:
            accounting.reset(accounting_token)


def _busy() -> elitellm.ProviderBusy:
    return elitellm.ProviderBusy(
        "the retrieval service is at its turn limit",
        retry_after=accounting.BUSY_RETRY_AFTER_S,
    )


def _take_turn_slot() -> None:
    """Admit a generate request among the turns in progress, or answer the
    existing 503 provider_busy with Retry-After at once (Q268: only chat
    waits)."""
    if not limits.TURN_SLOTS.take():
        raise _busy()


class _ChatSlot:
    """A chat stream's turn slot: taken inside the stream, given back when the
    response ends, however it ends (``_SlotStream``)."""

    held = False

    def release(self) -> None:
        if self.held:
            self.held = False
            limits.TURN_SLOTS.release()


class _SlotStream(StreamingResponse):
    def __init__(self, content, slot: _ChatSlot, **kwargs) -> None:
        super().__init__(content, **kwargs)
        self.slot = slot

    async def __call__(self, scope, receive, send) -> None:
        try:
            await super().__call__(scope, receive, send)
        finally:
            self.slot.release()


async def _admitted_chat(req: ChatStreamReq, slot: _ChatSlot):
    """The stream starts at once. Past the turns in progress it says it is
    waiting and waits up to CHAT_SLOT_WAIT_S in arrival order (Epo 2026-10-24,
    Q268, inner-turn slots); a client that leaves gives up its place. Past the
    wait it ends with the provider_busy event a busy model call sends; given a
    slot, it goes back to the phase it showed before the wait (Q359). Each of
    the turn's model calls then takes a call slot of its own (``agent``)."""
    slot.held = limits.TURN_SLOTS.take()
    if not slot.held:
        yield _sse(phase("waiting_capacity"))
        slot.held = await limits.TURN_SLOTS.wait(limits.CHAT_SLOT_WAIT_S)
        if not slot.held:
            yield _sse(busy_error(_busy()))
            return
        yield _sse(phase("planning"))
    async for chunk in _chat_events(req):
        yield chunk


@app.post("/chat/stream")
async def chat_stream(req: ChatStreamReq):
    slot = _ChatSlot()
    return _SlotStream(
        _admitted_chat(req, slot),
        slot,
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


# ------------------------------------------------------------ library figures


class LibraryFigureReq(BaseModel):
    id: str = Field(min_length=1, max_length=128, pattern=r"^[\w-]+$")


@app.post("/library/figure")
async def library_figure(req: LibraryFigureReq):
    """One library figure for a chat answer's ![caption](figure:<id>): its
    image, label and printed credit. Go serves it to signed-in users."""
    if not library.enabled():
        return JSONResponse({"code": "not_found"}, status_code=404)
    try:
        shown = await tools.answer_figure(req.id)
    except tools.FigureUnavailable:
        log.warning("library figure %s did not render", req.id, exc_info=True)
        return JSONResponse({"code": "unavailable"}, status_code=503)
    if shown is None:
        return JSONResponse({"code": "not_found"}, status_code=404)
    return shown


# ------------------------------------------------------------------ MCP tools


class ToolsCallActor(BaseModel):
    """An MCP actor: a connection's user, with no conversation, and the
    gateway's signature of the call, which its writes carry to Go."""

    userId: str = Field(min_length=1)
    connectionId: str = Field(min_length=1)
    callId: str = Field(min_length=1)
    callToken: str = Field(min_length=1)


class ToolsCallScope(BaseModel):
    workspaces: list[ChatScopeWorkspace]


class ToolsCallReq(BaseModel):
    actor: ToolsCallActor
    scope: ToolsCallScope
    operations: list[str]
    tool: str
    args: dict[str, Any]
    contractVersion: int
    appUrl: str = Field(min_length=1)
    # A search's session, which its query embedding settles on (D10).
    spendSessionId: str = ""


def _call_refused(status: int, code: str, message: str) -> JSONResponse:
    return JSONResponse({"code": code, "message": message}, status_code=status)


@app.post("/tools/call")
async def tools_call(req: ToolsCallReq):
    """One MCP tool the gateway dispatches here (todo-mcp.md §1, §5 rows
    3–6 and 11–14), with the internal secret and never the client's token.
    The tool runs for the actor's account scope with the operations its token
    grants; each item is checked with the gateway as account chat's are. The
    answer is the result, the images it shows and the workspaces it read; a
    write that failed after it was sent answers 502 write_unknown naming
    where it was to write."""
    if req.contractVersion != contract.VERSION:
        return _call_refused(
            400,
            "contract_mismatch",
            "The gateway and this service disagree on the tool contract.",
        )
    unknown = sorted(set(req.operations) - contract.OPERATIONS)
    if unknown:
        return _call_refused(
            400,
            "contract_mismatch",
            f"Unknown resource operations: {', '.join(unknown)}.",
        )
    definition = mcp.TOOLS.get(req.tool)
    if definition is None:
        return _call_refused(400, "unknown_tool", f"No MCP tool {req.tool} runs here.")
    missing = set(definition["requiredOperations"]) - set(req.operations)
    if missing:
        return _call_refused(
            403, "permission_denied", f"This connection may not call {req.tool}."
        )
    if (problem := mcp.validate(req.tool, req.args)) is not None:
        return _call_refused(422, "invalid_input", problem)
    if definition["usesEmbedding"] and not req.spendSessionId:
        return _call_refused(400, "invalid_input", f"{req.tool} needs a spend session.")
    call = mcp.Call(
        user_id=req.actor.userId,
        connection_id=req.actor.connectionId,
        call_id=req.actor.callId,
        call_token=req.actor.callToken,
        scope=AccountScope(
            req.actor.userId,
            tuple(
                ScopeWorkspace(w.id, w.name, w.canEdit) for w in req.scope.workspaces
            ),
        ),
        operations=frozenset(req.operations),
        app_url=req.appUrl,
    )
    # Hidden from members: read only in the workspaces the user edits.
    hidden_token = store.bind_hidden_readers(
        [w.id for w in req.scope.workspaces if w.canEdit]
    )
    accounting_token = None
    try:
        if req.spendSessionId:
            accounting_token = accounting.bind(req.spendSessionId)
            # The session holds no embedding pin, as an account chat's.
            accounting.unpin_embeddings()
        return await mcp.run(req.tool, req.args, call)
    except mcp.Refused as exc:
        return _call_refused(exc.status, exc.code, str(exc))
    except mcp.WriteUnknown as exc:
        # The write may have landed: the gateway leaves its activity unknown,
        # naming where it was to write, so the workspace's owner sees it
        # (D21). The cause goes to Sentry.
        return JSONResponse(
            {"code": "write_unknown", "message": str(exc), "wrote": exc.aim},
            status_code=502,
            headers=obs.error_headers(exc.__cause__ or exc),
        )
    finally:
        _reset_accounting(accounting_token)
        store.reset_hidden_readers(hidden_token)


# ------------------------------------------------------------------- generate


@app.post("/generate")
async def generate(req: GenerateReq) -> dict[str, Any]:
    """Write a quiz's questions and report what it cost."""
    _take_turn_slot()
    # Its one model call answers provider_busy at once past the call slots too.
    slots_token = limits.bind_call_slots(limits.CallSlotPolicy(wait_s=0))
    # Go says whether the caller may read hidden items: an editor, not a member.
    hidden_token = store.bind_hidden_readers(
        [req.workspaceId] if req.readsHidden else []
    )
    try:
        accounting_token = _bind_accounting(req.spendSessionId)
        try:
            payload = await _generate(req)
            usage = obs.current_usage()
            if usage is not None and not usage.is_empty():
                payload["usage"] = usage.as_dict()
            return payload
        finally:
            _reset_accounting(accounting_token)
    finally:
        store.reset_hidden_readers(hidden_token)
        limits.reset_call_slots(slots_token)
        limits.TURN_SLOTS.release()


async def _generate(req: GenerateReq) -> dict[str, Any]:
    _bind_llm(req)
    model = models.resolve_query_model(
        req.providerSlug,
        req.modelSlug,
        req.configVersion,
        slot=registry.Slot.CHAT,
    )
    topics = req.topics or []
    file_ids = req.fileIds or []
    instruction = generate_prompts.quiz_instruction(
        count=req.count, types=req.types, levels=_cognitive_levels(req)
    )
    scope = workflows.scope_label(topics, req.fileNames or [])
    context, _passages = await workflows.generation_context(
        workspace_id=req.workspaceId,
        file_ids=file_ids or None,
        instruction=instruction,
        scope=scope,
        model=model,
        locale=req.locale,
        instructions=req.instructions,
    )
    raw = await workflows.produce(
        instruction=instruction,
        context=context,
        scope=scope,
        model=model,
        locale=req.locale,
        instructions=req.instructions,
    )

    questions = workflows.normalize_questions(workflows.require_json_list(raw, "quiz"))
    if not questions:
        raise workflows.GenerateEmpty("quiz")
    return {"questions": questions}


# ----------------------------------------------------------------- extraction


class ExtractFile(BaseModel):
    fileId: str = Field(min_length=1)
    name: str
    # A question paper's selected pages, counted from 1; empty for an answer file.
    pages: list[int] = Field(default_factory=list)
    # A PDF, Word or PowerPoint file's pages as the browser drew them, base64 JPEGs in
    # pages' order.
    images: list[str] = Field(default_factory=list)
    # What each page of a PDF is, in pages' order.
    layers: list[Literal["born_digital", "scan", "blank"]] = Field(default_factory=list)


# A drawing's marking image as Go sends it (drawings.go takes these three).
_DRAWING_IMAGE = re.compile(r"^data:image/(webp|jpeg|png);base64,[A-Za-z0-9+/]+=*$")


class GradeItem(BaseModel):
    text: str
    marks: float


# A question image as Go sends it: a JPEG at most 1,568 px on its long side
# (questionfigures.go), well under this.
_FIGURE_MAX = 1_500_000
# A part's figures at most: its question's images and canvases (Go
# questions.GradingTextAndFigures), a paper part's own canvas among them.
_PART_FIGURES_MAX = QUESTION_IMAGES_MAX + QUESTION_CANVASES_MAX
# Images one call may carry: Cloudflare, on the grading route, refuses more.
_CALL_IMAGES_MAX = 32
# A drawn sample answer's picture as Go sends it: Done's (300 KiB) or, once
# publishing redrew a lost one, the server's, at most DRAWN_PICTURE_MAX bytes
# (Epo 2026-12-11), base64 in a data URL.
_SAMPLE_MAX = (DRAWN_PICTURE_MAX + 2) // 3 * 4 + 64


class GradePartReq(BaseModel):
    question: str
    items: list[GradeItem] = Field(min_length=1)
    # A text answer, or a drawing's marking image as a data URL (M1, Epo
    # 2026-11-07); exactly one of the two.
    answer: str = ""
    image: str = Field(default="", max_length=600_000)
    # A drawing part's drawn sample answer image (Q3), sent before the drawing.
    sampleImage: str = Field(default="", max_length=_SAMPLE_MAX)
    # The question's images in the order its text numbers them (Epo 2026-11-23).
    figures: list[Annotated[str, Field(max_length=_FIGURE_MAX)]] = Field(
        default_factory=list, max_length=_PART_FIGURES_MAX
    )

    @model_validator(mode="after")
    def _one_answer(self) -> GradePartReq:
        if bool(self.answer) == bool(self.image):
            raise ValueError("send an answer or an image, not both")
        for name, value in (("image", self.image), ("sampleImage", self.sampleImage)):
            if value and not _DRAWING_IMAGE.match(value):
                raise ValueError(f"{name} must be a WebP, JPEG or PNG data URL")
        if any(not _DRAWING_IMAGE.match(url) for url in self.figures):
            raise ValueError("figures must be WebP, JPEG or PNG data URLs")
        if self.sampleImage and not self.image:
            raise ValueError("a sample image goes only with a drawing")
        return self

    def images(self) -> set[str]:
        """The images the part shows, each once."""
        return {*self.figures, self.image, self.sampleImage} - {""}

    def grading(self) -> dict[str, Any]:
        return {
            "question": self.question,
            "items": [item.model_dump() for item in self.items],
            "answer": self.answer,
            "image": self.image,
            "sample": self.sampleImage,
            "figures": self.figures,
        }


class GradeReq(GradePartReq, LLMPin):
    spendSessionId: str = Field(min_length=1)


class GradeBatchPart(GradePartReq):
    id: str = Field(min_length=1)


class GradeBatchReq(LLMPin):
    # One attempt's parts, at most four and 32 images, an image its parts
    # share sent and counted once (Epo 2026-11-23).
    parts: list[GradeBatchPart] = Field(min_length=1, max_length=4)
    spendSessionId: str = Field(min_length=1)

    @model_validator(mode="after")
    def _fits_a_call(self) -> GradeBatchReq:
        if len({part.id for part in self.parts}) != len(self.parts):
            raise ValueError("part ids must be distinct")
        if len(set().union(*(part.images() for part in self.parts))) > _CALL_IMAGES_MAX:
            raise ValueError(f"a batch carries at most {_CALL_IMAGES_MAX} images")
        return self


@app.post("/grade")
async def grade(req: GradeReq) -> dict[str, Any]:
    """Mark one open answer (todo-study-tracking.md §9): each item's share, a
    comment and a flag. Go computes the marks. Its call waits in the model's line
    as a chat's do; a failure leaves the part unmarked, and nothing retries it."""
    _bind_llm(req)
    slots_token = limits.bind_call_slots(
        limits.CallSlotPolicy(wait_s=limits.CHAT_SLOT_WAIT_S)
    )
    accounting_token = None
    try:
        accounting_token = _bind_accounting(req.spendSessionId)
        part = req.grading()
        return await grading.grade_part(
            part["question"],
            part["items"],
            part["answer"],
            image=part["image"],
            sample=part["sample"],
            figures=part["figures"],
            model=models.resolve_query_model(
                req.providerSlug,
                req.modelSlug,
                req.configVersion,
                slot=registry.Slot.GRADING,
            ),
        )
    finally:
        _reset_accounting(accounting_token)
        limits.reset_call_slots(slots_token)


@app.post("/grade-batch")
async def grade_batch(req: GradeBatchReq) -> dict[str, Any]:
    """Mark up to four parts of one attempt in one call, as an assignment's
    marking does (Epo 2026-11-23): per part id, each item's share, a comment
    and a flag, or an error. A failed call fails the request, leaving them all
    unmarked; nothing retries it."""
    _bind_llm(req)
    slots_token = limits.bind_call_slots(
        limits.CallSlotPolicy(wait_s=limits.CHAT_SLOT_WAIT_S)
    )
    accounting_token = None
    try:
        accounting_token = _bind_accounting(req.spendSessionId)
        graded = await grading.grade_batch(
            [{"id": part.id, **part.grading()} for part in req.parts],
            model=models.resolve_query_model(
                req.providerSlug,
                req.modelSlug,
                req.configVersion,
                slot=registry.Slot.GRADING,
            ),
        )
        return {"parts": graded}
    finally:
        _reset_accounting(accounting_token)
        limits.reset_call_slots(slots_token)


class PaperFile(BaseModel):
    fileId: str = Field(min_length=1)
    name: str


class PaperPart(BaseModel):
    id: str = Field(min_length=1)
    type: Literal[
        "choice",
        "true/false",
        "short",
        "gaps",
        "matching",
        "ordering",
        "open",
        "drawing",
    ]
    # The part as the read call lists it, formatted by Go.
    label: str
    # Grading text and marking items, for open and drawing parts.
    question: str = ""
    items: list[GradeItem] = Field(default_factory=list)
    # The question's images in the order its text numbers them, every canvas
    # among them as set (Epo 2026-11-23).
    figures: list[Annotated[str, Field(max_length=_FIGURE_MAX)]] = Field(
        default_factory=list, max_length=_PART_FIGURES_MAX
    )
    # A canvas part's drawn sample answer image, as /grade's sampleImage.
    sample: str = Field(default="", max_length=_SAMPLE_MAX)

    @model_validator(mode="after")
    def _figures(self) -> PaperPart:
        shown = [*self.figures, *([self.sample] if self.sample else [])]
        if any(not _DRAWING_IMAGE.match(url) for url in shown):
            raise ValueError("figures must be WebP, JPEG or PNG data URLs")
        return self


class PaperReq(LLMPin):
    spendSessionId: str = Field(min_length=1)
    # In the paper's order.
    files: list[PaperFile] = Field(min_length=1)
    parts: list[PaperPart] = Field(min_length=1)
    # Given: no read, only these open and drawing parts graded on these pages.
    pages: dict[str, list[int]] | None = None
    # False under manual marking: the read alone, open parts left to staff.
    grade: bool = True


@app.post("/paper")
async def mark_paper(req: PaperReq) -> dict[str, Any]:
    """Mark an uploaded answer paper (todo-file-submissions.md 5a): each part's
    pages, closed answers as read, and open and drawing grades. A failed read
    fails the request; a failed grading batch leaves only its parts unmarked.
    Calls wait in the model's line as /grade's do, and nothing retries them."""
    _bind_llm(req)
    slots_token = limits.bind_call_slots(
        limits.CallSlotPolicy(wait_s=limits.CHAT_SLOT_WAIT_S)
    )
    accounting_token = None
    try:
        accounting_token = _bind_accounting(req.spendSessionId)
        return await paper.mark(
            [f.model_dump() for f in req.files],
            [
                paper.Part(
                    p.id,
                    p.type,
                    p.label,
                    p.question,
                    [item.model_dump() for item in p.items],
                    p.figures,
                    p.sample,
                )
                for p in req.parts
            ],
            req.pages,
            grade=req.grade,
            model=models.resolve_query_model(
                req.providerSlug,
                req.modelSlug,
                req.configVersion,
                slot=registry.Slot.GRADING,
            ),
        )
    except paper.TooManyPages as exc:
        raise HTTPException(
            422, detail={"code": "too_many_pages", "message": str(exc)}
        ) from exc
    finally:
        _reset_accounting(accounting_token)
        limits.reset_call_slots(slots_token)


class PaperPagesReq(BaseModel):
    # In the paper's order.
    files: list[PaperFile] = Field(min_length=1)
    pages: list[Annotated[int, Field(ge=1)]] = Field(min_length=1, max_length=4)


@app.post("/paper/pages")
async def paper_pages(req: PaperPagesReq) -> dict[str, Any]:
    """Up to four pages of a member's uploaded paper, as /paper renders them,
    for an outside agent marking it (todo-mcp.md §5 row 23). Go admitted the
    read through the attempt's route and names its files; no model is
    called. A PDF page or an image comes back as a data URL, a text or Office
    file as its text; a file that can't be read, or a page past the end, is
    a 422 whose message the agent sees."""
    try:
        pages = await paper.show([f.model_dump() for f in req.files], req.pages)
    except (extraction.ExtractionRefused, paper.TooManyPages) as exc:
        code = getattr(exc, "code", "too_many_pages")
        raise HTTPException(422, detail={"code": code, "message": str(exc)}) from exc
    return {
        "pages": [
            {
                "page": page.number,
                "file_id": page.file_id,
                "file_page": page.file_page,
                **({"text": page.text} if page.text is not None else {}),
                **({"image": page.images[paper.GRADE_EDGE]} if page.images else {}),
            }
            for page in pages
        ]
    }


class ExtractReq(LLMPin):
    workspaceId: str = Field(min_length=1)
    # The run's row in Go's store, which holds the starter's answer after the map.
    runId: str = Field(min_length=1)
    paper: list[ExtractFile] = Field(min_length=1)
    answerFiles: list[ExtractFile]
    spendSessionId: str = Field(min_length=1)


@app.post("/extract")
async def extract(req: ExtractReq, request: Request):
    """Make a quiz (todo-study-tracking.md §8): read the selected pages into
    questions, with the answer files in the first message, as events: ``questions``
    after each copy batch, then ``done`` with the quiz and its report, or
    ``error``. The request is checked first, so a file no longer in the workspace
    is a 400 before the stream starts. The run holds a turn slot from then on
    (provider_busy at once when there is none, as for /generate); its model
    calls wait for a call slot as a chat's do."""
    # Only the workspace's editors make a quiz from files (Go), so the files,
    # hidden from members as they are, are theirs to read.
    hidden_token = store.bind_hidden_readers([req.workspaceId])
    try:
        pages, answers = await extraction.prepare(
            req.workspaceId,
            [f.model_dump() for f in req.paper],
            [f.model_dump() for f in req.answerFiles],
        )
    finally:
        store.reset_hidden_readers(hidden_token)
    # The pages hold their pictures decoded, and a run can wait ten minutes for
    # its starter: the base64 goes now, from here and from the body and its JSON,
    # which Starlette keeps on the request until the stream ends.
    for file in (*req.paper, *req.answerFiles):
        file.images.clear()
    for cached in ("_body", "_json"):
        request.__dict__.pop(cached, None)
    _take_turn_slot()
    slot = _ChatSlot()
    slot.held = True
    return _SlotStream(
        _extract_events(req, pages, answers),
        slot,
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


async def _extract_events(
    req: ExtractReq,
    pages: list[extraction.Page],
    answers: list[extraction.AnswerFile],
):
    _bind_llm(req)
    slots_token = limits.bind_call_slots(
        limits.CallSlotPolicy(wait_s=limits.CHAT_SLOT_WAIT_S)
    )
    hidden_token = store.bind_hidden_readers([req.workspaceId])
    # The run's OpenRouter calls take the extraction slot's route.
    route_token = elitellm.bind_route_slot(registry.Slot.EXTRACTION.value)
    accounting_token = None
    try:
        accounting_token = _bind_accounting(req.spendSessionId)
        model = models.resolve_query_model(
            req.providerSlug,
            req.modelSlug,
            req.configVersion,
            slot=registry.Slot.EXTRACTION,
        )
        async for event in extraction.run(
            pages,
            answers,
            model=model,
            validate=extraction.gateway_validate,
            confirm=functools.partial(extraction.starter_confirm, req.runId),
        ):
            yield _sse(event)
    except extraction.ConfirmExpired:
        yield _sse(
            {
                "type": "error",
                "code": "confirm_expired",
                "message": "Nobody confirmed the questions in time.",
            }
        )
    except elitellm.ProviderBusy:
        yield _sse(
            {
                "type": "error",
                "code": models.BUSY_ERROR_CODE,
                "message": models.BUSY_ERROR,
            }
        )
    except Exception:
        log.exception("extraction failed")
        yield _sse(
            {
                "type": "error",
                "code": "extraction_failed",
                "message": "Reading the questions failed.",
            }
        )
    finally:
        elitellm.reset_route_slot(route_token)
        store.reset_hidden_readers(hidden_token)
        _reset_accounting(accounting_token)
        limits.reset_call_slots(slots_token)
