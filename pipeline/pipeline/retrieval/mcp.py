"""The MCP tools this service runs for outside agents (todo-mcp.md §1, §4,
§5 rows 3–6; openwiki/mcp.md): search, fetch's content read, view_pages and
inspect_office_document.

The gateway's ``POST /tools/call`` names an MCP actor (a connection's user,
with no conversation), the actor's account scope and the operations its token
grants. Each item is checked through the gateway's account-scope routes as
account chat's are, so a read is what the user can open in the app (D9). A
result is JSON the gateway passes on as structured content, its text within
the 16,000-token budget with cursors (D6). The in-app chat's handlers, prompts
and result text stay as they are (D17): this module reads through them and
renders its own results.
"""

from __future__ import annotations

import asyncio
import base64
import json
import logging
from dataclasses import dataclass, field
from typing import Any

import requests
from jsonschema import Draft202012Validator

from ..config import cfg
from ..prompts.sources import source_block
from . import capture, contract, limits, store, tools
from .chunking import strip_carried
from .scope import AccountScope
from .search import search_account
from .tools import ToolContext

log = logging.getLogger("capy.retrieval.mcp")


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


@dataclass
class Call:
    """One MCP call: its actor, scope and operations from the gateway, and
    what the result shows beside its JSON (images) and the workspaces it read
    (the owner's read log, D21)."""

    user_id: str
    connection_id: str
    call_id: str
    scope: AccountScope
    operations: frozenset[str]
    app_url: str
    images: list[dict[str, str]] = field(default_factory=list)
    reads: list[dict[str, str]] = field(default_factory=list)

    def touch(
        self, workspace_id: str | None, item_kind: str = "", item_id: str = ""
    ) -> None:
        """The call read workspace_id, naming the item (item_kind file or
        material) when it read one; an item outside workspaces is logged
        nowhere."""
        read = {
            "workspaceId": workspace_id or "",
            "itemKind": item_kind,
            "itemId": item_id,
        }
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
    """Run one admitted call: its result, images and reads; Refused when the
    agent can change the call."""
    result = await HANDLERS[tool](args, c)
    return {"result": result, "images": c.images, "reads": c.reads}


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


