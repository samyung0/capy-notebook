"""A chat turn's PDF pages, drawn in the user's browser: the request on the turn's
stream, the page back through /chat/page, and a call no page comes for."""

from __future__ import annotations

import asyncio
import base64
import json

import pytest

from pipeline.retrieval import browser_pages, capture, contract
from pipeline.retrieval.browser_pages import BrowserPages
from pipeline.retrieve import service


@pytest.fixture(autouse=True)
def stored_pdf(monkeypatch):
    async def source(*_args):
        return {"kind": "pdf", "name": "bio.pdf", "parse_mode": "fast"}

    monkeypatch.setattr(capture.store, "file_page_source", source)


async def test_a_turn_asks_its_stream_for_a_page_and_gets_it_as_it_came(monkeypatch):
    seen = []

    async def _agent(*, ctx, **_kwargs):
        yield {"type": "phase", "phase": "planning"}
        draw = lambda *args: ctx.pages.draw("c1", *args)
        seen.append(
            await capture.chat_image("ws_1", "f_1", 3, [0, 0, 500, 500], 1568, draw)
        )
        yield {"type": "done"}

    monkeypatch.setattr(service, "run_agent", _agent)
    monkeypatch.setattr(service.accounting, "bind", lambda _session: None)
    monkeypatch.setattr(service.models, "resolve_query_model", lambda *_a: None)
    req = service.ChatStreamReq(
        providerSlug="deepseek",
        modelSlug="deepseek-v4-flash",
        configVersion=1,
        userId="u_1",
        thinking="high",
        query="q",
        workspaceId="ws_1",
        contractVersion=contract.VERSION,
        operations=[],
        assistantMessageId="m_page",
        spendSessionId="cr_1",
        role="editor",
    )
    answer = service.ChatPageReq(
        assistantMessageId="m_page",
        callId="c1",
        jpeg=base64.b64encode(b"as it came").decode(),
        width=1568,
        height=900,
    )
    sent = []
    async for chunk in service._chat_events(req):
        event = json.loads(chunk.removeprefix("data: "))
        sent.append(event)
        if event["type"] == "page_request":
            assert await service.chat_page(answer) == {"taken": True}
    assert [event["type"] for event in sent] == ["phase", "page_request", "done"]
    assert sent[1] == {
        "type": "page_request",
        "callId": "c1",
        "fileId": "f_1",
        "page": 3,
        "bbox": [0, 0, 500, 500],
        "edge": 1568,
    }
    assert seen == [(b"as it came", [0.0, 0.0, 500.0, 500.0], (1568, 900))]
    # A second tab's answer, after the turn.
    assert (await service.chat_page(answer)).status_code == 404


async def test_after_a_wait_no_page_came_for_the_next_are_short_until_one_comes(
    monkeypatch,
):
    monkeypatch.setattr(browser_pages, "WAIT_S", 0.01)
    monkeypatch.setattr(browser_pages, "AGAIN_S", 0.02)
    waits = []
    wait = asyncio.wait

    async def timed(tasks, *, timeout, **kwargs):
        waits.append(timeout)
        return await wait(tasks, timeout=timeout, **kwargs)

    monkeypatch.setattr(browser_pages.asyncio, "wait", timed)
    drawn = (b"jpeg", (1568, 900))

    def send(event):
        if event["callId"] == "c3":
            pages.answer("c3", drawn)

    pages = BrowserPages(send, asyncio.Event())
    for call in ("c1", "c2"):
        with pytest.raises(capture.CaptureUnavailable):
            await pages.draw(call, "f_1", 3, None, 1568)
    assert await pages.draw("c3", "f_1", 3, None, 1568) == drawn
    with pytest.raises(capture.CaptureUnavailable):
        await pages.draw("c4", "f_1", 3, None, 1568)
    assert waits == [0.01, 0.02, 0.02, 0.01]


@pytest.mark.parametrize("ending", ["no answer", "not drawn", "too large", "stopped"])
async def test_a_call_no_page_comes_for_is_refused(monkeypatch, ending):
    monkeypatch.setattr(browser_pages, "WAIT_S", 0.01 if ending == "no answer" else 20)
    left = asyncio.Event()

    def send(event):
        if ending == "not drawn":
            pages.answer(event["callId"], None)
        elif ending == "too large":
            pages.answer(event["callId"], (b"jpeg", (4000, 3000)))
        elif ending == "stopped":
            left.set()

    pages = BrowserPages(send, left)
    with pytest.raises(capture.CaptureUnavailable) as refused:
        await asyncio.wait_for(pages.draw("c1", "f_1", 3, None, 1568), 5)
    assert str(refused.value) == capture.NOT_DRAWN
    assert pages.answer("c1", None) is False
