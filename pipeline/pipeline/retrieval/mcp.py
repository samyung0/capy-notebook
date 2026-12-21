"""The MCP tools this service runs for outside agents (todo-mcp.md §1, §4,
§5 rows 3–5 and 11–14; openwiki/mcp.md): search, fetch's content read and
view_pages, and the writes create_note, save_questions, save_flashcards and
edit_document.

The gateway's ``POST /tools/call`` names an MCP actor (a connection's user,
with no conversation), the actor's account scope and the operations its token
grants. Each item is checked through the gateway's account-scope routes as
account chat's are, so a read is what the user can open in the app and a
write what the app lets them write (D9). A result is JSON the gateway passes
on as structured content, its text within the 16,000-token budget with
cursors (D6). The in-app chat's handlers, prompts and result text stay as they
are (D17): this module reads through them and renders its own results.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import itertools
import json
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

import requests
from jsonschema import Draft202012Validator

from ..config import cfg
from . import capture, contract, questions, store, tools
from .chunking import strip_carried
from .scope import AccountScope
from .search import search_account
from .tools import ToolContext


def _definitions() -> dict[str, dict[str, Any]]:
    """The catalog's pipeline tools by MCP name: a definition offered on MCP
    whose block says the pipeline runs it."""
    out: dict[str, dict[str, Any]] = {}
    for definition in contract.DEFINITIONS.values():
        block = definition.get("mcp") or {}
        if "mcp" in definition["scopes"] and block.get("pipeline"):
            out[block.get("name") or definition["name"]] = definition
    return out


TOOLS = _definitions()
_validators = {
    name: Draft202012Validator(
        (definition.get("mcp") or {}).get("inputSchema") or definition["inputSchema"]
    )
    for name, definition in TOOLS.items()
}

# How much a result's text holds: its JSON-escaped bytes, with the gateway's
# HTML escapes counted, under the gateway's 48,000-byte budget (about 16,000
# tokens, D6) with room for the rest of the result.
TEXT_BUDGET = 36_000
# The passages a file read takes from the index at a time.
FILE_BATCH = 24
# Inspect pages, as large as the route serves.
INSPECT_PAGE = 200
NOT_FOUND = "not found or not allowed"


class Refused(Exception):
    """A call the agent can change: the gateway reports it as a refusal."""

    def __init__(self, message: str, *, status: int = 422, code: str = "invalid_input"):
        super().__init__(message)
        self.status = status
        self.code = code


def not_found() -> Refused:
    return Refused(NOT_FOUND, status=404, code="unavailable_target")


class WriteUnknown(Exception):
    """A write that failed after it was sent, so it may have landed: the
    gateway leaves its activity unknown, naming ``aim``, where it was to
    write (D21)."""

    def __init__(self, aim: dict[str, str]):
        super().__init__("the write failed; it may have landed")
        self.aim = aim


@dataclass
class Call:
    """One MCP call: its actor, scope and operations from the gateway, and
    what the result shows beside its JSON (images), the workspaces it read
    (the owner's read log, D21) and what it wrote (its activity row)."""

    user_id: str
    connection_id: str
    call_id: str
    # The gateway's signature of the call, which Go's write routes check.
    call_token: str
    scope: AccountScope
    operations: frozenset[str]
    app_url: str
    # The tool's MCP name, which an internal write names with the actor.
    tool: str = ""
    images: list[dict[str, str]] = field(default_factory=list)
    reads: list[dict[str, Any]] = field(default_factory=list)
    wrote: dict[str, str] | None = None
    # Where a write is about to write, set before it is sent: a failure from
    # then on may have landed, and names it (WriteUnknown).
    aim: dict[str, str] | None = None

    def touch(
        self,
        workspace_id: str | None,
        item_kind: str = "",
        item_id: str = "",
        pages: list[int] | None = None,
    ) -> None:
        """The call read workspace_id, naming the item (item_kind file or
        material) when it read one and the pages a page view showed; an item
        outside workspaces is logged nowhere."""
        read: dict[str, Any] = {
            "workspaceId": workspace_id or "",
            "itemKind": item_kind,
            "itemId": item_id,
        }
        if pages:
            read["pages"] = sorted(set(pages))
        if workspace_id and read not in self.reads:
            self.reads.append(read)

    def url(self, kind: str, rid: str) -> str:
        """Where the app opens the item."""
        path = "files" if kind == "source_file" else "materials"
        return f"{self.app_url.rstrip('/')}/{path}/{rid}"

    def context(self) -> ToolContext:
        """The chat helpers' context for this actor: its account scope and
        operations, no conversation."""
        return ToolContext(
            workspace_id="",
            scope=self.scope,
            user_id=self.user_id,
            operations=self.operations,
        )


def validate(tool: str, args: dict[str, Any]) -> str | None:
    """The first problem with the arguments against the tool's MCP schema."""
    error = next(iter(sorted(_validators[tool].iter_errors(args), key=str)), None)
    if error is None:
        return None
    where = "/".join(str(p) for p in error.absolute_path)
    return f"{tool} arguments invalid at {where or '$'}: {contract._problem(error)}"


async def run(tool: str, args: dict[str, Any], c: Call) -> dict[str, Any]:
    """Run one admitted call: its result, images and reads, and for a write
    what it changed; Refused when the agent can change the call, WriteUnknown
    when a write failed after it was sent."""
    c.tool = tool
    # Read before the call, so a write that lands never fails on it.
    target = next(
        (str(args[k]) for k in ("id", "quiz_id", "set_id") if args.get(k)), ""
    )
    parents = await store.embedded_parents([target]) if target else {}
    try:
        result = await HANDLERS[tool](args, c)
    except Refused:
        raise
    except Exception as exc:
        if c.aim is not None:
            raise WriteUnknown(c.aim) from exc
        raise
    if isinstance(result, dict) and result.get("id") in parents:
        _name_embedded(result, parents[result["id"]])
    answer = {"result": result, "images": c.images, "reads": c.reads}
    if c.wrote is not None:
        answer["wrote"] = c.wrote
    return answer


def _name_embedded(result: dict[str, Any], note: dict[str, str]) -> None:
    """A quiz or set embedded in a note goes by its note (its stored name is a
    UUID the app never shows), with embedded_in naming the note: in fetch's
    metadata, else beside the title."""
    kind = "Quiz" if result.get("kind") == "quiz" else "Flashcards"
    result["title"] = f"{kind} in {note['title']}" if note["title"] else kind
    where = result["metadata"] if isinstance(result.get("metadata"), dict) else result
    where["embedded_in"] = {"id": note["id"], "title": note["title"]}


# ------------------------------------------------------------------ gateway


async def _gateway(path: str, payload: dict[str, Any]) -> dict[str, Any]:
    """One internal gateway read: its JSON, a Refused for what the agent can
    change (403 and 404 read as not found or not allowed), or an error."""
    resp = await asyncio.to_thread(tools._post_json, path, payload)
    if resp.status_code == 200:
        body = resp.json()
        return body if isinstance(body, dict) else {}
    if resp.status_code in (403, 404):
        raise not_found()
    if resp.status_code in (400, 409, 422):
        message = tools._response_detail(resp) or f"status {resp.status_code}"
        raise Refused(message, code=tools._gateway_error_code(resp) or "invalid_input")
    raise requests.HTTPError(f"{path} answered {resp.status_code}", response=resp)


async def _access(c: Call, items: list[tuple[str, str]]) -> list[dict[str, Any]]:
    """Each item's access row (its workspace, and whether the actor may read
    and edit it), in order."""
    body = await _gateway(
        "/api/internal/documents/access",
        {
            "actorUserId": c.user_id,
            "items": [{"kind": kind, "id": rid} for kind, rid in items],
        },
    )
    return list(body.get("items") or [])


async def _item(
    c: Call, rid: str, kinds: tuple[str, ...] = ("source_file", "material")
) -> dict[str, Any]:
    """The access row of the item rid names among kinds, readable by the actor."""
    for row in await _access(c, [(kind, rid) for kind in kinds]):
        if row.get("canRead"):
            return row
    raise not_found()


async def _inspect(c: Call, rid: str, **query: Any) -> dict[str, Any]:
    """The inspect route's read of an item, as account chat asks it."""
    kind = query.pop("kind", "material")
    return await _gateway(
        "/api/internal/documents/inspect",
        {"scope": "account", "userId": c.user_id, "target": {"kind": kind, "id": rid}}
        | query,
    )


# -------------------------------------------------------------------- sizes


def _cost(text: str) -> int:
    """text's bytes in the gateway's JSON: escapes, and <, > and & as
    \\u003c."""
    return (
        len(json.dumps(text, ensure_ascii=False).encode())
        + 5 * sum(text.count(ch) for ch in "<>&")
        + 1
    )


CUT = "\n[cut: this block is longer than one result; fetch with its block_id reads it whole]"


def _cut(text: str, budget: int) -> str:
    """The start of text alone over a page, marked cut, within budget as
    _cost counts it: the rest of the read still comes back."""
    n = len(text)
    while n and _cost(text[:n] + CUT) > budget:
        n = n * budget // _cost(text[:n] + CUT) * 9 // 10
    return text[:n] + CUT


def _fit_item(item: dict[str, Any], budget: int) -> dict[str, Any]:
    """A quiz question or card whole, or when its JSON alone is over a page,
    its id with the start of that JSON, marked cut."""
    raw = _compact(item)
    if _cost(raw) <= budget:
        return item
    stub: dict[str, Any] = {"id": item.get("id"), "cut": True, "json": raw}
    n = len(raw)
    while _cost(_compact(stub)) > budget:
        n = n * budget // _cost(_compact(stub)) * 9 // 10
        stub["json"] = raw[:n]
    return stub


def _cursor(value: Any) -> int:
    if value is None:
        return 0
    try:
        start = int(value)
    except (TypeError, ValueError):
        start = -1
    if start < 0:
        raise Refused("The cursor is not one this read gave.")
    return start


def _compact(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _authored(author: dict[str, str] | None, c: Call) -> dict[str, Any]:
    """Who wrote or uploaded an item and whether that is the caller, so the
    client can tell other people's text from its user's (§8)."""
    out: dict[str, Any] = {"by_you": bool(author) and author["id"] == c.user_id}
    if author:
        out["author"] = author
    return out


def _place(row: dict[str, Any]) -> dict[str, Any]:
    """Where an item lives and whether the user may edit it."""
    return {
        "workspace_id": row.get("workspaceId") or "",
        "workspace_name": row.get("workspaceName") or "",
        "can_edit": bool(row.get("canEdit")),
    }


# ------------------------------------------------------------------- search


async def _search(args: dict[str, Any], c: Call) -> dict[str, Any]:
    """Hybrid content search across the actor's account scope, as account
    chat's search_files_content runs it (§5 row 3), in ChatGPT's search shape.
    One query flags the hits whose item has edits the index lacks, in place of
    the harness's per-item change loads."""
    query = str(args["query"]).strip()
    if not query:
        raise Refused("search needs a query.")
    ids = list(dict.fromkeys(args.get("file_ids") or []))
    if ids:
        rows = await _access(
            c, [(kind, rid) for rid in ids for kind in ("source_file", "material")]
        )
        readable = {row["id"] for row in rows if row.get("canRead")}
        for rid in ids:
            if rid not in readable:
                raise Refused(f'{NOT_FOUND}: "{rid}"', code="unavailable_target")
    passages = await search_account(
        user_id=c.user_id,
        workspace_ids=list(c.scope.workspace_ids),
        query=query,
        file_ids=ids or None,
    )
    labelled = await tools.label_passages(c.context(), passages)
    files = [p.file_id for p in labelled if p.kind != "material"]
    materials = [p.file_id for p in labelled if p.kind == "material"]
    flagged = await store.unindexed_items(files, materials)
    authors = await store.item_authors(files, materials)
    results = []
    for p in labelled:
        kind = "note" if p.kind == "material" else "file"
        hit: dict[str, Any] = {
            "id": p.file_id,
            "title": p.file_name,
            "url": c.url("material" if kind == "note" else "source_file", p.file_id),
            "kind": kind,
            "text": p.text,
            "workspace_id": p.workspace_id or "",
            "workspace_name": p.workspace_name,
            "topic_id": p.topic_id,
            "topic_name": p.topic_name,
            "section": p.section_path,
        }
        if p.page_start:
            hit["pages"] = [p.page_start, p.page_end or p.page_start]
        if p.rerank_score is not None:
            hit["score"] = round(p.rerank_score, 2)
        if kind == "file":
            # fetch reads on from this passage.
            hit["cursor"] = str(p.chunk_idx)
        if p.file_id in flagged:
            hit["has_unindexed_edits"] = True
        hit |= _authored(authors.get(p.file_id), c)
        results.append({k: v for k, v in hit.items() if v != ""})
        c.touch(p.workspace_id)
    return {"results": results}


# -------------------------------------------------------------------- fetch


async def _fetch(args: dict[str, Any], c: Call) -> dict[str, Any]:
    """One item's content (§5 row 4): a file's text as indexed, a note's
    blocks as the inspect route has them now, a quiz's or set's items in the
    stored format (keys only for its editors, which the route decides). The
    gateway reads Plate JSON, comments, annotations and canvases itself."""
    if args.get("format") == "plate" or args.get("part") not in (None, "content"):
        raise Refused("The gateway reads format plate, comments and annotations.")
    rid = str(args["id"])
    block_id = args.get("block_id")
    # A block read's cursor carries its text's mark (_fetch_block).
    start = 0 if block_id else _cursor(args.get("cursor"))
    row = await _item(c, rid)
    if block_id and (
        row["kind"] == "source_file" or row.get("materialKind") == "flashcards"
    ):
        raise Refused("block_id reads one block of a note or one question of a quiz.")
    if block_id:
        out = await _fetch_block(c, row, str(block_id), args.get("cursor"))
    elif row["kind"] == "source_file":
        out = await _fetch_file(c, row, start)
    elif row.get("materialKind") in ("quiz", "flashcards"):
        out = await _fetch_items(c, row, start)
    else:
        out = await _fetch_note(c, row, start)
    authors = await store.item_authors(
        [rid] if row["kind"] == "source_file" else [],
        [rid] if row["kind"] == "material" else [],
    )
    out["metadata"] |= _authored(authors.get(rid), c)
    c.touch(
        row.get("workspaceId"),
        "file" if row["kind"] == "source_file" else "material",
        rid,
    )
    return out


def _passage(row: dict[str, Any], previous: str) -> str:
    """One indexed passage under its number, pages and heading path, without
    the words it carries over from the passage before it."""
    head = [f"passage {row['chunk_idx']}"]
    first, last = row.get("page_start"), row.get("page_end")
    if first:
        head.append(
            f"page {first}" if not last or last == first else f"pages {first}-{last}"
        )
    if row.get("section_path"):
        head.append(str(row["section_path"]))
    text = strip_carried(previous, row["text"]) if previous else row["text"]
    return f"[{' · '.join(head)}]\n{text}"


async def _fetch_file(c: Call, row: dict[str, Any], start: int) -> dict[str, Any]:
    rid, where = row["id"], row.get("workspaceId") or None
    parts: list[str] = []
    title, previous, next_cursor, used = "", "", "", 0
    position = start
    while not next_cursor:
        batch = await store.read_file_range(
            workspace_id=where, file_id=rid, start=position, count=FILE_BATCH
        )
        for passage in batch:
            text = _passage(passage, previous)
            if parts and used + _cost(text) > TEXT_BUDGET:
                next_cursor = str(passage["chunk_idx"])
                break
            parts.append(text)
            used += _cost(text)
            title, previous = passage["file_name"], passage["text"]
        if len(batch) < FILE_BATCH:
            break
        position = batch[-1]["chunk_idx"] + 1
    if not parts:
        if start:
            raise Refused("The cursor is past the file's end.")
        raise Refused(
            "This file has no text to read yet: it may still be processing "
            "(list_files shows its status) or hold no text. download_file gets its "
            "bytes to read yourself; view_pages shows a PDF's or an image's pages to "
            "a client that cannot download."
        )
    out: dict[str, Any] = {
        "id": rid,
        "title": title,
        "url": c.url("source_file", rid),
        "kind": "file",
        "text": "\n\n".join(parts),
        "metadata": {"format": row.get("format") or "", **_place(row)},
    }
    if next_cursor:
        out["next_cursor"] = next_cursor
    return out


def _block_json(printed: str, whole: bool) -> str:
    """A figure's or table view's block JSON: whole for a block_id read (Epo
    2026-12-05), else as the chat's inspect shows it, summed up past
    tools.FIGURE_JSON_CHARS with a pointer to the whole read."""
    if whole:
        try:
            return _compact(json.loads(printed))
        except ValueError:
            return printed
    view = tools._figure_view(printed)
    if view.endswith(" characters of JSON)"):  # _figure_view's summary
        counts = _list_counts(printed)
        view += f"; {counts}" if counts else ""
        view += "; fetch with this block_id reads it whole"
    return view


def _list_counts(printed: str) -> str:
    """A summed-up table view's sizes, "120 rows, 5 columns, 2 views"."""
    try:
        block = json.loads(printed)
    except ValueError:
        return ""
    if not isinstance(block, dict):
        return ""
    return ", ".join(
        f"{len(block[key])} {key}"
        for key in ("rows", "columns", "views")
        if isinstance(block.get(key), list)
    )


# markdownConvert.ts's SMALL_FIGURE_WIDTH: the width the title "small" sets.
SMALL_WIDTH = "50%"


def _placed(media: dict[str, Any]) -> str:
    """The markdown that places an image or audio clip, its caption as the
    alt text; a half-width image carries the title "small", as the converter
    reads it back."""
    small = ' "small"' if media.get("width") == SMALL_WIDTH else ""
    return f"![{media.get('caption') or ''}](asset:{media.get('assetId')}{small})"


def _block(block: dict[str, Any], whole: bool = False) -> str:
    """A note block as fetch shows it: ``[id] (type) text``, its children
    indented, a figure's or table view's JSON (summed up past 5,000
    characters, as the chat's inspect does, unless whole), its caption, an
    embedded quiz's or set's id. An image or audio clip shows as the markdown
    that places it, ``![caption](asset:<id>)`` (Epo 2026-12-02; audio
    2026-12-05), its caption as the alt text the converter reads back, and
    so does each one inside columns, a callout or a table, under its
    block."""
    props = block.get("properties") or {}
    flags = " [media]" if props.get("media") else ""
    text = block.get("text") or ""
    image = block.get("type") in ("img", "audio") and props.get("assetId")
    if image:
        flags, text = "", _placed(props)
    lines = [f"[{block.get('id')}] ({block.get('type')}){flags} {text}"]
    for child in block.get("children") or []:
        lines.append(
            f"    [{child.get('id')}] ({child.get('type')}) {child.get('text') or ''}"
        )
    if props.get("block") is not None:
        lines.append(f"    block: {_block_json(str(props['block']), whole)}")
    if props.get("caption") and not image:
        lines.append(f"    caption: {props['caption']}")
    for nested in block.get("images") or []:
        lines.append(
            f"    [{nested.get('id')}] ({nested.get('type') or 'img'}) {_placed(nested)}"
        )
    if props.get("refKind"):
        if props.get("materialId"):
            lines.append(
                f"    embedded {props['refKind']} id={props['materialId']}: fetch reads it"
            )
        else:
            lines.append(f"    embedded {props['refKind']}, not created yet")
    return "\n".join(lines)


async def _fetch_note(c: Call, row: dict[str, Any], start: int) -> dict[str, Any]:
    rid = row["id"]
    body = await _inspect(c, rid, start=start, count=INSPECT_PAGE, assets=True)
    blocks = body.get("blocks") or []
    if not blocks and start:
        raise Refused("The cursor is past the note's end.")
    lines: list[str] = []
    used = 0
    for block in blocks:
        text = _block(block)
        if lines and used + _cost(text) > TEXT_BUDGET:
            break
        if _cost(text) > TEXT_BUDGET:
            text = _cut(text, TEXT_BUDGET)
        lines.append(text)
        used += _cost(text)
    shown = start + len(lines)
    out: dict[str, Any] = {
        "id": rid,
        "title": body.get("title") or "",
        "url": c.url("material", rid),
        "kind": row.get("materialKind") or "note",
        "text": "\n".join(lines),
        "metadata": {"format": "blocks", "blocks": body.get("total"), **_place(row)},
    }
    if len(lines) < len(blocks) or body.get("nextStart") is not None:
        out["next_cursor"] = str(shown)
    return out


def _mark(text: str) -> str:
    """A short hash of a block's text, so a later page knows it is the same."""
    return hashlib.sha256(text.encode()).hexdigest()[:12]


async def _fetch_block(
    c: Call, row: dict[str, Any], block_id: str, cursor: Any
) -> dict[str, Any]:
    """One top-level block of a note as fetch shows it, its figure's or table
    view's JSON whole, a page at a time (Epo 2026-12-05), or one question of
    a quiz as its stored JSON (Epo 2026-12-15), for a question past a page.
    The cursor is ``<offset>.<mark>``: where in the text the page starts, and
    that text's mark, so a block someone changed between pages is refused
    rather than joined from two versions."""
    rid = row["id"]
    quiz = row.get("materialKind") == "quiz"
    if quiz:
        title, items = await _stored_items(c, rid)
        question = next((q for q in items if str(q.get("id")) == block_id), None)
        if question is None:
            raise Refused(
                f"The quiz has no question {block_id}; fetch it for its question ids."
            )
        text = _compact(question)
    else:
        title, found, at = "", None, 0
        while found is None and at is not None:
            body = await _inspect(
                c, rid, start=int(at), count=INSPECT_PAGE, assets=True
            )
            title = body.get("title") or title
            blocks = body.get("blocks") or []
            found = next((b for b in blocks if str(b.get("id")) == block_id), None)
            at = body.get("nextStart")
        if found is None:
            raise Refused(
                f"The note has no top-level block {block_id}; fetch it for its block ids."
            )
        text = _block(found, whole=True)
    start = 0
    if cursor is not None:
        at, _, mark = str(cursor).partition(".")
        if not at.isdigit() or not mark:
            raise Refused("The cursor is not one this read gave.")
        if mark != _mark(text):
            raise Refused(
                "The block changed since the last page: read it again without a cursor."
            )
        start = int(at)
        if start >= len(text):
            raise Refused("The cursor is past the block's end.")
    page = text[start:]
    n = len(page)
    while _cost(page[:n]) > TEXT_BUDGET:
        n = n * TEXT_BUDGET // _cost(page[:n]) * 9 // 10
    out: dict[str, Any] = {
        "id": rid,
        "title": title,
        "url": c.url("material", rid),
        "kind": row.get("materialKind") or "note",
        "text": page[:n],
        "metadata": {
            "format": "questions" if quiz else "blocks",
            "block_id": block_id,
            **_place(row),
        },
    }
    if start + n < len(text):
        out["next_cursor"] = f"{start + n}.{_mark(text)}"
    return out


async def _stored_items(c: Call, rid: str) -> tuple[str, list[dict[str, Any]]]:
    """A quiz's questions in the stored format or a set's cards ({id, front,
    back} and each face's visual: image and backImage asset ids, film and
    backFilm file ids) as the inspect route has them now, read whole, with the
    title."""
    title, items, at = "", [], 0
    while True:
        body = await _inspect(c, rid, start=at, count=INSPECT_PAGE, assets=True)
        title = body.get("title") or title
        for block in body.get("blocks") or []:
            for child in block.get("children") or []:
                if child.get("type") == "quiz_question":
                    question = json.loads(child["text"])
                    question.setdefault("id", child.get("id"))
                    items.append(question)
                elif child.get("type") == "flashcard":
                    sides = json.loads(child["text"])
                    card = {
                        "id": child.get("id"),
                        "front": sides["front"],
                        "back": sides["back"],
                    }
                    # Each face's picture or film (Epo 2026-12-05, 2026-12-18).
                    for key in CARD_VISUALS:
                        if child.get(key):
                            card[key] = child[key]
                    items.append(card)
        if body.get("nextStart") is None:
            return title, items
        at = int(body["nextStart"])


async def _fetch_items(c: Call, row: dict[str, Any], start: int) -> dict[str, Any]:
    """A quiz's questions or a set's cards as JSON, read whole from the
    inspect route and paged by item."""
    rid, kind = row["id"], row["materialKind"]
    title, items = await _stored_items(c, rid)
    if start > len(items) or (start and start == len(items)):
        raise Refused(f"The cursor is past the {kind}'s end.")
    page: list[Any] = []
    used = 2
    for item in items[start:]:
        cost = _cost(_compact(item))
        if page and used + cost > TEXT_BUDGET:
            break
        if cost > TEXT_BUDGET - used:
            item = _fit_item(item, TEXT_BUDGET - used)
            cost = _cost(_compact(item))
        page.append(item)
        used += cost
    out: dict[str, Any] = {
        "id": rid,
        "title": title,
        "url": c.url("material", rid),
        "kind": kind,
        "text": _compact(page),
        "metadata": {
            "format": "questions" if kind == "quiz" else "cards",
            "count": len(items),
            **_place(row),
        },
    }
    if start + len(page) < len(items):
        out["next_cursor"] = str(start + len(page))
    return out


# --------------------------------------------------------------- view_pages


async def _source(c: Call, rid: str) -> tuple[dict[str, Any], dict[str, Any]]:
    """A file's access row and its page source, readable by the actor."""
    row = await _item(c, rid, ("source_file",))
    source = await store.file_page_source(row.get("workspaceId") or None, rid)
    if source is None:
        raise not_found()
    return row, source


async def _view_pages(args: dict[str, Any], c: Call) -> dict[str, Any]:
    """Up to four pages of a PDF or an image file as JPEGs, any page (D6, §5
    row 5); Office files have no page view, so nothing here starts
    LibreOffice."""
    rid = str(args["file_id"])
    row, source = await _source(c, rid)
    if capture.is_office(source):
        raise Refused(
            "view_pages: a Word, Excel or PowerPoint file has no page view: "
            "download it with download_file and read it yourself, or read its "
            "text with fetch",
            code="unsupported_format",
        )
    where = row.get("workspaceId") or None
    shown = []
    # One page after another: the first downloads the PDF the rest render from.
    for page in args["pages"]:
        try:
            jpeg, _box, (width, height) = await capture.render_file(
                where, rid, page, None, cfg.capture_max_edge
            )
        except capture.CaptureUnavailable as exc:
            raise Refused(f"view_pages: {exc}", code=exc.code) from exc
        except ValueError as exc:
            raise Refused(f"view_pages: page {page}: {exc}") from exc
        c.images.append(
            {"data": base64.b64encode(jpeg).decode(), "mimeType": "image/jpeg"}
        )
        shown.append({"page": page, "width": width, "height": height})
    c.touch(where, "file", rid, [p["page"] for p in shown])
    return {
        "id": rid,
        "title": source["name"],
        "url": c.url("source_file", rid),
        "kind": source["kind"],
        "pages": shown,
    }


# ------------------------------------------------------------------- writes
#
# The writes (§5 rows 11–14) run on the internal create and edit routes the
# chat's writes use, naming the MCP actor in place of a chat turn
# (internal_actor.go), so the app's role and account checks decide and what a
# call creates derives from its call id there. A transient failure retries the
# same call, which Go answers from its receipt; a refusal is not retried, and
# nothing undoes a write (D14).

# How long one try of a write waits, as the chat's do.
WRITE_TIMEOUT = 10
# Go's 403s that say why a write was refused, as the chat passes them: the
# connection's, the chat's no-permission and workspace-limit codes, the plan's
# limits and the account's states. Each passes on as it reads, with what the
# agent should do next (the gateway's refusalGuidance holds the same for its
# own tools). Any other 403, and every 404, reads as not found or not allowed.
REFUSAL_GUIDANCE = {
    "connection_revoked": "",
    "connection_lapsed": "",
    "permission_denied": "The user can view this but not edit it. Do not retry; tell the user.",
    "workspace_limit_exceeded": "The user already has as many workspaces as their plan allows, so none was made. Tell the user.",
    "storage_quota_exceeded": "The user's storage is full. Tell the user: they can free space or upgrade.",
    "files_limit_exceeded": "The workspace holds as many files as its plan allows. Tell the user.",
    "llm_credits_exhausted": "The user's AI credits are used up. Tell the user: they can add credits in Capy or wait for the next period.",
    "account_over_quota": "The user's account is over its storage plan, so it is read-only until they free space or upgrade. Tell the user.",
    "account_suspended": "The user's account cannot make changes. Tell the user.",
    "account_deleted": "The user's account cannot make changes. Tell the user.",
    "account_deletion_pending": "The user's account cannot make changes. Tell the user.",
    "account_locked": "The user's account cannot make changes. Tell the user.",
}


def _actor(c: Call) -> dict[str, Any]:
    """Who an internal write is for: the actor's account scope and its MCP
    call, signed by the gateway."""
    return {
        "scope": "account",
        "userId": c.user_id,
        "mcp": {
            "connectionId": c.connection_id,
            "callId": c.call_id,
            "tool": c.tool,
            "callToken": c.call_token,
        },
    }


def _new_ids(c: Call, prefix: str) -> Callable[[], str]:
    """The ids of a call's new questions (q_) or cards (c_), in order, derived
    from its call id as a chat call's are from its message and tool call."""
    counter = itertools.count()
    return lambda: questions.question_id("", c.call_id, next(counter)).replace(
        "q_", prefix, 1
    )


def _post_write(path: str, payload: dict[str, Any]) -> requests.Response:
    return requests.post(
        tools._material_url(path),
        headers=tools._material_headers(),
        data=json.dumps(payload),
        timeout=WRITE_TIMEOUT,
    )


async def _write(path: str, payload: dict[str, Any]) -> dict[str, Any]:
    """One internal write's receipt; a Refused for what the agent can change;
    an error when no try answered, since the write may have landed (the
    gateway then leaves its activity unknown)."""
    last: Exception | None = None
    for attempt in range(tools._POST_ATTEMPTS):
        try:
            resp = await asyncio.to_thread(_post_write, path, payload)
        except requests.RequestException as exc:
            last = exc
        else:
            if resp.status_code < 300:
                body = resp.json()
                if body.get("outcome") != "succeeded" or not isinstance(
                    body.get("effect"), dict
                ):
                    raise RuntimeError(f"{path}: receipt {body.get('outcome')}")
                return body
            # A wrong pipeline secret (401) fails like an outage, untried again.
            if resp.status_code != 401 and not tools._is_transient(
                None, resp.status_code
            ):
                raise _write_refused(resp)
            last = requests.HTTPError(
                f"{path} answered {resp.status_code}", response=resp
            )
            if resp.status_code == 401:
                break
        if attempt < tools._POST_ATTEMPTS - 1:
            await asyncio.sleep(0.25 * 2**attempt)
    raise RuntimeError(f"{path}: no try answered; the write may have landed") from last


def _write_refused(resp: requests.Response) -> Refused:
    """A write route's refusal: 404 and 403 read as not found or not
    allowed, except a 403 that says why (REFUSAL_GUIDANCE); a stale edit says
    what its target holds now."""
    try:
        body = resp.json()
    except ValueError:
        body = {}
    body = body if isinstance(body, dict) else {}
    code = str(body.get("code") or "")
    message = str(body.get("message") or "") or f"status {resp.status_code}"
    if resp.status_code == 403 and code in REFUSAL_GUIDANCE:
        guidance = REFUSAL_GUIDANCE[code]
        return Refused(
            f"{message}\n{guidance}" if guidance else message, status=403, code=code
        )
    if resp.status_code in (403, 404):
        return not_found()
    now = _now(body.get("details"))
    return Refused(
        f"{message}\n{now}" if now else message, code=code or "invalid_input"
    )


def _now(details: Any) -> str:
    """A refused edit's target as it is now, so the agent can send it again
    without another fetch: the block's text, or the note's blocks for an id
    that is gone."""
    if not isinstance(details, dict):
        return ""
    block = details.get("block")
    if isinstance(block, dict):
        text = str(block.get("text") or "")
        cut = tools.SHOWN_BLOCK_CHARS
        if len(text) > cut:
            text = (
                text[:cut] + f" … ({len(text) - cut} more characters; fetch reads them)"
            )
        return f"Block {block.get('id')} ({block.get('type')}) now reads:\n{text}"
    blocks = details.get("blocks")
    if not isinstance(blocks, list):
        return ""
    lines = [
        f"[{b.get('id')}] ({b.get('type')}) {b.get('text')}"
        for b in blocks
        if isinstance(b, dict)
    ]
    more = int(details.get("total") or len(lines)) - len(lines)
    tail = f"\n… {more} more; fetch reads them" if more > 0 else ""
    return "The note's blocks now, with the start of each:\n" + "\n".join(lines) + tail


def _wrote(operation: str, workspace_id: str, item_id: str) -> dict[str, str]:
    """What the activity row names: create_material or edit_document (the
    internal route that ran), its workspace and the material (none for a
    create that has not answered)."""
    return {
        "operation": operation,
        "workspaceId": workspace_id,
        "itemKind": "material" if item_id else "",
        "itemId": item_id,
    }


def _made(
    c: Call, body: dict[str, Any], kind: str, workspace_id: str
) -> dict[str, Any]:
    """A create's result: the material its receipt names and where it is."""
    resource = body["effect"].get("resource") or {}
    rid = str(resource.get("id") or "")
    return {
        "id": rid,
        "title": resource.get("title") or "",
        "url": c.url("material", rid),
        "kind": kind,
        "workspace_id": workspace_id,
        "created": True,
    }


def _destination(args: dict[str, Any], what: str) -> dict[str, Any]:
    """Where a create lands: a workspace, or outside workspaces for "none";
    a topic only in a workspace. The route checks the user edits there."""
    workspace = args.get("workspace_id")
    if not workspace:
        raise Refused(f'To create {what}, name workspace_id: a workspace or "none".')
    if workspace != "none":
        return {"workspaceId": workspace, "topicId": args.get("topic_id") or ""}
    if args.get("topic_id"):
        raise Refused(
            "topic_id needs a workspace: items outside workspaces have no topics."
        )
    return {"topicId": ""}


def _title(args: dict[str, Any], what: str) -> str:
    title = str(args.get("title") or "").strip()
    if not title:
        raise Refused(f"To create {what}, give it a title.")
    return title


def _existing(args: dict[str, Any], key: str, what: str) -> None:
    """A call naming an existing item takes no create arguments."""
    given = [k for k in ("workspace_id", "title", "topic_id") if k in args]
    if given:
        raise Refused(
            f"{', '.join(given)}: only to create {what}; {key} names one that exists."
        )


def _kind_name(kind: str) -> str:
    return "flashcard set" if kind == "flashcards" else kind or "file"


async def _material(c: Call, rid: str, kind: str, key: str) -> dict[str, Any]:
    """The access row of a material of kind the actor can read."""
    row = await _item(c, rid, ("material",))
    if row.get("materialKind") != kind:
        found = _kind_name(str(row.get("materialKind") or ""))
        raise Refused(f"{key}: {rid} is a {found}, not a {_kind_name(kind)}.")
    return row


async def _create_note(args: dict[str, Any], c: Call) -> dict[str, Any]:
    """A note from markdown (§5 row 11) through account chat's create, which
    converts it with the editor's importer and creates its fenced quizzes and
    sets beside it."""
    place = _destination(args, "a note")
    title = _title(args, "a note")
    c.aim = _wrote("create_material", place.get("workspaceId", ""), "")
    body = await _write(
        "/api/internal/materials",
        {
            **_actor(c),
            **place,
            "kind": "note",
            "title": title,
            "content": args["markdown"],
            "sources": [],
        },
    )
    out = _made(c, body, "note", place.get("workspaceId", ""))
    out["block_ids"] = list(body["effect"].get("blockIds") or [])
    if body.get("notice"):
        out["notice"] = body["notice"]
    c.wrote = _wrote("create_material", out["workspace_id"], out["id"])
    return out


def _blocks(question: dict[str, Any]) -> list[list[Any]]:
    """A question's block lists: its stem, its groups' and its parts' blocks
    and solutions (Go's questions.blockLists)."""
    lists = [question.get("stem")]
    lists += [
        g.get("blocks") for g in question.get("groups") or [] if isinstance(g, dict)
    ]
    for part in question.get("parts") or []:
        if isinstance(part, dict):
            lists += [part.get("blocks"), part.get("solution")]
    return [blocks for blocks in lists if isinstance(blocks, list)]


def _question_assets(question: dict[str, Any]) -> list[str]:
    """The editor assets a stored question names: its images, its drawn
    canvases' boards and pictures with the pictures on their boards (by their
    ids on the board), and its parts' drawn sample answers (Go's
    questions.AssetIDs)."""

    def named(*values: Any) -> list[str]:
        return [v for v in values if isinstance(v, str) and v]

    ids: list[str] = []
    for blocks in _blocks(question):
        for block in blocks:
            if not isinstance(block, dict):
                continue
            image = block.get("image")
            if block.get("type") == "image" and isinstance(image, dict):
                ids += named(image.get("assetId"))
            if (
                block.get("type") == "canvas"
                and len(named(block.get("board"), image)) == 2
            ):
                ids += named(block.get("board"), image)
                pictures = block.get("pictures")
                if isinstance(pictures, dict):
                    ids += named(*(pictures[k] for k in sorted(pictures)))
    for part in question.get("parts") or []:
        answer = part.get("answer") if isinstance(part, dict) else None
        sample = answer.get("sample") if isinstance(answer, dict) else None
        if answer and answer.get("type") == "canvas" and isinstance(sample, dict):
            pair = named(sample.get("board"), sample.get("image"))
            ids += pair if len(pair) == 2 else []
    return ids


def _canvas_pictures(question: dict[str, Any]) -> list[str]:
    """The assets of the pictures on a question's drawn canvases."""
    ids: list[str] = []
    for blocks in _blocks(question):
        for block in blocks:
            pictures = block.get("pictures") if isinstance(block, dict) else None
            if isinstance(pictures, dict) and block.get("type") == "canvas":
                ids += [v for v in pictures.values() if isinstance(v, str) and v]
    return ids


async def _quiz_assets(quiz_id: str | None, sent: list[dict[str, Any]]) -> None:
    """Every asset the questions name is one of the quiz's own; a new quiz
    has none yet."""
    named = list(dict.fromkeys(a for q in sent for a in _question_assets(q)))
    if not named:
        return
    if quiz_id is None:
        raise Refused(
            "A new quiz has no images yet: create it without them, upload each with "
            "create_upload_link and the quiz's id as material_id, then add the "
            "questions naming the asset ids it returns."
        )
    held = await store.material_asset_ids(quiz_id, named)
    missing = [a for a in named if a not in held]
    # A canvas picture whose asset is gone stays named, shown as missing
    # (Epo 2026-12-10: a save never fails on a reference it cannot resolve);
    # one that is someone else's is still refused.
    pictures = {a for q in sent for a in _canvas_pictures(q)}
    if missing and pictures & set(missing):
        found = await store.existing_asset_ids([a for a in missing if a in pictures])
        missing = [a for a in missing if a not in pictures or a in found]
    if missing:
        raise Refused(
            f"Not an image of quiz {quiz_id}: {', '.join(missing)}. Upload each with "
            f"create_upload_link and material_id {quiz_id}, then name the asset id it returns."
        )


# A card's visual slots as inspect names them: each face's picture, then each
# face's film.
CARD_VISUALS = ("image", "backImage", "film", "backFilm")

# A card's picture field, its card command key, the film its face may hold
# instead, and the face.
CARD_PICTURES = (
    ("image", "image", "film", "front"),
    ("backImage", "back_image", "backFilm", "back"),
)


async def _card_images(set_id: str | None, cards: list[dict[str, Any]]) -> None:
    """Every image the cards name, on either face, is one of the set's own
    images (Epo 2026-12-05, card images; 2026-12-18, back too); a new set has
    none yet."""
    named = list(
        dict.fromkeys(k[key] for k in cards for key, *_ in CARD_PICTURES if k.get(key))
    )
    if not named:
        return
    if set_id is None:
        raise Refused(
            "A new set has no images yet: create it without them, upload each with "
            "create_upload_link and the set's id as material_id, then add or replace "
            "the cards with set_id, naming the asset ids it returns as image or backImage."
        )
    held = await store.material_asset_ids(set_id, named, purpose="image")
    missing = [a for a in named if a not in held]
    if missing:
        raise Refused(
            f"Not an image of set {set_id}: {', '.join(missing)}. Upload each with "
            f"create_upload_link and material_id {set_id}, then name the asset id it returns."
        )


async def _save_questions(args: dict[str, Any], c: Call) -> dict[str, Any]:
    """Create a quiz, or add and replace questions of one (§5 row 12), in
    the stored format: a question naming one of the quiz's ids replaces it,
    the rest are added with ids from the call id, in order after
    after_question_id or at the end. An added question's parts get fresh ids
    too: answers are keyed by part id, so part ids are unique across a quiz
    (Epo 2026-12-03, "Tool renames them")."""
    sent = [dict(q) for q in args["questions"]]
    new_id = _new_ids(c, "q_")
    new_part = _new_ids(c, "p_")
    # Capy's ids for added questions and parts, each named as it was sent, so
    # a refusal names what the agent wrote rather than ids it never saw.
    as_sent: dict[str, str] = {}

    def added(question: dict[str, Any], i: int) -> dict[str, Any]:
        parts = []
        for j, part in enumerate(question.get("parts") or []):
            fresh = new_part()
            where, sid = f"questions[{i}].parts[{j}]", part.get("id")
            as_sent[fresh] = (
                f'"{sid}" ({where})' if isinstance(sid, str) and sid else where
            )
            parts.append({**part, "id": fresh})
        fresh = new_id()
        # "question q_…: …" reads "questions[1]: …"; first, as it holds the id.
        as_sent[f"question {fresh}"] = as_sent[fresh] = f"questions[{i}]"
        return {**question, "id": fresh, "parts": parts}

    async def write(path: str, payload: dict[str, Any]) -> dict[str, Any]:
        try:
            return await _write(path, payload)
        except Refused as refused:
            message = str(refused)
            for fresh, name in as_sent.items():
                message = message.replace(fresh, name)
            raise Refused(message, status=refused.status, code=refused.code) from None

    quiz_id = args.get("quiz_id")
    if not quiz_id:
        if "after_question_id" in args:
            raise Refused("after_question_id goes with quiz_id.")
        place = _destination(args, "a quiz")
        title = _title(args, "a quiz")
        await _quiz_assets(None, sent)
        written = [added(q, i) for i, q in enumerate(sent)]
        c.aim = _wrote("create_material", place.get("workspaceId", ""), "")
        body = await write(
            "/api/internal/materials",
            {
                **_actor(c),
                **place,
                "kind": "quiz",
                "title": title,
                "questions": written,
                "sources": [],
            },
        )
        out = _made(c, body, "quiz", place.get("workspaceId", ""))
        out["questions"] = [_shown(q, replaced=False) for q in written]
        c.wrote = _wrote("create_material", out["workspace_id"], out["id"])
        return out
    _existing(args, "quiz_id", "a quiz")
    row = await _material(c, quiz_id, "quiz", "quiz_id")
    title, quiz = await _stored_items(c, quiz_id)
    ids = [str(q.get("id")) for q in quiz]
    after = args.get("after_question_id")
    if after is not None and after not in ids:
        raise Refused(
            f"after_question_id: {after} is not a question of quiz {quiz_id}."
        )
    anchor = after if after is not None else (ids[-1] if ids else None)
    commands: list[dict[str, Any]] = []
    shown: list[dict[str, Any]] = []
    for i, question in enumerate(sent):
        qid = question.get("id")
        if qid in ids:
            if any(s["id"] == qid and s["replaced"] for s in shown):
                raise Refused(f"questions[{i}]: question {qid} is replaced twice.")
            commands.append(
                {"type": "replace_question", "question_id": qid, "question": question}
            )
            shown.append(_shown(question, replaced=True))
            continue
        fresh = added(question, i)
        commands.append(
            {"type": "add_question", "question": fresh, "after_question_id": anchor}
        )
        anchor = fresh["id"]
        shown.append(_shown(fresh, replaced=False))
    await _quiz_assets(quiz_id, sent)
    c.aim = _wrote("edit_document", row.get("workspaceId") or "", quiz_id)
    body = await write(
        "/api/internal/documents/edit",
        {
            **_actor(c),
            "target": {"kind": "material", "id": quiz_id},
            "commands": commands,
        },
    )
    workspace = row.get("workspaceId") or ""
    c.wrote = _wrote("edit_document", workspace, quiz_id)
    resource = body["effect"].get("resource") or {}
    return {
        "id": quiz_id,
        "title": resource.get("title") or title,
        "url": c.url("material", quiz_id),
        "kind": "quiz",
        "workspace_id": workspace,
        "created": False,
        "questions": shown,
    }


def _shown(question: dict[str, Any], *, replaced: bool) -> dict[str, Any]:
    """A saved question as the result names it: its id, its parts' ids in
    order, and whether it replaced one."""
    parts = [str(p.get("id")) for p in question.get("parts") or []]
    return {"id": question["id"], "parts": parts, "replaced": replaced}


async def _save_flashcards(args: dict[str, Any], c: Call) -> dict[str, Any]:
    """Create a flashcard set, or add and replace cards of one (§5 row 13): a
    card naming one of the set's ids replaces its front and back, expecting
    them as a read now has them; the rest are added at the end with ids from
    the call id."""
    cards = args["cards"]
    for i, card in enumerate(cards):
        for key, _, film, face in CARD_PICTURES:
            if card.get(key) and card.get(film):
                raise Refused(f"cards[{i}]: choose one image or film on the {face}.")
    set_id = args.get("set_id")
    if not set_id:
        await _card_images(None, cards)
        place = _destination(args, "a set")
        title = _title(args, "a set")
        c.aim = _wrote("create_material", place.get("workspaceId", ""), "")
        body = await _write(
            "/api/internal/materials",
            {
                **_actor(c),
                **place,
                "kind": "flashcards",
                "title": title,
                "cards": [
                    {
                        key: k[key]
                        for key in ("front", "back", "film", "backFilm")
                        if k.get(key) is not None
                    }
                    for k in cards
                ],
                "sources": [],
            },
        )
        out = _made(c, body, "flashcards", place.get("workspaceId", ""))
        out["card_count"] = len(cards)
        c.wrote = _wrote("create_material", out["workspace_id"], out["id"])
        return out
    _existing(args, "set_id", "a set")
    row = await _material(c, set_id, "flashcards", "set_id")
    await _card_images(set_id, cards)
    title, held = await _stored_items(c, set_id)
    now = {card["id"]: card for card in held}
    anchor = held[-1]["id"] if held else None
    new_id = _new_ids(c, "c_")
    commands: list[dict[str, Any]] = []
    shown: list[dict[str, Any]] = []
    for i, card in enumerate(cards):
        cid = card.get("id")
        if cid in now:
            if any(s["id"] == cid for s in shown):
                raise Refused(f"cards[{i}]: card {cid} is replaced twice.")
            replace = {
                "type": "replace_card",
                "card_id": cid,
                "front": card["front"],
                "back": card["back"],
                "expected_front": now[cid]["front"],
                "expected_back": now[cid]["back"],
            }
            # Preserve omitted visuals and forward explicit clears.
            for key, command, film, face in CARD_PICTURES:
                if film in card:
                    replace["film" if film == "film" else "back_film"] = card[film]
                if card.get(key) and film not in card and now[cid].get(film):
                    raise Refused(
                        f"cards[{i}]: card {cid}'s {face} shows a film; "
                        f"its {key} cannot be set."
                    )
                if key in card:
                    replace[command] = card[key]
            commands.append(replace)
            shown.append({"id": cid, "replaced": True})
            continue
        fresh = new_id()
        add = {
            "type": "add_card",
            "card_id": fresh,
            "front": card["front"],
            "back": card["back"],
            "after_card_id": anchor,
        }
        for key, command, film, _ in CARD_PICTURES:
            if card.get(film):
                add["film" if film == "film" else "back_film"] = card[film]
            if card.get(key):
                add[command] = card[key]
        commands.append(add)
        anchor = fresh
        shown.append({"id": fresh, "replaced": False})
    c.aim = _wrote("edit_document", row.get("workspaceId") or "", set_id)
    body = await _write(
        "/api/internal/documents/edit",
        {
            **_actor(c),
            "target": {"kind": "material", "id": set_id},
            "commands": commands,
        },
    )
    workspace = row.get("workspaceId") or ""
    c.wrote = _wrote("edit_document", workspace, set_id)
    resource = body["effect"].get("resource") or {}
    return {
        "id": set_id,
        "title": resource.get("title") or title,
        "url": c.url("material", set_id),
        "kind": "flashcards",
        "workspace_id": workspace,
        "created": False,
        "cards": shown,
    }


def _words(text: str) -> str:
    return " ".join(text.split())


def _question_texts(question: dict[str, Any]) -> list[str]:
    """A question's text blocks (its stem's, groups' and parts'), as fetch
    shows them, each with its whitespace collapsed."""
    lists = [question.get("stem")]
    lists += [
        g.get("blocks") for g in question.get("groups") or [] if isinstance(g, dict)
    ]
    lists += [
        p.get("blocks") for p in question.get("parts") or [] if isinstance(p, dict)
    ]
    return [
        _words(str(b.get("text") or ""))
        for blocks in lists
        if isinstance(blocks, list)
        for b in blocks
        if isinstance(b, dict) and b.get("type") == "text"
    ]


async def _note_texts(c: Call, rid: str) -> dict[str, str]:
    """Each block's text as the inspect route has it now, by id."""
    texts: dict[str, str] = {}
    at: Any = 0
    while at is not None:
        body = await _inspect(c, rid, start=int(at), count=INSPECT_PAGE)
        for block in body.get("blocks") or []:
            texts[str(block.get("id"))] = str(block.get("text") or "")
        at = body.get("nextStart")
    return texts


# The removal each item kind takes, and the id it names.
REMOVALS = {
    "quiz": ("remove_question", "question_id"),
    "flashcards": ("remove_card", "card_id"),
}


async def _expected(
    c: Call, row: dict[str, Any], commands: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    """The commands as Go takes them, each expectation checked against what
    fetch shows now (§4): a removed question must still hold a text block
    reading its expected text (whitespace collapsed; "" for a question with
    no text block) and a removed card its front exactly, and a block's
    expected text that differs from the block's only by the whitespace at
    its ends, which fetch's line hides, expects the stored text, as the
    chat's shown views do."""
    rid, kind = row["id"], str(row.get("materialKind") or "")
    out: list[dict[str, Any]] = []
    items: dict[str, dict[str, Any]] | None = None
    blocks: dict[str, str] | None = None
    for i, command in enumerate(commands):
        if command["type"] in ("remove_question", "remove_card"):
            key = "question_id" if command["type"] == "remove_question" else "card_id"
            out.append({"type": command["type"], key: command[key]})
            if REMOVALS.get(kind) != (command["type"], key):
                continue  # the route refuses it, naming what this kind takes
            if items is None:
                items = {str(x["id"]): x for x in (await _stored_items(c, rid))[1]}
            target = items.get(str(command[key]))
            if target is None:
                raise Refused(
                    f"commands[{i}]: {command[key]} is not in this {_kind_name(kind)}."
                )
            if key == "card_id" and command["expected_front"] != target["front"]:
                raise Refused(
                    f"commands[{i}]: card {command[key]}'s front now reads:\n"
                    + target["front"]
                )
            if key == "question_id":
                # One whole text block, so a common word expects nothing; a
                # question with no text block expects "".
                expected = _words(str(command.get("expected_text") or ""))
                texts = _question_texts(target)
                matches = expected in texts if texts else expected == ""
                if not matches:
                    now = "\n".join(texts) if texts else '(no text block: expect "")'
                    raise Refused(
                        f"commands[{i}]: question {command[key]} holds no text block "
                        f"reading the expected text; its text blocks now read:\n{now}"
                    )
            continue
        if (
            command["type"] in ("replace_block", "remove_block")
            and kind not in REMOVALS
        ):
            if blocks is None:
                blocks = await _note_texts(c, rid)
            stored = blocks.get(str(command["block_id"]))
            expected = str(command["expected_text"])
            if (
                stored is not None
                and stored != expected
                and stored.strip() == expected.strip()
            ):
                command = {**command, "expected_text": stored}
        out.append(command)
    return out


async def _edit_document(args: dict[str, Any], c: Call) -> dict[str, Any]:
    """Edit a note, quiz or set (§5 row 14) through the internal edit route:
    a note's block edits, a quiz's question removals, a set's card
    removals, each expecting what fetch shows of its target."""
    rid = str(args["id"])
    row = await _item(c, rid, ("material",))
    if row.get("materialKind") == "canvas":
        raise Refused("Canvases are edited with edit_canvas.")
    commands = await _expected(c, row, [dict(x) for x in args["commands"]])
    c.aim = _wrote("edit_document", row.get("workspaceId") or "", rid)
    body = await _write(
        "/api/internal/documents/edit",
        {**_actor(c), "target": {"kind": "material", "id": rid}, "commands": commands},
    )
    effect = body["effect"]
    workspace = row.get("workspaceId") or ""
    c.wrote = _wrote("edit_document", workspace, rid)
    out: dict[str, Any] = {
        "id": rid,
        "title": (effect.get("resource") or {}).get("title") or "",
        "url": c.url("material", rid),
        "kind": row.get("materialKind") or "",
        "workspace_id": workspace,
        "block_ids": list(effect.get("blockIds") or []),
    }
    moved = [
        m for m in effect.get("relocated") or [] if m.get("anchor") != tools.END_ANCHOR
    ]
    if moved:
        # Inserts whose anchor block was gone, and where they landed instead.
        out["relocated"] = moved
    if body.get("notice"):
        out["notice"] = body["notice"]
    return out


HANDLERS = {
    "search": _search,
    "fetch": _fetch,
    "view_pages": _view_pages,
    "create_note": _create_note,
    "save_questions": _save_questions,
    "save_flashcards": _save_flashcards,
    "edit_document": _edit_document,
}
assert set(HANDLERS) == set(TOOLS), "every pipeline tool on MCP has a handler here"