CUT = "\n[cut: this block is longer than one result]"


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
    gateway reads Plate JSON, comments and annotations itself."""
    if args.get("format") == "plate" or args.get("part") not in (None, "content"):
        raise Refused("The gateway reads format plate, comments and annotations.")
    rid = str(args["id"])
    start = _cursor(args.get("cursor"))
    row = await _item(c, rid)
    if row["kind"] == "source_file":
        out = await _fetch_file(c, row, start)
    elif row.get("materialKind") == "canvas":
        raise Refused("Canvases cannot be read yet.")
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
            "(list_files shows its status) or hold no text. view_pages shows a PDF's "
            "or an image's pages; inspect_office_document reads Office files."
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


def _block(block: dict[str, Any]) -> str:
    """A note block as fetch shows it: ``[id] (type) text``, its children
    indented, a figure's JSON (summed up past 5,000 characters, as the chat's
    inspect does), its caption, an embedded quiz's or set's id."""
    props = block.get("properties") or {}
    flags = " [media]" if props.get("media") else ""
    lines = [
        f"[{block.get('id')}] ({block.get('type')}){flags} {block.get('text') or ''}"
    ]
    for child in block.get("children") or []:
        lines.append(
            f"    [{child.get('id')}] ({child.get('type')}) {child.get('text') or ''}"
        )
    if props.get("block") is not None:
        lines.append(f"    block: {tools._figure_view(str(props['block']))}")
    if props.get("caption"):
        lines.append(f"    caption: {props['caption']}")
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
    body = await _inspect(c, rid, start=start, count=INSPECT_PAGE)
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


async def _fetch_items(c: Call, row: dict[str, Any], start: int) -> dict[str, Any]:
    """A quiz's questions or a set's cards as JSON, read whole from the
    inspect route and paged by item."""
    rid, kind = row["id"], row["materialKind"]
    title, items, at = "", [], 0
    while True:
        body = await _inspect(c, rid, start=at, count=INSPECT_PAGE)
        title = body.get("title") or title
        for block in body.get("blocks") or []:
            for child in block.get("children") or []:
                if child.get("type") == "quiz_question":
                    question = json.loads(child["text"])
                    question.setdefault("id", child.get("id"))
                    items.append(question)
                elif child.get("type") == "flashcard":
                    sides = json.loads(child["text"])
                    items.append(
                        {
                            "id": child.get("id"),
                            "front": sides["front"],
                            "back": sides["back"],
                        }
                    )
        if body.get("nextStart") is None:
            break
        at = int(body["nextStart"])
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
            f"view_pages: {capture.OFFICE_NO_PAGES}", code="unsupported_format"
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
    c.touch(where, "file", rid)
    return {
        "id": rid,
        "title": source["name"],
        "url": c.url("source_file", rid),
        "kind": source["kind"],
        "pages": shown,
    }


# -------------------------------------------------- inspect_office_document

OFFICE_ARGS = ("sheet", "range", "start", "count", "slide", "ids")


async def _inspect_office(args: dict[str, Any], c: Call) -> dict[str, Any]:
    """A Word, Excel or PowerPoint file's structure through the inspect route
    and collab's Office engine (§5 row 6), rendered as the chat's read; a
    by-id read's viewable pictures come back as images."""
    rid = str(args["file_id"])
    row, source = await _source(c, rid)
    if not capture.is_office(source):
        raise Refused(
            "inspect_office_document reads Word, Excel and PowerPoint files; fetch "
            "reads this one.",
            code="unsupported_format",
        )
    body = await _inspect(
        c,
        rid,
        kind="source_file",
        office={k: args[k] for k in OFFICE_ARGS if k in args},
    )
    # The route answers an Office read scoped, or refuses it.
    scoped = body["scoped"]
    if "items" in scoped:
        text = await _office_pictures(c, body, scoped)
    else:
        text = tools._render_scoped(body, scoped, max(int(args.get("start") or 0), 0))
    if _cost(text) > TEXT_BUDGET:
        c.images.clear()
        raise Refused(
            "This read is over 16,000 tokens: ask for a smaller range, or a smaller count."
        )
    c.touch(row.get("workspaceId"), "file", rid)
    return {
        "id": rid,
        "title": body.get("title") or source["name"],
        "url": c.url("source_file", rid),
        "format": body.get("format") or "",
        "text": text,
    }


async def _office_pictures(
    c: Call, body: dict[str, Any], answer: dict[str, Any]
) -> str:
    """A by-id read: each item's line, and each viewable picture decoded to a
    JPEG image after the result; one that does not decode is named and the
    rest of the read stands (Q396)."""
    lines: list[str] = []
    for item in answer.get("items") or []:
        if not isinstance(item, dict):
            continue
        line = tools._office_object(item, "")
        if (
            item.get("kind") == "picture"
            and item.get("viewable") is True
            and item.get("data")
            and item.get("id")
        ):
            line += "; " + await _office_picture(c, item)
        lines.append(line)
    # The notice names ids and part paths from the file: fenced with the items.
    if answer.get("notice"):
        lines.insert(0, str(answer["notice"]))
    head = (
        f"{body.get('title') or ''} format={body.get('format')}\npictures and charts "
        "by id; a picture shown as image n follows this result:"
    )
    return head + "\n" + source_block("\n".join(lines))


async def _office_picture(c: Call, item: dict[str, Any]) -> str:
    try:
        data = base64.b64decode(str(item["data"]), validate=True)
        jpeg, _box, _size = await limits.render_thread(
            capture.picture_jpeg, data, item.get("crop"), cfg.capture_max_edge
        )
    except capture.CaptureUnavailable as exc:
        return f"not shown: {exc}"
    except ValueError:
        return "not shown: its stored bytes or crop leave no picture"
    except Exception:
        # Whatever else Pillow raises on a damaged picture skips that picture.
        log.warning("office picture %s did not decode", item.get("id"), exc_info=True)
        return "not shown: it could not be decoded"
    c.images.append({"data": base64.b64encode(jpeg).decode(), "mimeType": "image/jpeg"})
    return f"image {len(c.images)}"


HANDLERS = {
    "search": _search,
    "fetch": _fetch,
    "view_pages": _view_pages,
    "inspect_office_document": _inspect_office,
}
assert set(HANDLERS) == set(TOOLS), "every pipeline tool on MCP has a handler here"
