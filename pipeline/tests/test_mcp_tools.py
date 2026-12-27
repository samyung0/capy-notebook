"""The MCP reads the retrieval service runs (todo-mcp.md §1, §5 rows 3–6):
POST /tools/call's checks, its MCP actor, and each tool's result. The gateway
routes are faked here; the Go suite runs them for real. The writes are in
test_mcp_writes.py."""

from __future__ import annotations

import base64
import json
from typing import Any

import pytest
from fastapi.testclient import TestClient

from pipeline.retrieval import accounting, capture, contract, mcp, store
from pipeline.retrieval.search import Passage
from pipeline.retrieve import service

SECRET = "s" * 32
HEADERS = {"X-Pipeline-Secret": SECRET}
APP = "https://app.example"


def _call(tool: str, args: dict[str, Any], **over: Any) -> dict[str, Any]:
    return {
        "actor": {
            "userId": "u_1",
            "connectionId": "mc_1",
            "callId": "mcall_1",
            "callToken": "1800000000.signed",
        },
        "scope": {
            "workspaces": [
                {"id": "ws_1", "name": "Biology", "canEdit": True},
                {"id": "ws_2", "name": "Shared", "canEdit": False},
            ]
        },
        "operations": ["source.read", "material.read"],
        "tool": tool,
        "args": args,
        "contractVersion": contract.VERSION,
        "appUrl": APP,
        **over,
    }


def _row(kind: str, rid: str, ws: str = "ws_1", **extra: Any) -> dict[str, Any]:
    return {
        "kind": kind,
        "id": rid,
        "workspaceId": ws,
        "workspaceName": {"ws_1": "Biology", "ws_2": "Shared"}.get(ws, ""),
        "canRead": True,
        "canEdit": ws == "ws_1",
        **extra,
    }


