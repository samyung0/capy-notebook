"""The MCP writes the retrieval service runs (todo-mcp.md §1, §4, §5 rows
11–14): create_note, save_questions, save_flashcards and edit_document through
POST /tools/call, each on the internal create and edit routes with the MCP
actor. The gateway's routes are faked here; the Go suite runs the actor
binding and the receipts for real (TestInternalWriteActors,
TestMCPPipelineCreatesInAccountScope)."""

from __future__ import annotations

import json
from typing import Any

import pytest
import requests
from fastapi.testclient import TestClient

from pipeline.retrieval import contract, mcp, questions, store
from pipeline.retrieve import service

SECRET = "s" * 32
HEADERS = {"X-Pipeline-Secret": SECRET}
APP = "https://app.example"
CALL = "mcall_0123456789abcdef01234567"
TOKEN = "1800000000.signed"
READS = ["source.read", "material.read"]
WRITES = [*READS, "material.create", "document.edit"]
ACTOR = {
    "scope": "account",
    "userId": "u_1",
    "mcp": {"connectionId": "mc_1", "callId": CALL, "tool": "", "callToken": TOKEN},
}


def _call(tool: str, args: dict[str, Any], **over: Any) -> dict[str, Any]:
    return {
        "actor": {
            "userId": "u_1",
            "connectionId": "mc_1",
            "callId": CALL,
            "callToken": TOKEN,
        },
        "scope": {"workspaces": [{"id": "ws_1", "name": "Biology", "canEdit": True}]},
        "operations": WRITES,
        "tool": tool,
        "args": args,
        "contractVersion": contract.VERSION,
        "appUrl": APP,
        **over,
    }


def _actor(tool: str) -> dict[str, Any]:
    return {**ACTOR, "mcp": {**ACTOR["mcp"], "tool": tool}}


def _row(rid: str, kind: str) -> dict[str, Any]:
    return {
        "kind": "material",
        "id": rid,
        "workspaceId": "ws_1",
        "workspaceName": "Biology",
        "canRead": True,
        "canEdit": True,
        "materialKind": kind,
    }


def _receipt(rid: str, kind: str, title: str, **effect: Any) -> dict[str, Any]:
    """Go's receipt of an MCP write: its call id, no conversation."""
    return {
        "operationId": "op_1",
        "kind": "",
        "callId": CALL,
        "outcome": "succeeded",
        "effect": {
            "operation": "created",
            "resource": {
                "kind": "material",
                "id": rid,
                "title": title,
                "materialKind": kind,
            },
            **effect,
        },
    }


class Gateway:
    """The gateway's read routes: access rows by id, inspect pages by id."""

    def __init__(self, rows: list[dict[str, Any]], inspect: dict[str, Any]):
        self.rows = {r["id"]: r for r in rows}
        self.inspect = inspect
        self.posts: list[tuple[str, dict[str, Any]]] = []

    async def __call__(self, path: str, payload: dict[str, Any]) -> dict[str, Any]:
        self.posts.append((path, payload))
        if path == "/api/internal/documents/access":
            return {
                "items": [
                    self.rows.get(i["id"], {**i, "canRead": False})
                    if i["kind"] == "material"
                    else {**i, "canRead": False}
                    for i in payload["items"]
                ]
            }
        return self.inspect[payload["target"]["id"]]


class Writes:
    """The internal write routes: each POST, answered in turn (a receipt, or
    (status, body))."""

    def __init__(self, *answers: Any):
        self.answers = list(answers)
        self.posts: list[tuple[str, dict[str, Any]]] = []

    def __call__(self, path: str, payload: dict[str, Any]) -> requests.Response:
        self.posts.append((path, json.loads(json.dumps(payload))))
        answer = self.answers.pop(0) if len(self.answers) > 1 else self.answers[0]
        status, body = answer if isinstance(answer, tuple) else (200, answer)
        resp = requests.Response()
        resp.status_code = status
        resp._content = json.dumps(body).encode()
        return resp


@pytest.fixture(autouse=True)
def parents(monkeypatch):
    """The note each embedded quiz or set is in: none unless a test adds one."""
    held: dict[str, dict[str, str]] = {}

    async def embedded_parents(ids):
        return {rid: held[rid] for rid in ids if rid in held}

    monkeypatch.setattr(store, "embedded_parents", embedded_parents)
    return held


