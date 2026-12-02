"""The MCP reads the retrieval service runs (todo-mcp.md §1, §5 rows 3–6):
POST /tools/call's checks, its MCP actor, and each tool's result. The gateway
routes are faked here; the Go suite runs them for real. The writes are in
test_mcp_writes.py."""

from __future__ import annotations

import base64
import io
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
        "inspect_office_document",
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
            },
        },
        {
            "id": "b5",
            "type": "column_group",
            "text": "Left Right",
            "images": [
                {"id": "b5_i1", "assetId": "ea_2", "name": "left.png"},
                {
                    "id": "b5_i2",
                    "assetId": "ea_3",
                    "name": "right.png",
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
            "[b4] (img) ![cell.png](asset:ea_1)\n"
            "    caption: A cell\n"
            "[b5] (column_group) Left Right\n"
            "    [b5_i1] (img) ![left.png](asset:ea_2)\n"
            "    [b5_i2] (img) ![right.png](asset:ea_3)\n"
            "        caption: Right",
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
    assert json.loads(out["text"]) == [{"id": "c1", "front": "Cell", "back": "Unit"}]
    assert out["kind"] == "flashcards" and out["metadata"]["format"] == "cards"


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


def _hit(file_id: str, kind: str, idx: int) -> Passage:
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
            _hit("f_1", "file", 7),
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

    async def render_file(workspace_id, file_id, page, bbox, max_edge):
        if page > 3:
            raise ValueError("page must be between 1 and 3")
        rendered.append((workspace_id, page))
        return b"jpeg" + bytes([page]), [0, 0, 1000, 1000], (800, 1000)

    monkeypatch.setattr(store, "file_page_source", file_page_source)
    monkeypatch.setattr(capture, "render_file", render_file)
    return rendered


async def test_view_pages_shows_any_page_as_images(monkeypatch):
    rendered = _sources(monkeypatch, {"kind": "pdf", "name": "cells.pdf"})
    _gateway(monkeypatch, Gateway([_row("source_file", "f_1", ws="ws_2")]))
    c = _mcp_call()
    out = await mcp._view_pages({"file_id": "f_1", "pages": [3, 1]}, c)
    assert out == {
        "id": "f_1",
        "title": "cells.pdf",
        "url": f"{APP}/files/f_1",
        "kind": "pdf",
        "pages": [
            {"page": 3, "width": 800, "height": 1000},
            {"page": 1, "width": 800, "height": 1000},
        ],
    }
    assert rendered == [("ws_2", 3), ("ws_2", 1)]
    assert [base64.b64decode(i["data"]) for i in c.images] == [b"jpeg\x03", b"jpeg\x01"]
    assert {i["mimeType"] for i in c.images} == {"image/jpeg"}
    # The read names the pages viewed, ascending, for the owner's activity.
    assert c.reads == [
        {"workspaceId": "ws_2", "itemKind": "file", "itemId": "f_1", "pages": [1, 3]}
    ]
    with pytest.raises(mcp.Refused, match="page 4: page must be between 1 and 3"):
        await mcp._view_pages({"file_id": "f_1", "pages": [4]}, _mcp_call())


async def test_view_pages_refuses_office_files(monkeypatch):
    rendered = _sources(monkeypatch, {"kind": "slides", "name": "deck.pptx"})
    _gateway(monkeypatch, Gateway([_row("source_file", "f_1")]))
    with pytest.raises(mcp.Refused, match="has no page view") as refused:
        await mcp._view_pages({"file_id": "f_1", "pages": [1]}, _mcp_call())
    assert refused.value.code == "unsupported_format" and rendered == []


# -------------------------------------------------- inspect_office_document


async def test_inspect_office_document_reads_a_workbook(monkeypatch):
    _sources(monkeypatch, {"kind": "sheet", "name": "data.xlsx"})
    gateway = _gateway(
        monkeypatch,
        Gateway(
            [_row("source_file", "f_x")],
            {
                "f_x": {
                    "format": "xlsx",
                    "title": "data.xlsx",
                    "scoped": {
                        "sheets": [{"id": "s1", "name": "Data", "usedRange": "A1:B2"}]
                    },
                }
            },
        ),
    )
    c = _mcp_call()
    out = await mcp._inspect_office({"file_id": "f_x", "sheet": "s1"}, c)
    assert out["format"] == "xlsx" and out["url"] == f"{APP}/files/f_x"
    assert "[s1] Data A1:B2" in out["text"]
    assert gateway.posts[-1][1]["office"] == {"sheet": "s1"}
    assert gateway.posts[-1][1]["target"] == {"kind": "source_file", "id": "f_x"}
    assert c.reads == [{"workspaceId": "ws_1", "itemKind": "file", "itemId": "f_x"}]


async def test_inspect_office_document_shows_pictures_by_id(monkeypatch):
    from PIL import Image

    png = io.BytesIO()
    Image.new("RGB", (4, 4), "red").save(png, "PNG")
    _sources(monkeypatch, {"kind": "doc", "name": "essay.docx"})
    picture = {
        "id": "word/media/image1.png",
        "kind": "picture",
        "viewable": True,
        "data": base64.b64encode(png.getvalue()).decode(),
    }
    _gateway(
        monkeypatch,
        Gateway(
            [_row("source_file", "f_d")],
            {
                "f_d": {
                    "format": "docx",
                    "title": "essay.docx",
                    "scoped": {"items": [picture]},
                }
            },
        ),
    )
    c = _mcp_call()
    out = await mcp._inspect_office({"file_id": "f_d", "ids": [picture["id"]]}, c)
    assert "[word/media/image1.png] picture" in out["text"] and "image 1" in out["text"]
    assert len(c.images) == 1 and c.images[0]["mimeType"] == "image/jpeg"


async def test_inspect_office_document_refuses_other_files(monkeypatch):
    _sources(monkeypatch, {"kind": "pdf", "name": "cells.pdf"})
    _gateway(monkeypatch, Gateway([_row("source_file", "f_1")]))
    with pytest.raises(mcp.Refused, match="fetch reads this one"):
        await mcp._inspect_office({"file_id": "f_1"}, _mcp_call())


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