class Gateway:
    """The gateway's account-scope routes: access rows by (kind, id), and
    inspect answers by item id (a list pages them by start)."""

    def __init__(
        self, rows: list[dict[str, Any]], inspect: dict[str, Any] | None = None
    ):
        self.rows = {(r["kind"], r["id"]): r for r in rows}
        self.inspect = inspect or {}
        self.posts: list[tuple[str, dict[str, Any]]] = []
        self.hidden: list[list[str]] = []

    async def __call__(self, path: str, payload: dict[str, Any]) -> dict[str, Any]:
        self.posts.append((path, payload))
        self.hidden.append(store.hidden_readers())
        if path == "/api/internal/documents/access":
            return {
                "items": [
                    self.rows.get(
                        (i["kind"], i["id"]), {**i, "canRead": False, "canEdit": False}
                    )
                    for i in payload["items"]
                ]
            }
        answer = self.inspect[payload["target"]["id"]]
        if isinstance(answer, list):
            return answer[payload.get("start", 0) // 2]
        return answer


@pytest.fixture
def http(monkeypatch):
    monkeypatch.setattr(service.cfg, "pipeline_secret", SECRET)
    monkeypatch.setattr(service.cfg, "gateway_url", "http://gateway")
    return TestClient(service.app)  # no lifespan: no database


def _gateway(monkeypatch, gateway: Gateway) -> Gateway:
    monkeypatch.setattr(mcp, "_gateway", gateway)
    return gateway


ADA = {"id": "u_1", "name": "Ada"}
BEN = {"id": "u_2", "name": "Ben"}


@pytest.fixture(autouse=True)
def authors(monkeypatch):
    """Who wrote each item (§8): the caller, u_1, wrote m_1; u_2 the rest."""

    async def item_authors(file_ids, material_ids):
        return {rid: ADA if rid == "m_1" else BEN for rid in [*file_ids, *material_ids]}

    monkeypatch.setattr(store, "item_authors", item_authors)


@pytest.fixture(autouse=True)
def parents(monkeypatch):
    """The note each embedded quiz or set is in: none unless a test adds one."""
    held: dict[str, dict[str, str]] = {}

    async def embedded_parents(ids):
        return {rid: held[rid] for rid in ids if rid in held}

    monkeypatch.setattr(store, "embedded_parents", embedded_parents)
    return held


# ------------------------------------------------------------------- checks


def test_the_route_is_the_gateways_and_checks_contract_operations_and_args(http):
    assert (
        http.post("/tools/call", json=_call("fetch", {"id": "m_1"})).status_code == 401
    )

    def post(body: dict[str, Any]):
        answer = http.post("/tools/call", json=body, headers=HEADERS)
        return answer.status_code, answer.json()

    assert post(_call("fetch", {"id": "m_1"}, contractVersion=1)) == (
        400,
        {
            "code": "contract_mismatch",
            "message": "The gateway and this service disagree on the tool contract.",
        },
    )
    assert post(_call("fetch", {"id": "m_1"}, operations=["x.y"]))[0] == 400
    # A Go tool, or a chat definition's own name, does not run here.
    assert post(_call("list_files", {}))[1]["code"] == "unknown_tool"
    assert post(_call("read_document", {"target": {}}))[1]["code"] == "unknown_tool"
    # A token without capy:read grants no read.
    assert post(_call("fetch", {"id": "m_1"}, operations=[])) == (
        403,
        {"code": "permission_denied", "message": "This connection may not call fetch."},
    )
    status, body = post(
        _call("view_pages", {"file_id": "f_1", "pages": [1, 2, 3, 4, 5]})
    )
    assert status == 422 and body["code"] == "invalid_input"
    assert "pages" in body["message"]
    assert post(_call("fetch", {"id": "m_1", "target": "x"}))[0] == 422
    # A search's embedding settles on the session Go opened for it (D10).
    assert post(_call("search", {"query": "cells"}))[1]["message"] == (
        "search needs a spend session."
    )


def test_every_pipeline_tool_on_mcp_has_its_handler():
    assert set(mcp.TOOLS) == {
        "search",
        "fetch",
        "view_pages",
        "create_note",
        "save_questions",
        "save_flashcards",
        "edit_document",
    }
    assert mcp.TOOLS["fetch"]["name"] == "read_document"
    assert mcp.TOOLS["create_note"]["name"] == "create_material"


# -------------------------------------------------------------------- fetch


NOTE = {
    "format": "plate",
    "materialKind": "note",
    "title": "Cells",
    "blocks": [
        {"id": "b1", "type": "h1", "text": "Cells"},
        {
            "id": "b2",
            "type": "chart",
            "text": "",
            "properties": {
                "block": '{"type":"chart","kind":"bar"}',
                "caption": "Sizes",
            },
        },
        {
            "id": "b3",
            "type": "embed",
            "text": "",
            "properties": {"refKind": "quiz", "materialId": "m_quiz"},
        },
        {
            "id": "b4",
            "type": "img",
            "text": "",
            "properties": {
                "media": "true",
                "assetId": "ea_1",
                "name": "cell.png",
                "caption": "A cell",
                "width": "50%",
            },
        },
        {
            "id": "b5",
            "type": "column_group",
            "text": "Left Right",
            "images": [
                {"id": "b5_i1", "type": "img", "assetId": "ea_2", "name": "left.png"},
                {
                    "id": "b5_i2",
                    "type": "audio",
                    "assetId": "ea_3",
                    "name": "right.mp3",
                    "caption": "Right",
                },
            ],
        },
    ],
    "total": 5,
    "nextStart": None,
}


def test_fetch_reads_a_note_for_the_mcp_actor(http, monkeypatch):
    gateway = _gateway(
        monkeypatch,
        Gateway([_row("material", "m_1", materialKind="note")], {"m_1": NOTE}),
    )
    answer = http.post(
        "/tools/call", json=_call("fetch", {"id": "m_1"}), headers=HEADERS
    )
    assert answer.status_code == 200
    assert answer.json() == {
        "result": {
            "id": "m_1",
            "title": "Cells",
            "url": f"{APP}/materials/m_1",
            "kind": "note",
            "text": "[b1] (h1) Cells\n"
            "[b2] (chart) \n"
            '    block: {"type":"chart","kind":"bar"}\n'
            "    caption: Sizes\n"
            "[b3] (embed) \n"
            "    embedded quiz id=m_quiz: fetch reads it\n"
            '[b4] (img) ![A cell](asset:ea_1 "small")\n'
            "[b5] (column_group) Left Right\n"
            "    [b5_i1] (img) ![](asset:ea_2)\n"
            "    [b5_i2] (audio) ![Right](asset:ea_3)",
            "metadata": {
                "format": "blocks",
                "blocks": 5,
                "workspace_id": "ws_1",
                "workspace_name": "Biology",
                "can_edit": True,
                "by_you": True,
                "author": ADA,
            },
        },
        "images": [],
        "reads": [{"workspaceId": "ws_1", "itemKind": "material", "itemId": "m_1"}],
    }
    # The actor is the connection's user, read through the account routes,
    # reading hidden items only where they edit.
    (access_path, access), (inspect_path, inspect) = gateway.posts
    assert (access_path, inspect_path) == (
        "/api/internal/documents/access",
        "/api/internal/documents/inspect",
    )
    assert access == {
        "actorUserId": "u_1",
        "items": [
            {"kind": "source_file", "id": "m_1"},
            {"kind": "material", "id": "m_1"},
        ],
    }
    assert inspect == {
        "scope": "account",
        "userId": "u_1",
        "target": {"kind": "material", "id": "m_1"},
        "start": 0,
        "count": 200,
        "assets": True,
    }
    assert gateway.hidden == [["ws_1"], ["ws_1"]]


def test_fetch_refuses_what_the_user_cannot_open(http, monkeypatch):
    _gateway(monkeypatch, Gateway([]))
    answer = http.post(
        "/tools/call", json=_call("fetch", {"id": "m_x"}), headers=HEADERS
    )
    assert answer.status_code == 404
    assert answer.json() == {
        "code": "unavailable_target",
        "message": "not found or not allowed",
    }


def _question(qid: str, answer: str | None) -> dict[str, Any]:
    question: dict[str, Any] = {
        "id": qid,
        "stem": [{"type": "text", "text": "Q " + qid}],
    }
    if answer is not None:
        question["answer"] = answer
    return question


async def test_fetch_gives_a_quizs_questions_as_the_route_has_them_paged(monkeypatch):
    # The route strips keys for a user who may not edit the quiz; fetch passes
    # its questions on whole, a page at a time by cursor.
    pages = [
        {
            "title": "Quiz",
            "blocks": [
                {
                    "id": "quiz",
                    "type": "quiz",
                    "children": [
                        {
                            "id": "q1",
                            "type": "quiz_question",
                            "text": json.dumps(_question("q1", None)),
                        },
                        {
                            "id": "q2",
                            "type": "quiz_question",
                            "text": json.dumps(_question("q2", None)),
                        },
                    ],
                }
            ],
            "nextStart": 2,
        },
        {
            "title": "Quiz",
            "blocks": [
                {
                    "id": "q",
                    "type": "quiz",
                    "children": [
                        {
                            "id": "q3",
                            "type": "quiz_question",
                            "text": json.dumps(_question("q3", None)),
                        }
                    ],
                }
            ],
            "nextStart": None,
        },
    ]
    _gateway(
        monkeypatch,
        Gateway(
            [_row("material", "m_q", ws="ws_2", materialKind="quiz")], {"m_q": pages}
        ),
    )
    monkeypatch.setattr(
        mcp, "TEXT_BUDGET", 2 * mcp._cost(mcp._compact(_question("q1", None)))
    )
    c = _mcp_call()
    first = await mcp._fetch({"id": "m_q"}, c)
    assert json.loads(first["text"]) == [_question("q1", None)]
    # Another member wrote it: the client is told so (§8).
    assert first["metadata"] == {
        "format": "questions",
        "count": 3,
        "workspace_id": "ws_2",
        "workspace_name": "Shared",
        "can_edit": False,
        "by_you": False,
        "author": BEN,
    }
    rest = await mcp._fetch({"id": "m_q", "cursor": first["next_cursor"]}, _mcp_call())
    assert [q["id"] for q in json.loads(rest["text"])] == ["q2"]
    last = await mcp._fetch({"id": "m_q", "cursor": rest["next_cursor"]}, _mcp_call())
    assert [q["id"] for q in json.loads(last["text"])] == ["q3"]
    assert "next_cursor" not in last
    with pytest.raises(mcp.Refused, match="past the quiz's end"):
        await mcp._fetch({"id": "m_q", "cursor": "3"}, _mcp_call())


async def test_fetch_gives_a_sets_cards(monkeypatch):
    card = {
        "id": "c1",
        "type": "flashcard",
        "backImage": "ea_back",
        "film": "f_front",
        "text": json.dumps({"front": "Cell", "back": "Unit"}),
    }
    _gateway(
        monkeypatch,
        Gateway(
            [_row("material", "m_s", materialKind="flashcards")],
            {
                "m_s": {
                    "title": "Set",
                    "blocks": [{"id": "s", "type": "flashcards", "children": [card]}],
                }
            },
        ),
    )
    out = await mcp._fetch({"id": "m_s"}, _mcp_call())
    # Each face's picture and film ids.
    assert json.loads(out["text"]) == [
        {
            "id": "c1",
            "front": "Cell",
            "back": "Unit",
            "backImage": "ea_back",
            "film": "f_front",
        }
    ]
    assert out["kind"] == "flashcards" and out["metadata"]["format"] == "cards"


def test_an_embedded_sets_fetch_goes_by_its_note(http, monkeypatch, parents):
    """A set embedded in a note is stored under a UUID the app never shows, so
    MCP names it by its note and says which note holds it (2026-12-03)."""
    card = {
        "id": "c1",
        "type": "flashcard",
        "text": json.dumps({"front": "Cell", "back": "Unit"}),
    }
    _gateway(
        monkeypatch,
        Gateway(
            [_row("material", "m_s", materialKind="flashcards")],
            {
                "m_s": {
                    "title": "5c389291-ae0e-411d-981f-093a381683a4",
                    "blocks": [{"id": "s", "type": "flashcards", "children": [card]}],
                }
            },
        ),
    )
    parents["m_s"] = {"id": "m_note", "title": "Cell notes"}
    answer = http.post(
        "/tools/call", json=_call("fetch", {"id": "m_s"}), headers=HEADERS
    )
    result = answer.json()["result"]
    assert result["title"] == "Flashcards in Cell notes"
    assert result["metadata"]["embedded_in"] == {"id": "m_note", "title": "Cell notes"}


async def test_fetch_cuts_a_block_or_question_alone_over_a_page(monkeypatch):
    # Review finding 6: one block or question over a page comes back cut and
    # marked, and the read goes on, rather than the whole read refused.
    table = {"id": "b1", "type": "table", "text": '"cell" ' * 200}
    question = _question("q1", '"key" ' * 200)
    quiz = {
        "title": "Quiz",
        "blocks": [
            {
                "id": "quiz",
                "type": "quiz",
                "children": [
                    {"id": "q1", "type": "quiz_question", "text": json.dumps(question)}
                ],
            }
        ],
        "nextStart": None,
    }
    note = {"title": "N", "blocks": [table], "total": 2, "nextStart": 1}
    _gateway(
        monkeypatch,
        Gateway(
            [
                _row("material", "m_1", materialKind="note"),
                _row("material", "m_q", materialKind="quiz"),
            ],
            {"m_1": note, "m_q": quiz},
        ),
    )
    monkeypatch.setattr(mcp, "TEXT_BUDGET", 400)
    out = await mcp._fetch({"id": "m_1"}, _mcp_call())
    assert out["text"].startswith('[b1] (table) "cell" ') and out["text"].endswith(
        mcp.CUT
    )
    assert mcp._cost(out["text"]) <= 400 and out["next_cursor"] == "1"
    out = await mcp._fetch({"id": "m_q"}, _mcp_call())
    [stub] = json.loads(out["text"])
    assert stub["id"] == "q1" and stub["cut"] is True
    assert mcp._compact(question).startswith(stub["json"])
    assert mcp._cost(out["text"]) <= 400
    # Epo 2026-12-15: block_id with the question's id reads it whole.
    text, cursor = "", None
    while True:
        args = {"id": "m_q", "block_id": "q1"} | ({"cursor": cursor} if cursor else {})
        out = await mcp._fetch(args, _mcp_call())
        assert mcp._cost(out["text"]) <= 400
        assert out["metadata"]["format"] == "questions"
        text += out["text"]
        cursor = out.get("next_cursor")
        if not cursor:
            break
    assert json.loads(text) == question
    with pytest.raises(mcp.Refused, match="no question q9"):
        await mcp._fetch({"id": "m_q", "block_id": "q9"}, _mcp_call())


async def test_fetch_reads_one_block_whole_by_block_id(monkeypatch):
    # Epo 2026-12-05: a table view past FIGURE_JSON_CHARS is summed up in a
    # note's read, pointing at block_id, which reads that block alone with its
    # JSON whole, a page at a time; a block gone or changed between pages is
    # refused.
    rows = [{"id": f"r{i}", "name": f"Topic {i}"} for i in range(200)]
    block = {
        "title": "Reading",
        "columns": [{"id": "name", "name": "Name", "kind": "title"}],
        "rows": rows,
        "views": [],
    }
    table = {
        "id": "tv",
        "type": "table_view",
        "text": "",
        "properties": {"block": json.dumps(block)},
    }
    paragraph = {"id": "p1", "type": "p", "text": "Intro"}
    pages = [
        {"title": "N", "blocks": [paragraph, paragraph], "total": 3, "nextStart": 2},
        {"title": "N", "blocks": [table], "total": 3, "nextStart": None},
    ]
    _gateway(
        monkeypatch,
        Gateway(
            [
                _row("material", "m_1", materialKind="note"),
                _row("material", "m_q", materialKind="quiz"),
            ],
            {"m_1": pages},
        ),
    )
    out = await mcp._fetch({"id": "m_1", "cursor": "2"}, _mcp_call())
    assert out["text"].endswith(
        "characters of JSON); 200 rows, 1 columns, 0 views; "
        "fetch with this block_id reads it whole"
    )
    monkeypatch.setattr(mcp, "TEXT_BUDGET", 3000)
    text, cursor = "", None
    while True:
        args = {"id": "m_1", "block_id": "tv"} | ({"cursor": cursor} if cursor else {})
        out = await mcp._fetch(args, _mcp_call())
        assert mcp._cost(out["text"]) <= 3000
        assert out["metadata"]["block_id"] == "tv"
        text += out["text"]
        cursor = out.get("next_cursor")
        if not cursor:
            break
    assert text == f"[tv] (table_view) \n    block: {mcp._compact(block)}"
    with pytest.raises(mcp.Refused, match="no top-level block b9"):
        await mcp._fetch({"id": "m_1", "block_id": "b9"}, _mcp_call())
    # A page after someone changed the block is refused, not joined.
    first = await mcp._fetch({"id": "m_1", "block_id": "tv"}, _mcp_call())
    rows[3]["name"] = "Topic three, renamed"
    table["properties"]["block"] = json.dumps(block)
    with pytest.raises(mcp.Refused, match="changed since the last page"):
        await mcp._fetch(
            {"id": "m_1", "block_id": "tv", "cursor": first["next_cursor"]},
            _mcp_call(),
        )


def _passage_row(idx: int, text: str, page: int) -> dict[str, Any]:
    return {
        "chunk_idx": idx,
        "text": text,
        "page_start": page,
        "page_end": page,
        "section_path": "Intro",
        "file_name": "cells.pdf",
    }


async def test_fetch_reads_a_files_passages_by_cursor(monkeypatch):
    rows = [
        _passage_row(
            0, "Cells are units. The membrane holds the cytoplasm in place.", 1
        ),
        _passage_row(
            1, "The membrane holds the cytoplasm in place. Nuclei hold DNA.", 2
        ),
        _passage_row(2, "Ribosomes make proteins.", 3),
    ]
    asked: list[tuple[Any, int]] = []

    async def read_file_range(*, workspace_id, file_id, start, count):
        asked.append((workspace_id, start))
        return [r for r in rows if r["chunk_idx"] >= start][:count]

    monkeypatch.setattr(store, "read_file_range", read_file_range)
    two = mcp._cost(mcp._passage(rows[0], "")) + mcp._cost(
        mcp._passage(rows[1], rows[0]["text"])
    )
    monkeypatch.setattr(mcp, "TEXT_BUDGET", two)
    _gateway(monkeypatch, Gateway([_row("source_file", "f_1", ws="", format="pdf")]))
    c = _mcp_call()
    first = await mcp._fetch({"id": "f_1"}, c)
    assert first["text"].startswith("[passage 0 · page 1 · Intro]\nCells are")
    assert first["url"] == f"{APP}/files/f_1" and first["title"] == "cells.pdf"
    assert first["next_cursor"] == "2"
    # The second passage leaves out the words it carries over from the first.
    assert first["text"].endswith("[passage 1 · page 2 · Intro]\nNuclei hold DNA.")
    rest = await mcp._fetch({"id": "f_1", "cursor": "2"}, c)
    assert rest["text"] == "[passage 2 · page 3 · Intro]\nRibosomes make proteins."
    assert "next_cursor" not in rest
    # A file outside workspaces is read with no workspace and logs no read.
    assert asked == [(None, 0), (None, 2)] and c.reads == []
    with pytest.raises(mcp.Refused, match="past the file's end"):
        await mcp._fetch({"id": "f_1", "cursor": "9"}, c)


# ------------------------------------------------------------------- search


def _hit(
    file_id: str, kind: str, idx: int, rerank_score: float | None = None
) -> Passage:
    return Passage(
        chunk_id=f"c_{file_id}",
        file_id=file_id,
        file_name=file_id + " name",
        chunk_idx=idx,
        section_path="Intro",
        text="Cells divide.",
        page_start=4 if kind == "file" else None,
        page_end=5 if kind == "file" else None,
        kind=kind,
        rerank_score=rerank_score,
    )


def test_search_runs_on_the_session_go_opened_and_flags_unindexed_edits(
    http, monkeypatch
):
    seen: dict[str, Any] = {}

    async def search_account(*, user_id, workspace_ids, query, file_ids):
        state = accounting.current()
        seen.update(
            user=user_id,
            workspaces=workspace_ids,
            query=query,
            file_ids=file_ids,
            session=state.session_id,
            pinned=state.embedding_pinned,
        )
        return [
            _hit("f_1", "file", 7, rerank_score=0.8765),
            _hit("m_1", "material", 0),
            _hit("f_gone", "file", 0),
        ]

    async def item_places(file_ids, material_ids):
        place = {
            "workspace_id": "ws_1",
            "owner_id": "u_1",
            "topic_id": "t_1",
            "topic_name": "Cells",
        }
        return {"f_1": {**place, "file_kind": "pdf"}, "m_1": place}

    async def unindexed_items(file_ids, material_ids):
        seen["flag"] = (file_ids, material_ids)
        return {"m_1"}

    monkeypatch.setattr(mcp, "search_account", search_account)
    monkeypatch.setattr(store, "item_places", item_places)
    monkeypatch.setattr(store, "unindexed_items", unindexed_items)
    _gateway(
        monkeypatch, Gateway([_row("source_file", "f_1"), _row("material", "m_1")])
    )
    body = _call(
        "search",
        {"query": " cells ", "file_ids": ["f_1", "m_1"]},
        spendSessionId="cr_1",
    )
    answer = http.post("/tools/call", json=body, headers=HEADERS)
    assert answer.status_code == 200
    assert seen == {
        "user": "u_1",
        "workspaces": ["ws_1", "ws_2"],
        "query": "cells",
        "file_ids": ["f_1", "m_1"],
        "session": "cr_1",
        "pinned": False,
        "flag": (["f_1"], ["m_1"]),
    }
    place = {
        "workspace_id": "ws_1",
        "workspace_name": "Biology",
        "topic_id": "t_1",
        "topic_name": "Cells",
    }
    assert answer.json() == {
        "result": {
            "results": [
                {
                    "id": "f_1",
                    "title": "f_1 name",
                    "url": f"{APP}/files/f_1",
                    "kind": "file",
                    "text": "Cells divide.",
                    **place,
                    "section": "Intro",
                    "pages": [4, 5],
                    "score": 0.88,
                    "cursor": "7",
                    "by_you": False,
                    "author": BEN,
                },
                {
                    "id": "m_1",
                    "title": "m_1 name",
                    "url": f"{APP}/materials/m_1",
                    "kind": "note",
                    "text": "Cells divide.",
                    **place,
                    "section": "Intro",
                    "has_unindexed_edits": True,
                    "by_you": True,
                    "author": ADA,
                },
            ]
        },
        "images": [],
        "reads": [{"workspaceId": "ws_1", "itemKind": "", "itemId": ""}],
    }


async def test_search_refuses_an_id_the_user_cannot_open(monkeypatch):
    _gateway(monkeypatch, Gateway([_row("source_file", "f_1")]))
    with pytest.raises(mcp.Refused, match='not found or not allowed: "f_x"'):
        await mcp._search({"query": "cells", "file_ids": ["f_1", "f_x"]}, _mcp_call())


# --------------------------------------------------------------- view_pages


def _sources(monkeypatch, row: dict[str, Any]) -> list[tuple[Any, int]]:
    rendered: list[tuple[Any, int]] = []

    async def file_page_source(workspace_id, file_id):
        return row

    async def render_image(workspace_id, file_id, page, bbox, max_edge):
        if page > 1:
            raise ValueError("an image has one page")
        rendered.append((workspace_id, page))
        return b"jpeg", [0, 0, 1000, 1000], (800, 1000)

    monkeypatch.setattr(store, "file_page_source", file_page_source)
    monkeypatch.setattr(capture, "render_image", render_image)
    return rendered


async def test_view_pages_shows_an_uploaded_image(monkeypatch):
    rendered = _sources(monkeypatch, {"kind": "image", "name": "cells.png"})
    _gateway(monkeypatch, Gateway([_row("source_file", "f_1", ws="ws_2")]))
    c = _mcp_call()
    out = await mcp._view_pages({"file_id": "f_1", "pages": [1]}, c)
    assert out == {
        "id": "f_1",
        "title": "cells.png",
        "url": f"{APP}/files/f_1",
        "kind": "image",
        "pages": [{"page": 1, "width": 800, "height": 1000}],
    }
    assert rendered == [("ws_2", 1)]
    assert [base64.b64decode(i["data"]) for i in c.images] == [b"jpeg"]
    assert {i["mimeType"] for i in c.images} == {"image/jpeg"}
    # The read names the page viewed, for the owner's activity.
    assert c.reads == [
        {"workspaceId": "ws_2", "itemKind": "file", "itemId": "f_1", "pages": [1]}
    ]
    with pytest.raises(mcp.Refused, match="page 2: an image has one page"):
        await mcp._view_pages({"file_id": "f_1", "pages": [2]}, _mcp_call())


@pytest.mark.parametrize(
    ("kind", "name"),
    [("pdf", "cells.pdf"), ("slides", "deck.pptx"), ("sheet", "marks.csv")],
)
async def test_view_pages_sends_any_other_file_to_a_download(monkeypatch, kind, name):
    """No PDF or Office file is drawn on the server (Epo 2026-12-23)."""
    rendered = _sources(monkeypatch, {"kind": kind, "name": name})
    _gateway(monkeypatch, Gateway([_row("source_file", "f_1")]))
    with pytest.raises(mcp.Refused, match="with download_file") as refused:
        await mcp._view_pages({"file_id": "f_1", "pages": [1]}, _mcp_call())
    assert refused.value.code == "unsupported_format" and rendered == []


def _mcp_call() -> mcp.Call:
    from pipeline.retrieval.scope import AccountScope, ScopeWorkspace

    return mcp.Call(
        user_id="u_1",
        connection_id="mc_1",
        call_id="mcall_1",
        call_token="1800000000.signed",
        scope=AccountScope(
            "u_1",
            (
                ScopeWorkspace("ws_1", "Biology", True),
                ScopeWorkspace("ws_2", "Shared", False),
            ),
        ),
        operations=frozenset({"source.read", "material.read"}),
        app_url=APP,
    )


# ----------------------------------------------------------- save_questions


async def test_save_questions_refusal_names_parts_as_sent(monkeypatch):
    """Capy gives added questions and parts ids of its own; a refusal naming
    one names it as the call sent it, with where it sits."""

    async def refuse(path: str, payload: dict[str, Any]) -> dict[str, Any]:
        part = payload["questions"][1]["parts"][0]["id"]
        raise mcp.Refused(
            f"invalid question: part {part}: a boolean answer has no markscheme"
        )

    monkeypatch.setattr(mcp, "_write", refuse)
    question = {
        "id": "x",
        "stem": [],
        "parts": [{"id": "a", "blocks": [], "answer": {"type": "boolean"}}],
    }
    with pytest.raises(mcp.Refused) as refused:
        await mcp._save_questions(
            {"workspace_id": "ws_1", "title": "Q", "questions": [question, question]},
            _mcp_call(),
        )
    assert str(refused.value) == (
        'invalid question: part "a" (questions[1].parts[0]): '
        "a boolean answer has no markscheme"
    )


async def test_save_questions_refusal_names_questions_as_sent(monkeypatch):
    """A refusal about a whole added question names it by where it sits."""

    async def refuse(path: str, payload: dict[str, Any]) -> dict[str, Any]:
        question = payload["questions"][1]["id"]
        raise mcp.Refused(f"question {question}: a question's parts: at most 7")

    monkeypatch.setattr(mcp, "_write", refuse)
    question = {"stem": [], "parts": [{"id": "a", "blocks": []}]}
    with pytest.raises(mcp.Refused) as refused:
        await mcp._save_questions(
            {"workspace_id": "ws_1", "title": "Q", "questions": [question, question]},
            _mcp_call(),
        )
    assert str(refused.value) == "questions[1]: a question's parts: at most 7"