@pytest.fixture
def http(monkeypatch):
    monkeypatch.setattr(service.cfg, "pipeline_secret", SECRET)
    monkeypatch.setattr(service.cfg, "gateway_url", "http://gateway")
    return TestClient(service.app)  # no lifespan: no database


def _fakes(monkeypatch, gateway: Gateway, writes: Writes) -> None:
    monkeypatch.setattr(mcp, "_gateway", gateway)
    monkeypatch.setattr(mcp, "_post_write", writes)


def _post(http, tool: str, args: dict[str, Any], **over: Any) -> tuple[int, Any]:
    answer = http.post("/tools/call", json=_call(tool, args, **over), headers=HEADERS)
    return answer.status_code, answer.json()


def _quiz(*items: dict[str, Any]) -> dict[str, Any]:
    return {
        "title": "Osmosis",
        "materialKind": "quiz",
        "blocks": [
            {
                "id": "quiz",
                "type": "quiz",
                "children": [
                    {"id": q["id"], "type": "quiz_question", "text": json.dumps(q)}
                    for q in items
                ],
            }
        ],
        "nextStart": None,
    }


def _set(*cards: tuple[str, str, str]) -> dict[str, Any]:
    return {
        "title": "Terms",
        "materialKind": "flashcards",
        "blocks": [
            {
                "id": "flashcards",
                "type": "flashcards",
                "children": [
                    {
                        "id": cid,
                        "type": "flashcard",
                        "text": json.dumps({"front": front, "back": back}),
                    }
                    for cid, front, back in cards
                ],
            }
        ],
        "nextStart": None,
    }


def _question(qid: str, text: str, **extra: Any) -> dict[str, Any]:
    return {
        "id": qid,
        "stem": [],
        "parts": [
            {
                "id": f"{qid}:part:1",
                "blocks": [{"type": "text", "text": text}],
                "answer": {"type": "boolean", "correct": True},
                "marks": 1,
                "solution": [],
            }
        ],
        **extra,
    }


def _renamed(question: dict[str, Any], qid: str, pid: str) -> dict[str, Any]:
    """An added one-part question under its new question and part ids."""
    return {**question, "id": qid, "parts": [{**question["parts"][0], "id": pid}]}


def _ids(prefix: str, call: str, n: int) -> list[str]:
    return [
        questions.question_id("", call, i).replace("q_", prefix, 1) for i in range(n)
    ]


# ------------------------------------------------------------------- checks


def test_a_read_only_connection_is_refused_every_write(http, monkeypatch):
    writes = Writes(_receipt("m_1", "note", "Cells"))
    _fakes(monkeypatch, Gateway([], {}), writes)
    for tool, args in (
        ("create_note", {"workspace_id": "ws_1", "title": "Cells", "markdown": "x"}),
        ("save_questions", {"questions": [{}]}),
        ("save_flashcards", {"cards": [{"front": "a", "back": "b"}]}),
        (
            "edit_document",
            {
                "id": "m_1",
                "commands": [
                    {"type": "remove_block", "block_id": "b", "expected_text": ""}
                ],
            },
        ),
    ):
        assert _post(http, tool, args, operations=READS) == (
            403,
            {
                "code": "permission_denied",
                "message": f"This connection may not call {tool}.",
            },
        )
    assert writes.posts == []


# -------------------------------------------------------------- create_note


def test_create_note_writes_for_the_mcp_actor_and_names_what_it_wrote(
    http, monkeypatch
):
    writes = Writes(_receipt("mat_n", "note", "Cells", blockIds=["b1", "b2"]))
    _fakes(monkeypatch, Gateway([], {}), writes)
    status, body = _post(
        http,
        "create_note",
        {
            "workspace_id": "ws_1",
            "title": " Cells ",
            "markdown": "# Cells\n\nText",
            "topic_id": "tp_1",
        },
    )
    assert status == 200
    assert body == {
        "result": {
            "id": "mat_n",
            "title": "Cells",
            "url": f"{APP}/materials/mat_n",
            "kind": "note",
            "workspace_id": "ws_1",
            "created": True,
            "block_ids": ["b1", "b2"],
        },
        "images": [],
        "reads": [],
        "wrote": {
            "operation": "create_material",
            "workspaceId": "ws_1",
            "itemKind": "material",
            "itemId": "mat_n",
        },
    }
    # The MCP call in place of a chat turn's message and tool call (2a's
    # actor contract): Go derives the note's id and receipt from the call id.
    assert writes.posts == [
        (
            "/api/internal/materials",
            {
                **_actor("create_note"),
                "workspaceId": "ws_1",
                "topicId": "tp_1",
                "kind": "note",
                "title": "Cells",
                "content": "# Cells\n\nText",
                "sources": [],
            },
        )
    ]


def test_create_note_outside_workspaces_takes_no_topic(http, monkeypatch):
    writes = Writes(_receipt("mat_n", "note", "Cells"))
    _fakes(monkeypatch, Gateway([], {}), writes)
    args = {"workspace_id": "none", "title": "Cells", "markdown": "x"}
    assert _post(http, "create_note", {**args, "topic_id": "tp_1"})[0] == 422
    assert _post(http, "create_note", {**args, "title": "  "})[1]["message"] == (
        "To create a note, give it a title."
    )
    status, body = _post(http, "create_note", args)
    assert status == 200 and body["wrote"]["workspaceId"] == ""
    assert "workspaceId" not in writes.posts[0][1]


def test_write_refusals_say_what_the_agent_can_change(http, monkeypatch):
    gateway = Gateway([], {})
    args = {"workspace_id": "ws_2", "title": "Cells", "markdown": "x"}
    for answer, want in (
        # A workspace the user only views: the route's reason, with what to
        # do next, as the chat passes it.
        (
            (
                403,
                {"code": "permission_denied", "message": "You do not have permission"},
            ),
            (
                403,
                {
                    "code": "permission_denied",
                    "message": "You do not have permission\nThe user can view this but "
                    "not edit it. Do not retry; tell the user.",
                },
            ),
        ),
        # A 403 that says nothing the agent can act on, and every 404, stay
        # not found or not allowed.
        (
            (
                403,
                {"code": "forbidden", "message": "workspace editor access is required"},
            ),
            (
                404,
                {"code": "unavailable_target", "message": "not found or not allowed"},
            ),
        ),
        (
            (404, {"code": "moved_out", "message": "this file was moved"}),
            (
                404,
                {"code": "unavailable_target", "message": "not found or not allowed"},
            ),
        ),
        (
            (
                403,
                {
                    "code": "connection_revoked",
                    "message": "This app's access to Capy was revoked, so nothing was changed.",
                },
            ),
            (
                403,
                {
                    "code": "connection_revoked",
                    "message": "This app's access to Capy was revoked, so nothing was changed.",
                },
            ),
        ),
        (
            (
                400,
                {
                    "code": "unknown_topic",
                    "message": "topic_id is not a topic of the workspace the item is created in",
                },
            ),
            (
                422,
                {
                    "code": "unknown_topic",
                    "message": "topic_id is not a topic of the workspace the item is created in",
                },
            ),
        ),
    ):
        writes = Writes(answer)
        _fakes(monkeypatch, gateway, writes)
        assert _post(http, "create_note", args) == want
        assert len(writes.posts) == 1  # a refusal is not retried


def test_a_write_no_try_answers_fails_after_the_same_call_is_retried(http, monkeypatch):
    monkeypatch.setattr(mcp.asyncio, "sleep", _no_sleep)
    writes = Writes(
        (
            503,
            {
                "code": "outcome_unknown",
                "message": "The document authority is unavailable.",
            },
        )
    )
    _fakes(monkeypatch, Gateway([_row("m_n", "note")], {"m_n": NOTE}), writes)
    status, body = _post(
        http,
        "create_note",
        {"workspace_id": "ws_1", "title": "Cells", "markdown": "x"},
    )
    # Each try is the same call, which Go answers from its receipt once one
    # landed; the answer names where it was to write, so the gateway's
    # unknown activity row reaches the workspace's owner (D21).
    assert len(writes.posts) == 3
    assert writes.posts[0] == writes.posts[1] == writes.posts[2]
    assert (status, body["code"], body["wrote"]) == (
        502,
        "write_unknown",
        {
            "operation": "create_material",
            "workspaceId": "ws_1",
            "itemKind": "",
            "itemId": "",
        },
    )
    # An edit names its item, from the access row it read.
    writes.posts.clear()
    status, body = _post(
        http,
        "edit_document",
        {
            "id": "m_n",
            "commands": [
                {"type": "insert_markdown", "after_block_id": "end", "markdown": "x"}
            ],
        },
    )
    assert (status, body["wrote"]) == (
        502,
        {
            "operation": "edit_document",
            "workspaceId": "ws_1",
            "itemKind": "material",
            "itemId": "m_n",
        },
    )


async def _no_sleep(_seconds: float) -> None:
    return None


# ----------------------------------------------------------- save_questions


def test_save_questions_keeps_code_and_case_whitespace(http, monkeypatch):
    writes = Writes(_receipt("mat_q", "quiz", "Echo"))
    _fakes(monkeypatch, Gateway([], {}), writes)
    question = _question("q1", "Return the input unchanged.")
    answer = {
        "type": "coding",
        "language": "python",
        "starter": "def solve(input):\n    pass\n",
        "samples": [{"input": "hello", "expected": "hello"}],
        "hidden": [{"input": "  雪\n", "expected": "  雪\n"}],
    }
    question["parts"][0]["answer"] = answer
    status, _ = _post(
        http,
        "save_questions",
        {"workspace_id": "ws_1", "title": "Echo", "questions": [question]},
    )
    assert status == 200
    assert writes.posts[0][1]["questions"][0]["parts"][0]["answer"] == answer


def test_save_questions_creates_a_quiz_with_ids_from_the_call(http, monkeypatch):
    writes = Writes(_receipt("mat_q", "quiz", "Osmosis"))
    _fakes(monkeypatch, Gateway([], {}), writes)
    sent = [_question("mine", "Water moves in?"), _question("", "Cells burst?")]
    # Part ids may repeat across the questions sent: each gets a fresh one.
    for question in sent:
        question["parts"][0]["id"] = "a"
    args = {"workspace_id": "ws_1", "title": "Osmosis", "questions": sent}
    status, body = _post(http, "save_questions", args)
    assert status == 200
    ids, parts = _ids("q_", CALL, 2), _ids("p_", CALL, 2)
    assert body["result"] == {
        "id": "mat_q",
        "title": "Osmosis",
        "url": f"{APP}/materials/mat_q",
        "kind": "quiz",
        "workspace_id": "ws_1",
        "created": True,
        "questions": [
            {"id": ids[0], "parts": [parts[0]], "replaced": False},
            {"id": ids[1], "parts": [parts[1]], "replaced": False},
        ],
    }
    assert body["wrote"]["operation"] == "create_material"
    path, payload = writes.posts[0]
    assert path == "/api/internal/materials"
    assert payload == {
        **_actor("save_questions"),
        "workspaceId": "ws_1",
        "topicId": "",
        "kind": "quiz",
        "title": "Osmosis",
        "questions": [
            _renamed(sent[0], ids[0], parts[0]),
            _renamed(sent[1], ids[1], parts[1]),
        ],
        "sources": [],
    }
    # The same call id sends the same ids (a retried call creates nothing
    # twice); another call id makes new ones.
    _post(http, "save_questions", args)
    assert writes.posts[1] == writes.posts[0]
    other = "mcall_fedcba9876543210fedcba98"
    _post(
        http,
        "save_questions",
        args,
        actor={
            "userId": "u_1",
            "connectionId": "mc_1",
            "callId": other,
            "callToken": TOKEN,
        },
    )
    assert [q["id"] for q in writes.posts[2][1]["questions"]] == _ids("q_", other, 2)


def test_save_questions_replaces_by_id_and_adds_the_rest_in_order(http, monkeypatch):
    held = [_question("q_a", "First?"), _question("q_b", "Second?")]
    writes = Writes(_receipt("m_q", "quiz", "Osmosis"))
    gateway = Gateway([_row("m_q", "quiz")], {"m_q": _quiz(*held)})
    _fakes(monkeypatch, gateway, writes)
    rewrite = _question("q_a", "First, rewritten?")
    added = [_question("q_new", "Third?"), _question("", "Fourth?")]
    status, body = _post(
        http,
        "save_questions",
        {
            "quiz_id": "m_q",
            "after_question_id": "q_a",
            "questions": [added[0], rewrite, added[1]],
        },
    )
    assert status == 200
    fresh, parts = _ids("q_", CALL, 2), _ids("p_", CALL, 2)
    # A replacement keeps the part ids it is sent with.
    assert body["result"]["questions"] == [
        {"id": fresh[0], "parts": [parts[0]], "replaced": False},
        {"id": "q_a", "parts": ["q_a:part:1"], "replaced": True},
        {"id": fresh[1], "parts": [parts[1]], "replaced": False},
    ]
    assert body["wrote"] == {
        "operation": "edit_document",
        "workspaceId": "ws_1",
        "itemKind": "material",
        "itemId": "m_q",
    }
    assert writes.posts == [
        (
            "/api/internal/documents/edit",
            {
                **_actor("save_questions"),
                "target": {"kind": "material", "id": "m_q"},
                "commands": [
                    {
                        "type": "add_question",
                        "question": _renamed(added[0], fresh[0], parts[0]),
                        "after_question_id": "q_a",
                    },
                    {
                        "type": "replace_question",
                        "question_id": "q_a",
                        "question": rewrite,
                    },
                    {
                        "type": "add_question",
                        "question": _renamed(added[1], fresh[1], parts[1]),
                        "after_question_id": fresh[0],
                    },
                ],
            },
        )
    ]
    # Without after_question_id the new questions go after the last one.
    _post(http, "save_questions", {"quiz_id": "m_q", "questions": [added[1]]})
    assert writes.posts[1][1]["commands"][0]["after_question_id"] == "q_b"
    # An anchor that is not the quiz's, a set's id and create arguments refuse.
    for args in (
        {"quiz_id": "m_q", "after_question_id": "q_x", "questions": added},
        {"quiz_id": "m_q", "title": "New", "questions": added},
        {"quiz_id": "m_q", "questions": [rewrite, rewrite]},
    ):
        assert _post(http, "save_questions", args)[0] == 422
    assert len(writes.posts) == 2


def test_save_questions_images_must_be_the_quizs_own(http, monkeypatch):
    def image(asset: str) -> dict[str, Any]:
        return _question(
            "",
            "Which cell?",
            stem=[
                {
                    "type": "image",
                    "image": {"assetId": asset},
                    "width": 10,
                    "height": 10,
                }
            ],
        )

    asked: list[tuple[str, list[str]]] = []

    async def material_asset_ids(material_id: str, ids: list[str]) -> set[str]:
        asked.append((material_id, ids))
        return {"ea_own"}

    monkeypatch.setattr(store, "material_asset_ids", material_asset_ids)
    writes = Writes(_receipt("m_q", "quiz", "Osmosis"))
    _fakes(monkeypatch, Gateway([_row("m_q", "quiz")], {"m_q": _quiz()}), writes)
    status, body = _post(
        http, "save_questions", {"quiz_id": "m_q", "questions": [image("ea_other")]}
    )
    assert status == 422 and "Not an image of quiz m_q: ea_other" in body["message"]
    # A new quiz has no images to name yet.
    status, body = _post(
        http,
        "save_questions",
        {"workspace_id": "ws_1", "title": "Cells", "questions": [image("ea_own")]},
    )
    assert status == 422 and body["message"].startswith("A new quiz has no images yet")
    assert writes.posts == []
    assert (
        _post(
            http, "save_questions", {"quiz_id": "m_q", "questions": [image("ea_own")]}
        )[0]
        == 200
    )
    assert asked == [("m_q", ["ea_other"]), ("m_q", ["ea_own"])]


def test_a_gone_canvas_picture_stays_named(http, monkeypatch):
    """Epo 2026-12-10: a canvas picture whose asset is gone is saved as
    named, shown as missing; one that is someone else's is refused."""

    def drawn(picture: str) -> dict[str, Any]:
        canvas = {
            "type": "canvas",
            "board": "ea_board",
            "image": "ea_pic",
            "pictures": {"hash_a": picture},
        }
        return _question("", "Draw it", stem=[canvas])

    async def material_asset_ids(material_id: str, ids: list[str]) -> set[str]:
        return {"ea_board", "ea_pic"}

    async def existing_asset_ids(ids: list[str]) -> set[str]:
        return {"ea_other"} & set(ids)

    monkeypatch.setattr(store, "material_asset_ids", material_asset_ids)
    monkeypatch.setattr(store, "existing_asset_ids", existing_asset_ids)
    writes = Writes(_receipt("m_q", "quiz", "Osmosis"))
    _fakes(monkeypatch, Gateway([_row("m_q", "quiz")], {"m_q": _quiz()}), writes)
    status, body = _post(
        http, "save_questions", {"quiz_id": "m_q", "questions": [drawn("ea_other")]}
    )
    assert status == 422 and "Not an image of quiz m_q: ea_other" in body["message"]
    assert (
        _post(
            http, "save_questions", {"quiz_id": "m_q", "questions": [drawn("ea_gone")]}
        )[0]
        == 200
    )


def test_question_assets_are_those_go_names():
    question = {
        "stem": [
            {"type": "image", "image": {"assetId": "ea_1"}},
            {"type": "text", "text": "x"},
        ],
        "groups": [
            {
                "blocks": [
                    {
                        "type": "canvas",
                        "board": "ea_board",
                        "image": "ea_pic",
                        "pictures": {"hash_b": "ea_p2", "hash_a": "ea_p1"},
                    }
                ]
            }
        ],
        "parts": [
            {
                "blocks": [{"type": "image", "image": {"url": "https://bank/x.png"}}],
                "solution": [{"type": "image", "image": {"assetId": "ea_2"}}],
                "answer": {
                    "type": "canvas",
                    "sample": {"board": "ea_sb", "image": "ea_si"},
                },
            }
        ],
    }
    assert mcp._question_assets(question) == [
        "ea_1",
        "ea_board",
        "ea_pic",
        "ea_p1",
        "ea_p2",
        "ea_2",
        "ea_sb",
        "ea_si",
    ]


# ---------------------------------------------------------- save_flashcards


def test_save_flashcards_creates_a_set(http, monkeypatch):
    writes = Writes(_receipt("mat_s", "flashcards", "Terms"))
    _fakes(monkeypatch, Gateway([], {}), writes)
    status, body = _post(
        http,
        "save_flashcards",
        {
            "workspace_id": "none",
            "title": "Terms",
            "cards": [{"id": "x", "front": "Osmosis", "back": "Water"}],
        },
    )
    assert status == 200
    assert (
        body["result"]["card_count"] == 1
        and body["wrote"]["operation"] == "create_material"
    )
    assert writes.posts[0][1] == {
        **_actor("save_flashcards"),
        "topicId": "",
        "kind": "flashcards",
        "title": "Terms",
        "cards": [{"front": "Osmosis", "back": "Water"}],
        "sources": [],
    }


def test_save_flashcards_fills_what_a_replaced_card_expects_from_a_read(
    http, monkeypatch
):
    writes = Writes(_receipt("m_s", "flashcards", "Terms"))
    gateway = Gateway(
        [_row("m_s", "flashcards")], {"m_s": _set(("c_1", "Osmosis", "Water moves"))}
    )
    _fakes(monkeypatch, gateway, writes)
    status, body = _post(
        http,
        "save_flashcards",
        {
            "set_id": "m_s",
            "cards": [
                {"front": "Diffusion", "back": "Particles spread"},
                {
                    "id": "c_1",
                    "front": "Osmosis",
                    "back": "Water moves across a membrane",
                },
                {"front": "Active transport", "back": "Uses energy"},
            ],
        },
    )
    assert status == 200
    fresh = _ids("c_", CALL, 2)
    assert body["result"]["cards"] == [
        {"id": fresh[0], "replaced": False},
        {"id": "c_1", "replaced": True},
        {"id": fresh[1], "replaced": False},
    ]
    assert body["wrote"]["operation"] == "edit_document"
    # New cards chain after the last one by ids from the call, so they land
    # in order and the result names them.
    assert writes.posts[0][1]["commands"] == [
        {
            "type": "add_card",
            "card_id": fresh[0],
            "front": "Diffusion",
            "back": "Particles spread",
            "after_card_id": "c_1",
        },
        {
            "type": "replace_card",
            "card_id": "c_1",
            "front": "Osmosis",
            "back": "Water moves across a membrane",
            "expected_front": "Osmosis",
            "expected_back": "Water moves",
        },
        {
            "type": "add_card",
            "card_id": fresh[1],
            "front": "Active transport",
            "back": "Uses energy",
            "after_card_id": fresh[0],
        },
    ]
    # A quiz's id is not a set's.
    gateway.rows["m_q"] = _row("m_q", "quiz")
    status, body = _post(
        http,
        "save_flashcards",
        {"set_id": "m_q", "cards": [{"front": "a", "back": "b"}]},
    )
    assert (status, body["message"]) == (
        422,
        "set_id: m_q is a quiz, not a flashcard set.",
    )


# ------------------------------------------------------------ edit_document


NOTE = {
    "title": "Cells",
    "materialKind": "note",
    "blocks": [
        {"id": "b1", "type": "p", "text": "Cells divide."},
        {"id": "b2", "type": "mermaid", "text": "flowchart LR\n  A --> B\n"},
    ],
    "nextStart": None,
}


def test_edit_document_sends_block_edits_expecting_what_fetch_shows(http, monkeypatch):
    effect = {
        "operation": "edited",
        "blockIds": ["n1"],
        "relocated": [{"anchor": "end", "after": "b2"}],
    }
    writes = Writes(_receipt("m_n", "note", "Cells", **effect))
    _fakes(monkeypatch, Gateway([_row("m_n", "note")], {"m_n": NOTE}), writes)
    status, body = _post(
        http,
        "edit_document",
        {
            "id": "m_n",
            "commands": [
                {
                    "type": "replace_text",
                    "target_id": "b1",
                    "expected_text": "divide",
                    "text": "split",
                },
                # fetch's line hides the source's trailing newline.
                {
                    "type": "remove_block",
                    "block_id": "b2",
                    "expected_text": "flowchart LR\n  A --> B",
                },
                {
                    "type": "insert_markdown",
                    "after_block_id": "end",
                    "markdown": "## More",
                },
                # A table view changed in place by id expects no text.
                {
                    "type": "update_block",
                    "block_id": "tv",
                    "block": {"rows": [{"id": "r1", "status": None}]},
                    "remove": {"views": ["v2"]},
                },
            ],
        },
    )
    assert status == 200
    assert body["result"] == {
        "id": "m_n",
        "title": "Cells",
        "url": f"{APP}/materials/m_n",
        "kind": "note",
        "workspace_id": "ws_1",
        "block_ids": ["n1"],
    }
    assert body["wrote"]["operation"] == "edit_document"
    assert writes.posts == [
        (
            "/api/internal/documents/edit",
            {
                **_actor("edit_document"),
                "target": {"kind": "material", "id": "m_n"},
                "commands": [
                    {
                        "type": "replace_text",
                        "target_id": "b1",
                        "expected_text": "divide",
                        "text": "split",
                    },
                    {
                        "type": "remove_block",
                        "block_id": "b2",
                        "expected_text": "flowchart LR\n  A --> B\n",
                    },
                    {
                        "type": "insert_markdown",
                        "after_block_id": "end",
                        "markdown": "## More",
                    },
                    {
                        "type": "update_block",
                        "block_id": "tv",
                        "block": {"rows": [{"id": "r1", "status": None}]},
                        "remove": {"views": ["v2"]},
                    },
                ],
            },
        )
    ]


def test_a_stale_block_edit_is_refused_with_the_block_as_it_is_now(http, monkeypatch):
    stale = {
        "code": "stale_target",
        "message": "block b1 changed",
        "details": {"block": {"id": "b1", "type": "p", "text": "Cells split."}},
    }
    writes = Writes((409, stale))
    _fakes(monkeypatch, Gateway([_row("m_n", "note")], {"m_n": NOTE}), writes)
    status, body = _post(
        http,
        "edit_document",
        {
            "id": "m_n",
            "commands": [
                {
                    "type": "remove_block",
                    "block_id": "b1",
                    "expected_text": "Cells merge.",
                }
            ],
        },
    )
    assert (status, body) == (
        422,
        {
            "code": "stale_target",
            "message": "block b1 changed\nBlock b1 (p) now reads:\nCells split.",
        },
    )


def test_removals_check_the_expected_text_against_a_read_now(http, monkeypatch):
    writes = Writes(_receipt("m_q", "quiz", "Osmosis", operation="edited"))
    image = _question("q_i", "")
    image["parts"][0]["blocks"] = [{"type": "image", "image": {"assetId": "ea_1"}}]
    quiz = _quiz(
        _question("q_a", "Which way does   water move?"),
        _question("q_b", "Why?"),
        image,
    )
    gateway = Gateway(
        [_row("m_q", "quiz"), _row("m_s", "flashcards")],
        {"m_q": quiz, "m_s": _set(("c_1", "Osmosis", "Water moves"))},
    )
    _fakes(monkeypatch, gateway, writes)

    def remove(rid: str, **command: Any) -> tuple[int, Any]:
        return _post(http, "edit_document", {"id": rid, "commands": [command]})

    status, body = remove(
        "m_q", type="remove_question", question_id="q_a", expected_text="Why?"
    )
    assert status == 422
    assert body["message"] == (
        "commands[0]: question q_a holds no text block reading the expected text; "
        "its text blocks now read:\nWhich way does water move?"
    )
    # A common word inside the text is not the whole block.
    assert (
        remove("m_q", type="remove_question", question_id="q_a", expected_text="water")[
            0
        ]
        == 422
    )
    status, body = remove(
        "m_s", type="remove_card", card_id="c_1", expected_front="Diffusion"
    )
    assert (status, body["message"]) == (
        422,
        "commands[0]: card c_1's front now reads:\nOsmosis",
    )
    assert (
        remove("m_q", type="remove_question", question_id="q_x", expected_text="Why?")[
            0
        ]
        == 422
    )
    assert writes.posts == []

    assert (
        remove(
            "m_q",
            type="remove_question",
            question_id="q_a",
            expected_text="Which way does\nwater  move?",
        )[0]
        == 200
    )
    # A question with no text block (an image stem) takes an empty one.
    assert (
        remove("m_q", type="remove_question", question_id="q_i", expected_text="")[0]
        == 200
    )
    assert (
        remove("m_s", type="remove_card", card_id="c_1", expected_front="Osmosis")[0]
        == 200
    )
    # Go takes the removal by id alone: the check ran here, at edit time.
    assert [p[1]["commands"] for p in writes.posts] == [
        [{"type": "remove_question", "question_id": "q_a"}],
        [{"type": "remove_question", "question_id": "q_i"}],
        [{"type": "remove_card", "card_id": "c_1"}],
    ]


def test_edit_document_refuses_what_the_user_cannot_open(http, monkeypatch):
    writes = Writes(_receipt("m_x", "note", "x"))
    _fakes(monkeypatch, Gateway([], {}), writes)
    status, body = _post(
        http,
        "edit_document",
        {
            "id": "m_x",
            "commands": [
                {"type": "remove_block", "block_id": "b1", "expected_text": "x"}
            ],
        },
    )
    assert (status, body["message"]) == (404, "not found or not allowed")
    assert writes.posts == []


def test_save_flashcards_sets_and_removes_card_images(http, monkeypatch):
    """A card names one of the set's own images by asset id on either face;
    null removes a replaced card's (Epo 2026-12-05, card images; 2026-12-18,
    back too). A face showing a film takes no image."""

    async def material_asset_ids(
        material_id: str, ids: list[str], purpose: str | None = None
    ) -> set[str]:
        assert (material_id, purpose) == ("m_s", "image")
        return {"ea_card", "ea_back"}

    monkeypatch.setattr(store, "material_asset_ids", material_asset_ids)
    writes = Writes(_receipt("m_s", "flashcards", "Terms"))
    held = _set(("c_1", "Osmosis", "Water"), ("c_2", "Wave", "Light"))
    held["blocks"][0]["children"][1]["backFilm"] = "f_wave"
    gateway = Gateway([_row("m_s", "flashcards")], {"m_s": held})
    _fakes(monkeypatch, gateway, writes)
    status, _ = _post(
        http,
        "save_flashcards",
        {
            "set_id": "m_s",
            "cards": [
                {
                    "id": "c_1",
                    "front": "Osmosis",
                    "back": "Water",
                    "image": None,
                    "film": "f_front",
                    "backImage": "ea_back",
                },
                {
                    "front": "Cell",
                    "back": "Unit of life",
                    "film": "f_cell",
                    "backImage": "ea_card",
                },
            ],
        },
    )
    assert status == 200
    replace, add = writes.posts[0][1]["commands"]
    assert replace["film"] == "f_front" and add["film"] == "f_cell"
    assert replace["image"] is None and replace["back_image"] == "ea_back"
    assert add["back_image"] == "ea_card" and "image" not in add
    status, body = _post(
        http,
        "save_flashcards",
        {
            "set_id": "m_s",
            "cards": [
                {"id": "c_2", "front": "Wave", "back": "Light", "backImage": "ea_back"}
            ],
        },
    )
    assert (status, body["message"]) == (
        422,
        "cards[0]: card c_2's back shows a film; its backImage cannot be set.",
    )
    assert len(writes.posts) == 1
