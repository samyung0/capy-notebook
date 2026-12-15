"""Local agentic-loop playground.

Runs the production chat agent (pipeline.retrieval.agent) in this process against
the lab or UAT index. The system prompt, offered tools, tool caps, model, search
knobs, capture_page mode and extraction-confidence notes come from a JSON config
edited in the browser and saved under configs/. Read tools only; the search
telemetry write is disabled. Every turn is recorded under local/runs/.

  uv run --with pymupdf==1.28.2 python lab/playground/scripts/playground.py --target lab
"""

from __future__ import annotations

import argparse
import asyncio
import copy
import hashlib
import json
import os
import re
import subprocess
import sys
import time
import uuid
from contextlib import ExitStack, contextmanager
from dataclasses import asdict
from pathlib import Path
from typing import Any
from unittest.mock import patch

import yaml

sys.path.insert(0, str(Path(__file__).resolve().parent))
import account
import deck
import office
from deck import production as production_deck
from common import (
    CONFIGS,
    LOCAL,
    REPO,
    ROOT,
    TARGETS,
    PdfResolver,
    ensure_tunnel,
    prepare_environment,
)
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import (
    FileResponse,
    HTMLResponse,
    Response,
    StreamingResponse,
)

RUNS = LOCAL / "runs"
# The output preview's bundle (preview/vite.config.ts) and the app's frame
# for interactive blocks.
PREVIEW = LOCAL / "preview"
PREVIEW_BUILD = "pnpm exec vite build --config lab/playground/preview/vite.config.ts"
EMBED = REPO / "embed"
# A capture (c<n>.jpg) or a library figure placed by id (<figure id>.jpg, D3).
SLIDE_FIGURE = re.compile(r"""href=(["'])\.\./images/([\w-]+\.jpg)\1""")
# Production derives the write operations from the actor's role; the playground
# grants an editor's, plus library.read, which production grants with every chat.
BUILD_OPERATIONS = frozenset(
    {"source.read", "material.read", "material.create", "document.edit"}
)


def operations_for(c: dict[str, Any]) -> frozenset[str]:
    del c
    return BUILD_OPERATIONS | {"library.read"}


DEFAULT_CONFIG: dict[str, Any] = {
    "workspace_id": "odl_eval_odl",
    # account: null is workspace chat on workspace_id; {"user_id": ...} is that
    # user's account chat across their workspaces (account.py), and
    # workspace_id, open_resource and scope_file_ids are not used.
    "account": None,
    "scope_file_ids": None,
    "locale": "en",
    # workspace_only: the per-message Workspace only switch; on, only the
    # workspace is a source. Materials are written as files under the run
    # directory either way.
    "workspace_only": False,
    # open_resource: what the learner has open, as the app sends it:
    # {"id", "kind", "title"}, or null.
    "open_resource": None,
    # study_preferences: the learner's saved preferences; missing fields take
    # the defaults in pipeline/prompts/preferences.py.
    "study_preferences": {},
    # preference_text: a field=value name (writingStyle=brief) to the line
    # that value adds to the turn context, in place of preferences.py's.
    "preference_text": {},
    # history_mode: "evidence" is production (earlier turns replay their
    # messages and packed evidence); "full" replays the previous turn's last
    # request and final response verbatim, every tool exchange kept until
    # compaction folds it (playground only, Epo 2026-10-25).
    "history_mode": "evidence",
    # transport: send this pin to another OpenAI-compatible endpoint instead of the
    # production route, e.g. {"url": ".../v1/chat/completions", "key_env": "OTHER_API_KEY",
    # "wire_model": "org/model", "body": "deepseek"}. body picks the request
    # builder.
    # The production chat default: Muse Ember 1.1 at mid (migration 0221), sent
    # straight to OpenRouter with its catalog row given here, since the lab
    # database's catalog may not hold it; the openrouter body adds production's
    # route (Meta alone).
    "model": {
        "provider_slug": "openrouter",
        "model_slug": "meta/muse-ember-1.1:free",
        "version": 1,
        "thinking": "mid",
        "adhoc": {
            "thinking_levels": ["low", "mid", "high"],
            "context_window_tokens": 1048576,
            "params": {"temperature": 0.3},
        },
        "transport": {
            "url": "https://openrouter.ai/api/v1/chat/completions",
            "key_env": "OPENROUTER_API_KEY",
            "wire_model": "meta/muse-ember-1.1:free",
            "body": "openrouter",
        },
    },
    # null keeps the production system prompt; a string replaces it wholesale,
    # except the all sources rules, which all_sources_rules owns.
    "system_prompt": None,
    # null keeps production's all sources rules; "" drops them.
    "all_sources_rules": None,
    "prompt_addon": "",
    "tool_descriptions": {},
    # A skill's text replaces what read_skill returns for it; the system prompt
    # and the other skills keep production's.
    "skills": {},
    # Text appended to a skill as read_skill returns it (after any replacement
    # above): a teaching variant on top of production's current text.
    "skill_addons": {},
    # null offers what production offers; a list narrows it for an experiment.
    "tools": None,
    "search": {"top_k": 5, "per_file_cap": 4},
    "capture": {
        "mode": "pixels",
        "max_edge": 1568,
        "require_seen_page": True,
        "ocr_route": "docparse",
        "question_aware": True,
        "caption_prompt": (
            "This is a region of a study document. A student asked: {question}\n"
            "Transcribe every fact in the image that bears on that question exactly as printed "
            "(numbers, labels, units, table rows, formulas). Then state anything else the region "
            "shows in one short paragraph. Do not add information that is not visible."
        ),
        "addon": True,
        # OpenAI-only density switch (low | high | auto); other providers ignore it.
        "detail": None,
        # page: a capture of a page that retrieved passages already cite reuses their
        # numbers and adds no citation; new: every capture is its own citation.
        "citation": "page",
    },
    # input_limit_tokens forces compaction/checkpoints at a small budget for testing;
    # null keeps the model's real usable input limit.
    "context": {"input_limit_tokens": None},
    "quality": {
        "show": False,
        "only_below": 1.01,
        "template": " [extraction confidence {score:.2f}: {reasons}]",
    },
    # citations: as_is | renumber | structured (see citations.py)
    "answer": {"citations": "as_is"},
}


def merged(raw: dict[str, Any]) -> dict[str, Any]:
    out = copy.deepcopy(DEFAULT_CONFIG)
    # The server's --target decides where a turn runs; configs and saved runs
    # from before 2026-10-05 still carry target (and the old acceptance
    # question), which mean nothing here; those from before 2026-10-24 carry
    # library, the switch Workspace only replaced.
    raw = {
        k: v
        for k, v in raw.items()
        if k not in ("target", "question", "expect", "library")
    }
    for key, value in raw.items():
        if isinstance(value, dict) and isinstance(out.get(key), dict):
            out[key].update(value)
        else:
            out[key] = value
    from pipeline.retrieval import contract

    known = set(contract.DEFINITIONS)
    descriptions = out["tool_descriptions"]
    if not isinstance(descriptions, dict) or any(
        name not in known or not isinstance(text, str)
        for name, text in descriptions.items()
    ):
        raise HTTPException(400, "tool_descriptions must map known tool names to text")
    if out["all_sources_rules"] is not None and not isinstance(out["all_sources_rules"], str):
        raise HTTPException(400, "all_sources_rules must be null or text")
    from pipeline.retrieval import skills

    texts = out["skills"]
    if not isinstance(texts, dict) or any(
        name not in skills.SKILLS or not isinstance(text, str)
        for name, text in texts.items()
    ):
        raise HTTPException(400, "skills must map known skill names to text")
    addons = out["skill_addons"]
    if not isinstance(addons, dict) or any(
        name not in skills.SKILLS or not isinstance(text, str)
        for name, text in addons.items()
    ):
        raise HTTPException(400, "skill_addons must map known skill names to text")
    wording = out["preference_text"]
    if not isinstance(wording, dict) or any(
        name not in preference_texts() or not isinstance(text, str)
        for name, text in wording.items()
    ):
        raise HTTPException(
            400, "preference_text must map field=value names (preferences.py) to text"
        )
    if out["account"] is not None and not (
        isinstance(out["account"], dict)
        and isinstance(out["account"].get("user_id"), str)
        and out["account"]["user_id"]
    ):
        raise HTTPException(400, 'account must be null or {"user_id": "<user id>"}')
    if out["history_mode"] not in ("evidence", "full"):
        raise HTTPException(400, 'history_mode must be "evidence" or "full"')
    if out["tools"] is not None and (
        not isinstance(out["tools"], list)
        or any(name not in known for name in out["tools"])
    ):
        raise HTTPException(400, "tools must be null or a list of known tool names")
    return out


def load_config(name: str) -> dict[str, Any]:
    return merged(json.loads((CONFIGS / f"{name}.json").read_text(encoding="utf-8")))


def model_spec(model: dict[str, Any]):
    """A model_configs row by pin, or an ad-hoc pin for a model the catalog lacks
    (`adhoc` carries the row fields; the provider still needs its platform key)."""
    from pipeline import registry

    adhoc = model.get("adhoc")
    if not adhoc:
        return registry.registry.get(
            model["provider_slug"], model["model_slug"], int(model["version"])
        )
    return registry.ModelConfig(
        version=int(model.get("version") or 1),
        provider_name=adhoc.get("provider_name") or model["provider_slug"],
        model_name=adhoc.get("model_name") or model["model_slug"],
        provider_slug=model["provider_slug"],
        model_slug=model["model_slug"],
        params=adhoc.get("params") or {"temperature": 0.3},
        slots=(registry.Slot.CHAT, registry.Slot.CAPTIONING),
        thinking_levels=tuple(
            adhoc.get("thinking_levels") or ("low", "mid", "high", "max")
        ),
        default_thinking=model.get("thinking") or "high",
        context_window_tokens=int(adhoc.get("context_window_tokens") or 200000),
    )


def effective_prompt(
    c: dict[str, Any],
    base: str | None = None,
    *,
    with_all_sources: bool = True,
) -> str:
    """The exact system prompt a turn sends, the same in both modes of the
    Workspace only switch: production text without the all sources rules, or the
    config's replacement; then the all sources rules (production's or
    all_sources_rules) where production puts them, before the answer format
    (last in account chat, or when a replacement dropped the format); then the
    addons.
    ``with_all_sources=False`` is the editable part the page shows."""
    import capture
    import citations

    from pipeline.prompts import account_chat
    from pipeline.prompts import chat as chat_prompts

    # Account chat has its own prompt and all sources rules (account.py).
    prompts = account_chat if c.get("account") else chat_prompts
    if base is None:
        base = prompts.system_prompt(c["locale"])
    last = base.endswith("\n\n" + prompts.ALL_SOURCES_RULES)
    base = base.replace("\n\n" + prompts.ALL_SOURCES_RULES, "", 1)
    text = base if c["system_prompt"] is None else c["system_prompt"]
    rules = (
        prompts.ALL_SOURCES_RULES
        if c["all_sources_rules"] is None
        else c["all_sources_rules"]
    )
    if rules and with_all_sources:
        head, answer, tail = text.rpartition("\n\n" + chat_prompts.MARKDOWN_RULE)
        text = (
            f"{head}\n\n{rules}{answer}{tail}"
            if answer and not last
            else f"{text}\n\n{rules}"
        )
    offers_capture = c["tools"] is None or capture.NAME in c["tools"]
    use_capture = offers_capture and c["capture"]["addon"]
    structured = c["answer"]["citations"] == "structured"
    prompt = (
        text
        + (c["prompt_addon"] or "")
        + (capture.ADDON if use_capture else "")
        + (citations.STRUCTURED_ADDON if structured else "")
    )
    return prompt


SUBJECT_CATALOG = "\n\nSubjects this library holds:\n"
# The lists production appends per turn, kept when a config replaces the text.
CATALOGS = {
    "search_library": SUBJECT_CATALOG,
    "read_skill": "\n\nSkills:\n",
}


def tool_prompt(function: dict[str, Any]) -> str:
    marker = CATALOGS.get(function["name"])
    description = function["description"]
    return description.partition(marker)[0] if marker else description


def configured_tools(c: dict[str, Any], schemas: list[dict]) -> list[dict]:
    """Replace descriptions while retaining the live catalog and argument schemas."""
    import capture

    # The playground's configurable capture handler replaces the production tool.
    offered = any(s["function"]["name"] == capture.NAME for s in schemas)
    result = copy.deepcopy(
        [s for s in schemas if s["function"]["name"] != capture.NAME]
        + ([capture.SCHEMA] if offered else [])
    )
    for schema in result:
        function = schema["function"]
        name = function["name"]
        if name in c["tool_descriptions"]:
            catalog = function["description"][len(tool_prompt(function)) :]
            function["description"] = c["tool_descriptions"][name] + catalog
    return result


def tools_off(messages: list[dict[str, Any]], kw: dict[str, Any]) -> bool:
    """A model call that may not call tools: none sent, or sent with its turn
    context's final notice (the tools stay so the request keeps its cached
    prefix)."""
    from pipeline.retrieval import turn_context

    return not kw.get("tools") or turn_context.tools_off(messages)


def turn_tools(c: dict[str, Any], production: list[dict]) -> list[dict]:
    """What a turn offers: production's tools (the deck tools always, as
    production offers them), with the configured descriptions."""
    out = [
        s
        for s in production
        if c["tools"] is None or s["function"]["name"] in c["tools"]
    ]
    return configured_tools(c, out)


def skill_texts(c: dict[str, Any]) -> dict[str, str]:
    """Production's text of each skill."""
    from pipeline.retrieval import skills

    del c
    return {name: skill.text() for name, skill in skills.SKILLS.items()}


def skill_text(c: dict[str, Any], name: str) -> str | None:
    """What read_skill returns here: the config's text, else production's,
    then the config's addon."""
    offered = skill_texts(c)
    if name not in offered:
        return None
    text = c["skills"].get(name, offered[name])
    addon = c["skill_addons"].get(name)
    return f"{text}\n\n{addon}" if addon else text


# Each study preference's wording table in pipeline/prompts/preferences.py.
PREFERENCE_TABLES = {
    "mainFormat": "MAIN_FORMAT",
    "writingStyle": "WRITING",
    "visualAids": "VISUALS",
    "knowledgeChecks": "CHECKS",
}


def preference_texts() -> dict[str, str]:
    """The turn-context line for each preference value, as field=value."""
    from pipeline.prompts import preferences

    return {
        f"{field}={value}": text
        for field, table in PREFERENCE_TABLES.items()
        for value, text in getattr(preferences, table).items()
    }


@contextmanager
def preference_wording(c: dict[str, Any]):
    """The config's preference_text in place of production's lines for one
    turn."""
    from pipeline.prompts import preferences

    with ExitStack() as stack:
        for name, text in c["preference_text"].items():
            field, value = name.split("=", 1)
            table = getattr(preferences, PREFERENCE_TABLES[field])
            stack.enter_context(patch.dict(table, {value: text}))
        yield


def material_id(assistant_message_id: str, call_id: str) -> str:
    """The deterministic id Go mints for a chat-created material."""
    digest = hashlib.sha256(f"{assistant_message_id}\n{call_id}".encode()).hexdigest()
    return "mat_" + digest[:16]


def merge_books(
    existing: list[dict[str, Any]], incoming: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    """What Go does with an edit's provenance: merge by book id, union the excerpts."""
    merged = {book["id"]: dict(book) for book in existing}
    for book in incoming:
        current = merged.setdefault(book["id"], {**book, "excerptIds": []})
        current["excerptIds"] = sorted(
            {*current.get("excerptIds", []), *book.get("excerptIds", [])}
        )
    return list(merged.values())


async def list_sources_locally(ctx, state: dict[str, Any]):
    """List the developer-selected workspace without a gateway or a user session."""
    from pipeline.retrieval import store, tools

    outline = await store.workspace_outline(ctx.workspace_id)
    outline = {**outline, "topics": [*outline["topics"], *state.get("topics", [])]}
    # Office files are edited in the run (office.py); other sources are not.
    documents = [
        {
            "id": f["id"],
            "kind": "source_file",
            "editable": office.format_of(f["name"]) is not None,
        }
        for f in outline["files"]
        if f.get("kind") != "material"
    ]
    pool = await store.pool()
    async with pool.connection() as conn:
        cursor = await conn.execute(
            "SELECT id, title, kind, topic_id FROM materials WHERE workspace_id = %s "
            "AND trashed_at IS NULL AND parent_material_id IS NULL ORDER BY position, created_at",
            (ctx.workspace_id,),
        )
        materials = [dict(row) for row in await cursor.fetchall()]
    for items, editable in ((materials, False), (state["materials"], True)):
        documents.extend(
            {
                "id": m["id"],
                "title": m["title"],
                "kind": "material",
                "materialKind": m["kind"],
                "topicId": m.get("topic_id"),
                "editable": editable,
            }
            for m in items
        )
    return tools._source_listing(outline, documents, ctx.file_ids)


async def create_topic_locally(
    args: dict[str, Any], ctx, state: dict[str, Any], message_id: str
):
    """create_topic without a gateway: the topic lives in the run's state,
    named and given its id as Go would, and joins the turn's topics (in
    account chat, those of the workspace the call names)."""
    from pipeline.retrieval import store, tools

    workspace = args.get("_workspace_id") or ctx.workspace_id
    if not workspace:
        return tools._refused(tools.TOPIC_NEEDS_ITS_WORKSPACE)
    outline = await store.workspace_outline(workspace)
    topics = state.setdefault("topics", [])
    notes: list[str] = []
    name = tools._cut(args.get("name"), tools.TOPIC_NAME_MAX, "name", notes)
    if not name:
        taken = {c["name"] for c in [*outline["topics"], *topics]}
        n = 1
        while f"Topic ({n})" in taken:
            n += 1
        name = f"Topic ({n})"
    description = tools._cut(
        args.get("description"), tools.TOPIC_DESCRIPTION_MAX, "description", notes
    )
    op = tools.operation_id(message_id, str(args.get("_tool_call_id") or ""))
    topics.append(
        {
            "id": tools.topic_id(op),
            "name": name,
            "description": description,
            "workspace_id": workspace,
        }
    )
    result = tools._receipt_result(
        {"operationId": op, "kind": "create_topic", "outcome": "succeeded", "name": name},
        ctx,
    )
    result.text_parts.extend(notes)
    return result


async def create_material_locally(
    args: dict[str, Any], ctx, state: dict[str, Any], message_id: str
):
    """create_material without a gateway: the material lands as JSON under the run
    directory and the model gets the receipt the gateway would have returned.

    The excerpt rules (named excerpts this turn read, or the reads since the
    last write) and the quiz fences' small question shapes are the production
    helpers, and the expanded fences go through the app's own quiz validation
    (server/cmd/quizcheck, in check_note)."""
    from pipeline.retrieval import questions, tools

    kind, call_id = str(args.get("kind") or ""), str(args.get("_tool_call_id") or "")
    unknown = (
        await account.topic_refusal(ctx, args, state)
        if ctx.account
        else tools.unknown_topic(ctx, args)
    )
    if unknown is not None:
        return unknown
    content = str(args.get("content") or "")
    fences = questions.Check(questions.FENCE)
    if kind == "note":
        [content], fences = questions.note_fences(
            [content], lambda _: "content", tools._new_ids(ctx, call_id)
        )
    figures = await tools.note_figures(ctx, [content] if kind == "note" else [])
    if isinstance(figures, tools.ToolResult):
        return tools._also(figures, fences)
    prepared = await tools.write_sources(
        ctx, "create_material", args, figures=figures.excerpt_ids
    )
    if isinstance(prepared, tools.ToolResult):
        return tools._also(prepared, fences)
    if fences.problems():
        summary, listing = questions.refusal(fences)
        return tools._refused(summary, detail=listing)
    books, credited = prepared
    problem = await check_note(content)
    if problem:
        return tools._refused(f"create_material: {problem}")
    saved = await save_figures(state, figures)
    if isinstance(saved, tools.ToolResult):
        return saved
    rid, title = material_id(message_id, call_id), str(args.get("title") or "").strip()
    record = {
        "id": rid,
        "kind": kind,
        "title": title,
        "content": figures.markdown[0] if figures.markdown else content,
        "cards": args.get("cards") or [],
        "questions": [],
        "excerpt_ids": credited,
        "provenance": {"books": books} if books else None,
        "figures": saved,
        "topic_id": args.get("topic_id") or None,
        "size": material_size(kind, args),
        "edits": [],
    }
    account.tag(record, args)
    state["materials"].append(record)
    # A note's blocks get their ids now, as the gateway's receipt lists them.
    written = [t["id"] for t in inspected(record)] if kind == "note" else []
    write_material(state, record)
    result = account.receipt(
        {
            "outcome": "succeeded",
            "effect": {
                "operation": "created",
                "resource": {
                    "kind": "material",
                    "id": rid,
                    "title": title,
                    "materialKind": kind,
                },
                "blockIds": written,
            },
        },
        ctx,
        args,
    )
    tools.landed(ctx, credited)
    return tools.with_repairs(figures.noted(result), fences)


async def save_figures(state: dict[str, Any], figures) -> dict[str, Any]:
    """Render the figures a write places with the production renderer and keep
    each under the run's assets/, where the gateway would store the note's
    image; the material records them by figure id for the preview."""
    images = await figures.render()
    if not isinstance(images, dict):
        return images
    return keep_images(state, images)


def keep_images(state: dict[str, Any], images: dict[str, bytes]) -> dict[str, Any]:
    """Rendered figures by id under the run's assets/, as a material records them."""
    saved = {}
    for ref, image in images.items():
        path = state["run_dir"] / "assets" / f"{ref}.jpg"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(image)
        saved[ref] = {"file": f"assets/{ref}.jpg", "bytes": len(image)}
    return saved


# What inspect_document offers per material kind (the gateway's materialOperations).
OPERATIONS = {
    "quiz": ["remove_question"],
    "flashcards": ["replace_card", "add_card", "remove_card"],
    "mindmap": ["replace_block"],
    "diagram": ["replace_block"],
}
NOTE_OPERATIONS = ["replace_text", "replace_block", "insert_markdown", "remove_block"]
FENCE_OPEN = re.compile(r" {0,3}(`{3,}|~{3,})\s*([\w-]*)")
HEADING = re.compile(r" {0,3}#{1,6}(\s|$)")
BLOCK_TYPES = (
    (re.compile(r"([-*+]|\d+[.)])\s"), "list"),
    (re.compile(r">"), "blockquote"),
    (re.compile(r"\|"), "table"),
    (re.compile(r"\$\$"), "math"),
    (re.compile(r"!\["), "image"),
)


def split_blocks(markdown: str) -> list[str]:
    """A note's top-level blocks, roughly as the editor's import splits it: a
    blank line outside a fence ends one, and a heading stands alone."""
    blocks: list[str] = []
    lines: list[str] = []
    fence = ""
    for line in markdown.split("\n"):
        stripped = line.strip()
        if fence:
            lines.append(line)
            if stripped and set(stripped) == {fence[0]} and len(stripped) >= len(fence):
                fence = ""
            continue
        if opened := FENCE_OPEN.match(line):
            fence = opened[1]
        elif not stripped or HEADING.match(line):
            if lines:
                blocks.append("\n".join(lines))
                lines = []
            if stripped:
                blocks.append(line)
            continue
        lines.append(line)
    if lines:
        blocks.append("\n".join(lines))
    return blocks


def block_type(markdown: str) -> str:
    if opened := FENCE_OPEN.match(markdown):
        return opened[2] or "code"
    if HEADING.match(markdown):
        return "heading"
    head = markdown.lstrip()
    return next((kind for pattern, kind in BLOCK_TYPES if pattern.match(head)), "paragraph")


def block_text(markdown: str) -> str:
    """A note block's text as inspect shows it: a Mermaid block's source (its
    caption stays apart, Epo 2026-10-22), another block's markdown."""
    fence = FENCE.fullmatch(markdown.strip())
    return fence.group(2).strip() if fence and fence.group(1) == "mermaid" else markdown


def expects(expected: str, markdown: str) -> bool:
    """Whether an expected text still names a note block: a Mermaid source
    exactly, as production compares it; another block's markdown only
    approximates its text, so edge whitespace aside."""
    if block_type(markdown) == "mermaid":
        return expected == block_text(markdown)
    return expected.strip() == markdown.strip()


def fresh_id(record: dict[str, Any], prefix: str) -> str:
    """A block or card id never given before in this material, as the editor's
    ids stay put while others come and go."""
    key = f"next_{prefix}"
    record[key] = record.get(key, 0) + 1
    return f"{prefix}{record[key]}"


def new_blocks(record: dict[str, Any], markdown: str) -> list[dict[str, str]]:
    return [{"id": fresh_id(record, "b"), "markdown": text} for text in split_blocks(markdown)]


def inspected(record: dict[str, Any]) -> list[dict[str, Any]]:
    """The material's targets as the gateway's inspection lists them. A note's
    blocks and a set's cards get their ids on first sight, kept in the record."""
    kind = record["kind"]
    if kind == "quiz":
        return [
            {"id": q["id"], "type": "question", "text": question_text(q)}
            for q in record["questions"]
        ]
    if kind == "flashcards":
        for card in record["cards"]:
            if "id" not in card:
                card["id"] = fresh_id(record, "c")
        # A card's sides as JSON, the texts expected_front and expected_back match.
        return [
            {
                "id": c["id"],
                "type": "flashcard",
                "text": json.dumps(
                    {"back": c["back"], "front": c["front"]}, ensure_ascii=False, separators=(",", ":")
                ),
            }
            for c in record["cards"]
        ]
    if kind in ("mindmap", "diagram"):
        # The block's text is its source, which a rewrite expects (Epo 2026-10-22).
        return [{"id": "source", "type": "mermaid", "text": record["content"]}]
    if "blocks" not in record:
        record["blocks"] = new_blocks(record, record["content"])
    return [
        {"id": b["id"], "type": block_type(b["markdown"]), "text": block_text(b["markdown"])}
        for b in record["blocks"]
    ]


def question_text(question: dict[str, Any]) -> str:
    parts = question.get("parts") or [{}]
    blocks = [*(question.get("stem") or []), *(parts[0].get("blocks") or [])]
    return " ".join(str(b.get("text") or "") for b in blocks if b.get("type") == "text")


def inspect_locally(args: dict[str, Any], ctx, state: dict[str, Any]):
    """inspect_document on a material this conversation wrote, shown as the
    gateway shows it; None for anything else, which the production tool reads."""
    from pipeline.retrieval import tools

    target = args.get("target") or {}
    rid = str(target.get("id") or "")
    record = run_material(state, rid) if target.get("kind") == "material" else None
    if record is None:
        return None
    targets = inspected(record)
    write_material(state, record)
    start = int(args.get("start") or 0)
    end = min(start + int(args.get("count") or 60), len(targets))
    shown = targets[min(start, end) : end]
    ctx.seen_blocks.setdefault(rid, {}).update({str(t["id"]): t["text"] for t in shown})
    body = {
        "title": record["title"],
        "format": "plate",
        "materialKind": record["kind"],
        "supportedOperations": OPERATIONS.get(record["kind"], NOTE_OPERATIONS),
        "blocks": shown,
        "total": len(targets),
        "nextStart": end if end < len(targets) else None,
    }
    return tools._result(
        tools._render_inspection(body, ctx.shown_views.setdefault(rid, {}))
    )


def read_locally(args: dict[str, Any], state: dict[str, Any]):
    """read_document on a material this conversation wrote: its targets in
    order, a block standing for a chunk; None for a workspace file."""
    from pipeline.retrieval import tools

    record = run_material(state, str(args.get("file_id") or ""))
    if record is None:
        return None
    targets = inspected(record)
    write_material(state, record)
    start = max(0, int(args.get("start") or 0))
    end = min(start + min(12, int(args.get("count") or 4)), len(targets))
    if start >= end:
        return tools._result("No passages at that position.")
    # A note's blocks read as their markdown, a Mermaid block's fence
    # included, as its index text does; other kinds as inspected.
    texts = [b["markdown"] for b in record["blocks"]] if "blocks" in record else [t["text"] for t in targets]
    text = "\n\n".join(texts[start:end])
    return tools._result(text + (f"\n\n(next start = {end})" if end < len(targets) else ""))


def edited(record: dict[str, Any], commands: list[dict[str, Any]]) -> dict[str, Any] | str:
    """A note's blocks, a set's cards or a diagram's source after edit_document's
    commands, applied in order to a copy: the record fields to update, or the
    problem, since one stale expectation refuses the whole call."""
    draft = json.loads(json.dumps(record))
    inspected(draft)
    for n, command in enumerate(commands):
        problem = apply_edit(draft, command, f"commands[{n}]")
        if problem:
            return f"edit_document: {problem}"
    if "blocks" in draft:
        draft["blocks"] = [b for b in draft["blocks"] if b["markdown"].strip()]
        draft["content"] = "\n\n".join(b["markdown"] for b in draft["blocks"])
    return draft


def apply_edit(draft: dict[str, Any], command: dict[str, Any], where: str) -> str:
    from pipeline.retrieval import tools

    kind, op = draft["kind"], command.get("type")
    offered = OPERATIONS.get(kind, NOTE_OPERATIONS)
    if op not in offered:
        return f"{where}: a {kind} takes {', '.join(offered)}"
    if kind in ("mindmap", "diagram"):
        # replace_block of the one mermaid block, from a ```mermaid fence.
        if command.get("block_id") != "source":
            return f"{where}.block_id: no {command.get('block_id')} in this {kind}"
        # Exact, as production compares it (review r2 L3).
        if command["expected_text"] != draft["content"]:
            return f"{where}.expected_text: the source now reads: {draft['content'][:2000]}"
        # The gateway refuses anything beside the one fence (review r1 M1).
        markdown = command["markdown"].strip()
        fence = FENCE.fullmatch(markdown)
        if fence is None or fence.group(1) != "mermaid" or "```" in fence.group(2):
            return f"{where}.markdown: replace_block on a {kind} takes one ```mermaid fence and nothing else"
        draft["content"] = fence.group(2).strip()
        return ""
    items = draft["cards"] if kind == "flashcards" else draft["blocks"]
    ids = [item["id"] for item in items]
    if op in ("insert_markdown", "add_card"):
        key = "after_card_id" if op == "add_card" else "after_block_id"
        after = command.get(key)
        end = op == "insert_markdown" and after == tools.END_ANCHOR
        if after is not None and not end and after not in ids:
            return f"{where}.{key}: no {after} in this {kind}"
        at = len(ids) if end else 0 if after is None else ids.index(after) + 1
        if op == "add_card":
            new = [{"id": fresh_id(draft, "c"), "front": command["front"], "back": command["back"]}]
        else:
            new = new_blocks(draft, command["markdown"])
        items[at:at] = new
        return ""
    key = "card_id" if kind == "flashcards" else "block_id"
    target = command.get(key) or command.get("target_id")
    if target is not None and target not in ids:
        return f"{where}.{key}: no {target} in this {kind}"
    if op == "replace_text":
        expected = command["expected_text"]
        if target is not None and block_type(items[ids.index(target)]["markdown"]) == "mermaid":
            return f"{where}: a Mermaid block changes through replace_block with a ```mermaid fence; its caption stays"
        hits = [
            b
            for b in items
            if target in (None, b["id"]) and block_type(b["markdown"]) != "mermaid" and expected in b["markdown"]
        ]
        count = sum(b["markdown"].count(expected) for b in hits)
        if count != 1:
            return f"{where}.expected_text: found {count} times; it must occur once"
        hits[0]["markdown"] = hits[0]["markdown"].replace(expected, command["text"])
        return ""
    i = ids.index(target)
    if op == "replace_card":
        for side in ("front", "back"):
            expected = command.get(f"expected_{side}")
            if side in command and expected is None:
                return f"{where}: send expected_{side} with {side}"
            if expected is not None and expected != items[i][side]:
                return f"{where}.expected_{side}: card {target} now reads {inspected(draft)[i]['text']}"
        items[i] = {**items[i], **{k: command[k] for k in ("front", "back") if k in command}}
    elif op == "remove_card":
        del items[i]
    elif not expects(command["expected_text"], items[i]["markdown"]):
        return f"{where}.expected_text: {target} now reads: {block_text(items[i]['markdown'])[:2000]}"
    else:
        items[i : i + 1] = [] if op == "remove_block" else new_blocks(draft, command["markdown"])
    return ""


async def edit_material_locally(args: dict[str, Any], ctx, state: dict[str, Any]):
    """edit_document against a material this conversation created: a note's
    blocks, a set's cards and a diagram's source are edited by id as the
    editor would, a quiz's removed questions leave it, and the added
    section's provenance merges into the material's."""
    from pipeline.retrieval import questions, tools

    target = args.get("target") or {}
    rid = str(target.get("id") or "")
    record = run_material(state, rid)
    if record is None or target.get("kind") != "material":
        if target.get("kind") == "source_file" and await office.office_format(
            state, ctx.workspace_id, rid
        ):
            # The gateway's answer to edit_document on an Office file.
            return tools._refused(
                f"Could not edit the document: {office.OFFICE_TOOLS}",
                code="unsupported_operation",
            )
        return tools._refused(
            f"edit_document: {rid} is not a material this conversation created.",
            code="unavailable_target",
        )
    commands = [
        tools._stored_expectation(c, ctx.shown_views.get(rid, {}))
        for c in args.get("commands") or []
    ]
    placing = [
        i
        for i, c in enumerate(commands)
        if c.get("type") in ("insert_markdown", "replace_block")
    ]
    texts, fences = questions.note_fences(
        [str(commands[i].get("markdown") or "") for i in placing],
        lambda n: f"commands[{placing[n]}].markdown",
        tools._new_ids(ctx, str(args.get("_tool_call_id") or "")),
    )
    figures = await tools.note_figures(ctx, texts)
    if isinstance(figures, tools.ToolResult):
        return tools._also(figures, fences)
    prepared = await tools.write_sources(
        ctx, "edit_document", args, figures=figures.excerpt_ids
    )
    if isinstance(prepared, tools.ToolResult):
        return tools._also(prepared, fences)
    if fences.problems():
        summary, listing = questions.refusal(fences)
        return tools._refused(summary, detail=listing)
    books, credited = prepared
    problem = await check_note("\n".join(figures.markdown))
    if problem:
        return tools._refused(f"edit_document: {problem}")
    for i, markdown in zip(placing, figures.markdown, strict=True):
        commands[i] = {**commands[i], "markdown": markdown}
    written: list[str] = []  # the note blocks the edit wrote, for the receipt
    if record["kind"] == "quiz":
        kept = apply_question_commands(record["questions"], commands)
        problem = await check_quiz(kept)
        if problem:
            return tools._refused(f"edit_document: {problem}")
        draft = {"questions": kept}
    else:
        before = {t["id"] for t in inspected(record)}
        draft = edited(record, commands)
        if isinstance(draft, str):
            return tools._refused(draft)
        written = [
            b["id"] for b in draft.get("blocks") or [] if b["id"] not in before
        ]
    saved = await save_figures(state, figures)
    if isinstance(saved, tools.ToolResult):
        return saved
    record.update(draft)
    record["figures"] = {**(record.get("figures") or {}), **saved}
    record["edits"].extend(commands)
    record["size"] = material_size(record["kind"], record)
    record["excerpt_ids"] = sorted({*record["excerpt_ids"], *credited})
    if books:
        existing = (record["provenance"] or {}).get("books") or []
        record["provenance"] = {"books": merge_books(existing, books)}
    write_material(state, record)
    result = tools._receipt_result(
        {
            "outcome": "succeeded",
            "effect": {
                "operation": "edited",
                "resource": {
                    "kind": "material",
                    "id": rid,
                    "title": record["title"],
                    "materialKind": record["kind"],
                },
                "blockIds": written,
            },
        }
    )
    tools.landed(ctx, credited)
    return tools.with_repairs(figures.noted(result), fences)


async def deck_locally(
    name: str, args: dict[str, Any], ctx, state: dict[str, Any], message_id: str
):
    """create_deck and write_slide as production runs them (pipeline.retrieval
    .deck and tools._create_deck/_write_slide), except that the deck lands as
    JSON under the run and, once every slide is written, the exported .pptx
    stays there instead of being stored through the gateway."""
    from pipeline.retrieval import library, tools

    clean = {k: v for k, v in args.items() if not k.startswith("_")}
    problem = tools.contract.validate_args(name, clean)
    if problem:
        return tools._refused(problem)
    if name == "create_deck":
        topic = str(clean.get("topic_id") or "")
        if ctx.account:
            if (refused := await account.topic_refusal(ctx, args, state)) is not None:
                return refused
        elif topic and topic not in {c["id"] for c in ctx.topics}:
            return tools._refused(
                "topic_id is not a topic of this workspace; the turn context lists them."
            )
        prepared = await tools.write_sources(ctx, "create_deck", clean)
        if isinstance(prepared, tools.ToolResult):
            return prepared
        books, credited = prepared
        rid = production_deck.deck_id(message_id, str(args.get("_tool_call_id") or ""))
        record = deck.create(clean, rid)
        record["excerpt_ids"] = credited
        account.tag(record, args)
        state["materials"].append(record)
        operation = "created"
        outline = deck.created_text(record)
    else:
        rid = str(clean["deck_id"])
        record = next(
            (m for m in state["materials"] if m["id"] == rid and m["kind"] == "deck"),
            None,
        )
        if record is None:
            # An earlier message's unfinished PowerPoint, as production keeps it.
            record = production_deck.take(
                rid, tools.deck_owner(ctx), state["run_dir"] / "materials" / rid
            )
            if record is None:
                return tools._refused(
                    f"write_slide: PowerPoint {rid} not found or has been removed.",
                    code="unavailable_target",
                )
            state["materials"].append(record)
        if record.get("pptx"):
            return tools._refused(
                f"PowerPoint {rid} is exported to {record['pptx']}, which is now the document: "
                "change its text with edit_document replace_text, or make a new one.",
                code="unavailable_target",
            )
        prepared = await tools.write_sources(ctx, "write_slide", clean)
        if isinstance(prepared, tools.ToolResult):
            return prepared
        books, credited = prepared
        placed = await tools.slide_figures(ctx, clean["svg"])
        if isinstance(placed, tools.ToolResult):
            return placed
        svg, library_images, figure_books = placed
        clean = {**clean, "svg": svg}
        books = [*books, *figure_books]
        # The model knows a capture by its number in the turn, as production
        # (deck.turn_figures). A whole page is refused: a slide shrinks it
        # unreadable.
        captures, figures, excerpts = {}, {}, {}
        for n, cap in enumerate(state["captures"], 1):
            if cap.get("call_id") and cap["call_id"] not in ctx.pending_images:
                # Dropped by the turn's image budget, as production says (Q349).
                captures[n] = f"capture {n} is no longer available"
                continue
            if not cap.get("bbox") or list(cap["bbox"]) == production_deck.WHOLE_PAGE:
                captures[n] = (
                    f"capture {n} is a whole page; capture it again with a bbox "
                    "around the figure"
                )
                continue
            captures[n] = ""
            figures[n] = (state["run_dir"].parent.parent / cap["image"]).read_bytes()
            if cap.get("excerpt_id"):
                excerpts[n] = cap["excerpt_id"]
        cropped = sorted(
            {excerpts[p] for p in deck.figure_pages(clean["svg"]) if p in excerpts}
        )
        if cropped:
            books = [*books, *await library.provenance(cropped)]
        project = state["run_dir"] / "materials" / rid
        problem = await asyncio.to_thread(
            deck.write, record, clean, captures, figures, project, library_images
        )
        if problem:
            return tools._refused(f"write_slide: {problem}")
        record["excerpt_ids"] = sorted({*record["excerpt_ids"], *credited})
        operation = "edited"
        outline = deck.written_text(record, clean["slide"])
    production_deck.add_books(record, books)
    exported = None
    if name == "write_slide" and deck.complete(record):
        pptx = state["run_dir"] / "materials" / f"{rid}.pptx"
        exported = await asyncio.to_thread(deck.save, record, project, pptx)
        if not exported:
            # runs/<run>/materials/<id>.pptx, the path the download route serves.
            record["pptx"] = str(pptx.relative_to(state["run_dir"].parent.parent))
            outline += "\n\nEvery slide is written; the deck is exported."
    slides = record["deck"]["slides"]
    record["size"] = f"{sum(1 for s in slides if s['svg'])} of {len(slides)} slides written"
    write_material(state, record)
    if exported:
        # An errored write, as production returns it (Epo 2026-10-30).
        text = f"{outline}\n\n{exported.text}"
        return tools._failed(text) if exported.ours else tools._refused(text)
    result = tools._receipt_result(
        {
            "outcome": "succeeded",
            "effect": {
                "operation": operation,
                "resource": {
                    "kind": "material",
                    "id": rid,
                    "title": record["title"],
                    "materialKind": "deck",
                },
            },
        }
    )
    # A deck is a file: its excerpts are credited, not retained (production).
    ctx.library_reads.credit()
    result.text_parts = [outline]
    return result


def apply_question_commands(
    current: list[dict[str, Any]], commands: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    """A quiz's questions after the gateway's question commands, as the
    collaboration service applies them (null after_question_id is the start)."""
    out = list(current)
    for command in commands:
        kind = command.get("type")
        if kind == "add_question":
            after = command.get("after_question_id")
            ids = [q["id"] for q in out]
            out.insert(0 if after is None else ids.index(after) + 1, command["question"])
        elif kind == "replace_question":
            out = [command["question"] if q["id"] == command["question_id"] else q for q in out]
        elif kind == "remove_question":
            out = [q for q in out if q["id"] != command["question_id"]]
    return out


async def questions_locally(
    name: str, args: dict[str, Any], ctx, state: dict[str, Any], message_id: str
):
    """add_questions and add_question_media through the
    production code (tools.write_questions, tools.write_media) with the run's
    files standing in for the gateway: a quiz is created or edited as JSON, and
    every quiz it saves passes the app's quiz validation (quizcheck)."""
    from pipeline.retrieval import tools

    call_id = str(args.get("_tool_call_id") or "")

    def record_of(quiz_id: str) -> dict[str, Any] | None:
        return run_material(state, quiz_id)

    def receipt(operation: str, record: dict[str, Any]):
        body = {
            "outcome": "succeeded",
            "effect": {
                "operation": operation,
                "resource": {
                    "kind": "material",
                    "id": record["id"],
                    "title": record["title"],
                    "materialKind": "quiz",
                },
            },
        }
        if operation == "created":
            return account.receipt(body, ctx, args)
        return tools._receipt_result(body)

    async def load(quiz_id: str):
        record = record_of(quiz_id)
        if record is None or record["kind"] != "quiz":
            return tools._refused(
                f"quiz_id: {quiz_id} is not a quiz this conversation made.",
                code="unavailable_target",
            )
        return record["title"], record["questions"]

    async def create(clean, written, books):
        problem = await check_quiz(written)
        if problem:
            return tools._refused(f"Could not create the quiz: {problem}")
        record = {
            "id": material_id(message_id, call_id),
            "kind": "quiz",
            "title": str(clean.get("title") or "").strip(),
            "content": "",
            "cards": [],
            "questions": written,
            "excerpt_ids": [str(e) for e in (clean.get("excerpt_ids") or [])],
            "provenance": {"books": books} if books else None,
            "topic_id": clean.get("topic_id") or None,
            "edits": [],
        }
        record["size"] = material_size("quiz", record)
        account.tag(record, args)
        state["materials"].append(record)
        write_material(state, record)
        return receipt("created", record)

    async def edit(quiz_id, commands, books, images):
        record = record_of(quiz_id)
        updated = apply_question_commands(record["questions"], commands)
        problem = await check_quiz(updated)
        if problem:
            return tools._refused(f"Could not edit the quiz: {problem}")
        record["questions"] = updated
        record["edits"].extend(commands)
        # A figure keeps its figure:<id> asset here; the preview reads its file.
        if images:
            record["figures"] = {**record.get("figures", {}), **keep_images(state, images)}
        record["size"] = material_size("quiz", record)
        if books:
            existing = (record["provenance"] or {}).get("books") or []
            record["provenance"] = {
                **(record["provenance"] or {}),
                "books": merge_books(existing, books),
            }
        write_material(state, record)
        return receipt("edited", record)

    quizzes = tools.QuizStore(load, create, edit)
    if name == "add_question_media":
        return await tools.write_media(args, ctx, quizzes)
    return await tools.write_questions(args, ctx, quizzes)


def without_images(content: Any) -> Any:
    if not isinstance(content, list):
        return content
    return [
        {"type": part["type"], "omitted": "image"}
        if isinstance(part, dict) and part.get("type") in ("image_url", "image")
        else part
        for part in content
    ]


def material_size(kind: str, args: dict[str, Any]) -> str:
    from pipeline.retrieval.chunking import estimate_tokens

    if kind == "quiz":
        return f"{len(args.get('questions') or [])} questions"
    if kind == "flashcards":
        return f"{len(args.get('cards') or [])} cards"
    return f"{estimate_tokens(str(args.get('content') or ''))} tokens"


async def check_quiz(questions: list[Any]) -> str:
    """The app's quiz validation, or empty when the questions pass it. The
    process runs in a thread: asyncio subprocesses are unavailable on the
    Windows selector event loop that psycopg needs."""
    proc = await asyncio.to_thread(
        subprocess.run,
        ["go", "run", "./cmd/quizcheck"],
        cwd=REPO / "server",
        input=json.dumps(questions).encode(),
        capture_output=True,
    )
    out = proc.stdout + proc.stderr
    return "" if proc.returncode == 0 else out.decode().strip()[:600]


FENCE = re.compile(r"^```([\w-]*)[^\n]*\n(.*?)^```[ \t]*$", re.M | re.S)
EMBED_HTML_MAX = 64 * 1024
EMBEDS_PER_NOTE = 10
# The frame's CSP (embed/_headers) loads scripts, stylesheets and fonts from
# these origins only and allows no fetch; the SVG namespace is a name, never
# loaded.
EMBED_ORIGINS = sorted(
    set(re.findall(r"https://[\w.-]+", (EMBED / "_headers").read_text(encoding="utf-8")))
)
ORIGIN = re.compile(r"https?://[\w.-]+")
NETWORK = re.compile(r"\bfetch\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon")


async def check_note(markdown: str) -> str:
    """The note fences as the editor's import and phase 3's element will take
    them, or empty when every fence passes."""
    embeds = sum(1 for m in FENCE.finditer(markdown) if m.group(1) == "html-embed")
    if embeds > EMBEDS_PER_NOTE:
        return f"{embeds} html-embed fences; a note holds at most {EMBEDS_PER_NOTE}"
    for n, match in enumerate(FENCE.finditer(markdown), 1):
        lang, body = match.group(1), match.group(2)
        where = f"fence {n} ({lang})"
        if lang in ("chart", "plot"):
            # One question block as JSON; the app's schema checks the rest.
            try:
                block = json.loads(body)
            except json.JSONDecodeError as err:
                return f"{where} is not JSON: {err.msg}"
            if not isinstance(block, dict) or block.get("type") != lang:
                return f'{where} must be a JSON object with "type": "{lang}"'
            continue
        if lang not in ("quiz", "flashcards", "html-embed"):
            if lang == "mermaid" and not body.strip():
                return f"{where} is empty"
            continue
        try:
            data = yaml.safe_load(body)
        except yaml.YAMLError as err:
            return f"{where} is not YAML: {str(err).splitlines()[0]}"
        if not isinstance(data, dict):
            return f"{where} must be a YAML mapping"
        if lang == "quiz":
            questions = data.get("questions")
            if not isinstance(questions, list) or not questions:
                return f"{where} needs a non-empty questions list"
            problem = await check_quiz(questions)
            if problem:
                return f"{where}: {problem}"
        elif lang == "flashcards":
            cards = data.get("cards")
            if not isinstance(cards, list) or not cards:
                return f"{where} needs a non-empty cards list"
            for card in cards:
                if not isinstance(card, dict) or not all(
                    isinstance(card.get(k), str) and card[k].strip()
                    for k in ("front", "back")
                ):
                    return f"{where}: every card needs a front and a back"
        else:
            html = data.get("html")
            if not isinstance(html, str) or not html.strip():
                return f"{where} needs html"
            if len(html.encode()) > EMBED_HTML_MAX:
                return f"{where}: html is {len(html.encode())} bytes, over {EMBED_HTML_MAX}"
            outside = [
                origin
                for origin in ORIGIN.findall(html)
                if origin not in EMBED_ORIGINS and origin != "http://www.w3.org"
            ]
            if outside:
                return f"{where}: html may load only from {', '.join(EMBED_ORIGINS)} ({outside[0]})"
            if NETWORK.search(html):
                return f"{where}: html must not reach the network ({NETWORK.search(html).group(0)})"
    return ""


def save_knowledge_capture(
    state: dict[str, Any], ctx, call_id: str, run_id: str
) -> dict[str, Any]:
    """capture_library_page renders through the production tool, which keeps its
    JPEG on the ToolContext; put it on disk in the shape the page already renders."""
    import base64

    entry = next((cap for cap in ctx.captures if cap["callId"] == call_id), None)
    label, url = ctx.pending_images.get(call_id, ("", ""))
    if entry is None or not url:
        return {"type": "capture_missing", "call_id": call_id}
    n = len(state["captures"]) + 1
    path = state["run_dir"] / "captures" / f"{n}.jpg"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(base64.b64decode(url.split(",", 1)[1]))
    record = {
        "n": n,
        "call_id": call_id,
        "file_id": entry["fileId"],
        "excerpt_id": entry.get("excerptId"),
        "page": entry["page"],
        "bbox": entry["bbox"],
        "mode": "pixels",
        "image": str(path.relative_to(LOCAL)),
        "image_bytes": entry["bytes"],
        "image_px": entry["pixels"],
        "est_image_tokens": entry["estimatedImageTokens"],
        "label": label,
        "text": "",
    }
    state["captures"].append(record)
    return {"type": "capture", **record, "url": f"/api/runs/{run_id}/captures/{n}.jpg"}


def run_material(state: dict[str, Any], rid: str) -> dict[str, Any] | None:
    """A material this run wrote, else the latest copy an earlier turn saved
    (``materials/<id>.json`` under an earlier run, ids being unique), which
    joins this run as the workspace would keep it in production."""
    record = next((m for m in state["materials"] if m["id"] == rid), None)
    if record is None and re.fullmatch(r"[\w-]+", rid):
        saved = sorted(state["run_dir"].parent.glob(f"*/materials/{rid}.json"))
        if saved:
            record = json.loads(saved[-1].read_text(encoding="utf-8"))
            state["materials"].append(record)
            write_material(state, record)
    return record


def write_material(state: dict[str, Any], record: dict[str, Any]) -> None:
    path = state["run_dir"] / "materials" / f"{record['id']}.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(record, ensure_ascii=False, indent=1), encoding="utf-8")


def load_quality(target: str, workspace_id: str) -> dict[str, Any]:
    path = LOCAL / "quality" / f"{target}-{workspace_id}.json"
    return (
        json.loads(path.read_text(encoding="utf-8"))["chunks"] if path.exists() else {}
    )


class Turn:
    """One question through the patched agent. Patches are process-global, so
    the server runs one turn at a time."""

    def __init__(
        self,
        config: dict[str, Any],
        question: str,
        history: list[dict[str, Any]],
        resolver: PdfResolver,
        checkpoint: dict[str, Any] | None = None,
        prior_run: str | None = None,
    ):
        self.config, self.question, self.history, self.resolver = (
            config,
            question,
            history,
            resolver,
        )
        self.checkpoint = checkpoint
        # The run whose transcript a "full" history_mode turn replays.
        self.prior_run = prior_run
        self.id = time.strftime("%Y%m%d-%H%M%S-") + uuid.uuid4().hex[:6]
        self.run_dir = RUNS / self.id
        self.state: dict[str, Any] = {
            "run_dir": self.run_dir,
            "captures": [],
            "calls": [],
            "provider_calls": [],
            "extra": [],
            "_result_call": {},
            "compactions": [],
            "materials": [],
            # The run's Office files by id (office.py).
            "office": {},
            "stall_events": [],
        }

    async def events(self):
        import capture
        import citations

        from pipeline import elitellm, obs, registry
        from pipeline.config import cfg
        from pipeline.elitellm import client as llm_client
        from pipeline.prompts import account_chat
        from pipeline.prompts import chat as chat_prompts
        from pipeline.retrieval import (
            agent,
            compact,
            models,
            search,
            skills,
            store,
            tools,
        )
        from pipeline.retrieval.chunking import estimate_tokens

        c, state = self.config, self.state
        workspace_only = bool(c["workspace_only"])
        spec = model_spec(c["model"])
        registry.bind_request_llm(thinking=c["model"]["thinking"])
        registry.set_job_pins(registry.JobPins(captioning=spec))
        obs.set_trace(obs.new_trace_id())
        obs.start_usage()
        # None offers what production offers.
        offered = None if c["tools"] is None else set(c["tools"])
        use_capture = offered is None or capture.NAME in offered
        handler = (
            capture.make_handler(c, self.resolver, state, self.question)
            if use_capture
            else None
        )
        user = account.user_of(c)
        quality = (
            load_quality(c["target"], c["workspace_id"])
            if c["quality"]["show"] and not user
            else {}
        )
        # The gateway offers the Office tools once a completed turn read
        # office_building (store.ConversationPrompt); here only the
        # history the page still sends counts, not what a checkpoint folded.
        office_tools = any(
            (m.get("toolEvidence") or {}).get("officeTools") for m in self.history
        )
        edit_tools = any(
            (m.get("toolEvidence") or {}).get("editTools") for m in self.history
        )
        common = {
            "workspace_only": workspace_only,
            "assistant_message_id": self.id,
            "study_preferences": dict(c["study_preferences"] or {}),
            "office_tools": office_tools,
            "edit_tools": edit_tools,
        }
        if user:
            ctx = tools.ToolContext(
                workspace_id="",
                scope=await account.scope(user),
                user_id=user,
                operations=account.OPERATIONS,
                **common,
            )
        else:
            ctx = tools.ToolContext(
                workspace_id=c["workspace_id"],
                user_id="playground",
                operations=operations_for(c),
                file_ids=c["scope_file_ids"] or None,
                open_resource=dict(c["open_resource"] or {}),
                **common,
            )
        saved = {
            "chat_messages": chat_prompts.chat_messages,
            "system_prompt": chat_prompts.system_prompt,
            "account_prompt": account_chat.system_prompt,
            "gateway_read": tools._gateway_read,
            "post_operation": tools._post_operation,
            "outline": store.workspace_outline,
            "schemas_for": tools.schemas_for,
            "run": tools.run,
            "mutates": tools.mutates,
            "render": tools.render_result,
            "stream": models.stream_agent_response,
            "record": store.record_search_events,
            "location": search.Passage.location,
            "llm_stream": elitellm.stream,
            "llm_complete": elitellm.complete,
            "usable_input_limit": compact.usable_input_limit,
            "summarize": compact.summarize_checkpoint,
            "cfg": (cfg.search_top_k, cfg.search_per_file_cap),
        }

        def system_prompt(locale, *, writes=True):
            return effective_prompt(c, saved["system_prompt"](locale, writes=writes))

        def account_prompt(locale, *, writes=True):
            return effective_prompt(c, saved["account_prompt"](locale, writes=writes))

        gateway = account.Gateway(
            ctx, state, saved["gateway_read"], saved["post_operation"]
        )

        def schemas_for(ctx_):
            schemas = turn_tools(c, saved["schemas_for"](ctx_))
            state["tool_schemas"] = schemas
            return schemas

        async def run(name, args, ctx_):
            record = {
                "sequence": len(state["calls"]),
                "name": name,
                "call_id": args.get("_tool_call_id"),
                # As the model sent them, for slip analyses.
                "args": {k: v for k, v in args.items() if not k.startswith("_")},
            }
            # Blank means absent and account chat's workspace_id moves aside,
            # as production's dispatch (tools.run) has it.
            prepared = tools.dispatch_args(name, args, ctx_)
            refused = prepared if isinstance(prepared, tools.ToolResult) else None
            args = args if refused else prepared
            clean = {k: v for k, v in args.items() if not k.startswith("_")}
            if clean != record["args"]:
                record["clean_args"] = clean
            state["calls"].append(record)
            started = time.perf_counter()
            problem = (
                tools.contract.validate_args(name, clean)
                if name in tools.contract.DEFINITIONS
                else None
            )
            if refused is not None:
                result = refused
            elif offered is not None and name not in offered:
                result = tools._refused(
                    f"{name} is not offered in this configuration.",
                    code="unsupported_operation",
                )
            elif name == capture.NAME:
                result = await handler(args, ctx_)
                if (
                    state["captures"]
                    and state["captures"][-1]["call_id"] == record["call_id"]
                ):
                    cap = state["captures"][-1]
                    state["extra"].append(
                        {
                            "type": "capture",
                            **cap,
                            "url": f"/api/runs/{self.id}/captures/{cap['n']}.jpg",
                        }
                    )
            elif tools._locked(name, ctx_):
                # Production refuses a tool a skill read has not offered yet.
                result = await saved["run"](name, args, ctx_)
            elif problem:
                result = tools._refused(problem)
            elif needs := skills.missing(name, clean, ctx_.skills_read):
                result = tools._refused(
                    skills.refusal(needs, write=tools.mutates(name))
                )
            elif name == "read_skill" and (
                text := skill_text(c, clean["name"])
            ) is not None:
                # Production's _read_skill: office_building and editing offer
                # their tools.
                if clean["name"] == skills.OFFICE_BUILDING:
                    ctx_.office_tools = True
                elif clean["name"] == skills.EDITING:
                    ctx_.edit_tools = True
                result = tools._result(skills.render(clean["name"], text))
            elif name == "list_sources" and not ctx_.account:
                # Account chat lists through production with account.Gateway.
                result = await list_sources_locally(ctx_, state)
            elif name in deck.NAMES:
                result = await deck_locally(name, args, ctx_, state, self.id)
            elif name in tools.contract.HANDLER_CHECKED:
                result = await questions_locally(name, args, ctx_, state, self.id)
            elif name == "inspect_document" and (
                local := inspect_locally(args, ctx_, state)
            ) is not None:
                result = local
            elif name == "read_document" and (
                local := read_locally(args, state)
            ) is not None:
                result = local
            elif name == "create_material":
                result = await create_material_locally(args, ctx_, state, self.id)
            elif name == "create_topic":
                result = await create_topic_locally(args, ctx_, state, self.id)
            elif name == "edit_document":
                result = await edit_material_locally(args, ctx_, state)
            else:
                result = await saved["run"](name, args, ctx_)
            if result.effects:
                rid = (result.effects[0].get("resource") or {}).get("id")
                written = next((m for m in state["materials"] if m["id"] == rid), None)
                if written is not None:
                    # The page's preview reads the material file by its run.
                    state["extra"].append(
                        {"type": "material", **written, "run": self.id}
                    )
            if name == "capture_library_page" and not result.refused:
                state["extra"].append(
                    save_knowledge_capture(state, ctx_, record["call_id"], self.id)
                )
            record.update(
                elapsed_seconds=round(time.perf_counter() - started, 3),
                outcome=result.outcome,
                error=result.error,
                passages=[p.chunk_id for p in result.passages],
            )
            state["_result_call"][id(result)] = record
            return result

        def mutates(name):
            return False if name == capture.NAME else saved["mutates"](name)

        def render_result(result, numbered):
            text = saved["render"](result, numbered)
            record = state["_result_call"].get(id(result))
            if record is not None:
                shown = tools.limit_tool_result(text, tail=result.tail)
                if result.pending:
                    shown += "\n\n" + result.pending
                record.update(text_sent_to_model=shown, truncated=shown != text)
                state["extra"].append(
                    {
                        "type": "tool_text",
                        "callId": record["call_id"],
                        "name": record["name"],
                        "text": shown,
                    }
                )
            return text

        transport = c["model"].get("transport")
        structured = c["answer"]["citations"] == "structured"
        builders = {
            "openrouter": llm_client.openrouter_request,
            "openai": llm_client.openai_chat_request,
            "deepseek": llm_client.deepseek_request,
        }

        async def llm_stream(model, messages, **kw):
            """Route this turn's pin to the configured endpoint; enforce JSON only on
            tools-off calls, because a tool-capable call under json_object skips tools."""
            if (
                model.pin == spec.pin
                and structured
                and tools_off(messages, kw)
                and kw.get("response_format") is None
            ):
                kw["response_format"] = {"type": "json_object"}
            if model.pin != spec.pin or not transport:
                async for chunk in saved["llm_stream"](model, messages, **kw):
                    yield chunk
                return
            key = os.environ.get(transport["key_env"], "")
            if not key:
                raise RuntimeError(
                    f"{transport['key_env']} is not set for the transport override"
                )
            temperature = kw.get("temperature")
            body = builders[transport.get("body", "openrouter")](
                model,
                messages,
                temperature=model.temperature() if temperature is None else temperature,
                tools=kw.get("tools"),
                response_format=kw.get("response_format"),
                max_tokens=kw.get("max_tokens"),
                thinking=llm_client._thinking_for_call(model, kw.get("reasoning")),
                stream=True,
                tool_choice=kw.get("tool_choice"),
            )
            body["model"] = transport.get("wire_model") or model.model_slug
            async for event in llm_client._stream_sse(
                transport["url"], llm_client._bearer(key), body
            ):
                yield llm_client._as_obj(event)

        async def llm_complete(model, messages, **kw):
            """Non-streaming twin of llm_stream (captions in `caption` mode)."""
            if model.pin != spec.pin or not transport:
                return await saved["llm_complete"](model, messages, **kw)
            key = os.environ.get(transport["key_env"], "")
            if not key:
                raise RuntimeError(
                    f"{transport['key_env']} is not set for the transport override"
                )
            temperature = kw.get("temperature")
            body = builders[transport.get("body", "openrouter")](
                model,
                messages,
                temperature=model.temperature() if temperature is None else temperature,
                tools=kw.get("tools"),
                response_format=kw.get("response_format"),
                max_tokens=kw.get("max_tokens"),
                thinking=llm_client._thinking_for_call(model, kw.get("reasoning")),
                stream=False,
                tool_choice=kw.get("tool_choice"),
            )
            body["model"] = transport.get("wire_model") or model.model_slug
            return llm_client._as_obj(
                await llm_client._post_json(
                    transport["url"], llm_client._bearer(key), body
                )
            )

        limit_override = c["context"]["input_limit_tokens"]

        def usable_input_limit(model, **kw):
            """Force the agent's compaction threshold only; the summarizer's own
            fit check (it passes max_tokens) keeps the real limit."""
            real = saved["usable_input_limit"](model, **kw)
            if limit_override and kw.get("max_tokens") is None:
                return min(real, int(limit_override))
            return real

        async def summarize_checkpoint(**kw):
            started = time.perf_counter()
            summary = await saved["summarize"](**kw)
            record = {
                "purpose": kw.get("purpose", "checkpoint"),
                "turns_folded": len(kw.get("turns") or []),
                "kind": getattr(
                    kw.get("build"), "__name__", "checkpoint_messages"
                ).removesuffix("_messages"),
                "prior_summary_tokens": estimate_tokens(kw.get("prior_summary") or ""),
                "summary_tokens": estimate_tokens(summary),
                "elapsed_seconds": round(time.perf_counter() - started, 2),
                "summary": summary,
            }
            state["compactions"].append(record)
            state["extra"].append({"type": "compaction", **record})
            return summary

        def context_breakdown(messages, tools):
            """Estimated tokens by part of the request, the production estimator's
            total, and the limit the compactor enforces."""
            parts = {
                "system": 0,
                "memory": 0,
                "history": 0,
                "query": 0,
                "assistant": 0,
                "tool_results": 0,
            }
            counts = {"tool_results": 0, "images": 0}
            after_query = False
            for m in messages:
                role, kind, content = m.get("role"), m.get("_kind"), m.get("content")
                if isinstance(content, list):
                    text = " ".join(
                        p.get("text", "")
                        for p in content
                        if isinstance(p, dict) and p.get("type") == "text"
                    )
                    counts["images"] += sum(
                        1
                        for p in content
                        if isinstance(p, dict)
                        and p.get("type") in ("image_url", "image")
                    )
                else:
                    text = content or ""
                tokens = estimate_tokens(text)
                if role == "assistant" and m.get("tool_calls"):
                    tokens += estimate_tokens(json.dumps(m["tool_calls"]))
                if role == "system":
                    parts["system"] += tokens
                elif kind == "memory":
                    parts["memory"] += tokens
                elif kind == "query":
                    parts["query"] += tokens
                    after_query = True
                elif role == "tool":
                    parts["tool_results"] += tokens
                    counts["tool_results"] += 1
                else:
                    parts["assistant" if after_query else "history"] += tokens
            attached = set(ctx.pending_images)
            parts["images_est"] = sum(
                cap.get("est_image_tokens", 0)
                for cap in state["captures"]
                if cap["call_id"] in attached
            )
            measured = models.measure_request_context(messages, model=spec, tools=tools)
            parts["schemas"] = measured.tool_tokens
            return {
                "parts": parts,
                "counts": counts,
                "estimated_total": measured.total_tokens + parts["images_est"],
                "limit": usable_input_limit(spec),
            }

        from pipeline.retrieval import response_guard

        async def stream(messages, **kw):
            started = time.perf_counter()
            state["last_messages"] = list(messages)
            # Production's agent attached the turn's images, within its image
            # budget (Q349); only OpenAI's density switch is added here.
            request = capture.with_detail(
                messages, spec.provider_slug, c["capture"]["detail"]
            )
            context = context_breakdown(request, kw.get("tools"))
            call = len(state["provider_calls"]) + 1
            # The whole request as sent, for the page's "full context" view.
            # Images become placeholders: their base64 would be megabytes.
            sent = self.run_dir / "requests" / f"{call}.json"
            sent.parent.mkdir(exist_ok=True)
            sent.write_text(
                json.dumps(
                    {
                        "tool_choice": kw.get("tool_choice"),
                        "tools": kw.get("tools"),
                        "messages": [
                            {**m, "content": without_images(m.get("content"))}
                            for m in request
                        ],
                    },
                    ensure_ascii=False,
                    default=str,
                ),
                encoding="utf-8",
            )
            writes = sum(
                1
                for c_ in state["calls"]
                if c_["name"] in agent.WRITE_TOOLS and c_.get("outcome") == "succeeded"
            )
            if writes and tools_off(request, kw):
                # Once a write lands tools go off only on the stall guard, the
                # tool cap or the terminal call after credits run out.
                stall = {"call": call, "writes": writes}
                state["stall_events"].append(stall)
                state["extra"].append({"type": "stall", **stall})
            try:
                assembled = await saved["stream"](request, **kw)
            except Exception as exc:
                # The agent maps every provider failure to a generic client error;
                # keep the real text so the page can show it.
                state["last_error"] = f"{type(exc).__name__}: {exc}"[:600]
                raise
            # The last exchange as sent and received, for history_mode "full".
            state["final_pair"] = (list(request), assembled)
            usage = assembled.usage
            state["provider_calls"].append(
                {
                    "elapsed_seconds": round(time.perf_counter() - started, 3),
                    "input_tokens": usage.input_tokens,
                    "output_tokens": usage.output_tokens,
                    "cached_read_tokens": usage.cached_read_tokens,
                    "reasoning_tokens": usage.reasoning_tokens,
                    "tool_calls": [call.name for call in assembled.tool_calls],
                    "images_attached": len(ctx.pending_images),
                    "response_format": bool(structured and tools_off(request, kw)),
                    "transport": transport["url"] if transport else "production",
                    "context": context,
                }
            )
            if response_guard.contains_tool_protocol(assembled.text):
                # The agent withholds a response carrying tool-call markup and
                # reports it as flagged; keep what the model wrote.
                state["provider_calls"][-1]["flagged_text"] = assembled.text[:8000]
            # Output by where it went: the provider reports the total and the
            # reasoning; the visible part is split by estimate.
            written = {"answer": estimate_tokens(assembled.text or "")}
            for tool_call in assembled.tool_calls:
                written[tool_call.name] = written.get(tool_call.name, 0) + estimate_tokens(
                    tool_call.arguments or ""
                )
            state["provider_calls"][-1]["output_split"] = written
            # The turn context this call carried: open file, topics,
            # preferences, library reads. It is last in the request.
            turn_context = next(
                (
                    str(m.get("content"))
                    for m in reversed(request)
                    if m.get("_kind") == "turn_context"
                ),
                "",
            )
            state["provider_calls"][-1]["turn_context"] = turn_context
            state["extra"].append(
                {
                    "type": "context",
                    "call": len(state["provider_calls"]),
                    "reported_input": usage.input_tokens,
                    "cached_read": usage.cached_read_tokens,
                    "output": usage.output_tokens,
                    "reasoning": usage.reasoning_tokens,
                    "written": {name: n for name, n in written.items() if n},
                    "seconds": state["provider_calls"][-1]["elapsed_seconds"],
                    "turn_context": turn_context,
                    "request": f"/api/runs/{self.id}/requests/{call}.json",
                    **context,
                }
            )
            return assembled

        async def record_search_events(events):
            return None

        def location(passage):
            base = saved["location"](passage)
            q = quality.get(passage.chunk_id)
            if (
                q
                and q.get("score") is not None
                and q["score"] < c["quality"]["only_below"]
            ):
                base += c["quality"]["template"].format(
                    score=q["score"],
                    reasons="; ".join(q["reasons"]) or "no issue found",
                )
            return base

        if c["history_mode"] == "full" and self.prior_run:
            # The previous turn's transcript in place of its replayed messages
            # and evidence: every request then extends the last one exactly.
            prior = RUNS / self.prior_run / "full_history.json"
            if not prior.exists():
                raise RuntimeError(f"run {self.prior_run} kept no full history")
            transcript = json.loads(prior.read_text(encoding="utf-8"))

            def chat_messages(**kw):
                built = saved["chat_messages"](**kw)
                # In place of the numbers the evidence replay just assigned.
                ctx.citations[:] = [
                    search.Passage(**p) for p in transcript["citations"]
                ]
                ctx.evidence_passage_ids |= set(transcript["evidence_passage_ids"])
                return [built[0], *transcript["messages"], built[-1]]

            chat_prompts.chat_messages = chat_messages
        chat_prompts.system_prompt = system_prompt
        account_chat.system_prompt = account_prompt
        if ctx.account:
            tools._gateway_read, tools._post_operation = gateway.read, gateway.post
            store.workspace_outline = account.outline_with_run(saved["outline"], state)
        tools.schemas_for, tools.run = schemas_for, run
        tools.mutates, tools.render_result, models.stream_agent_response = (
            mutates,
            render_result,
            stream,
        )
        store.record_search_events, search.Passage.location = (
            record_search_events,
            location,
        )
        elitellm.stream, elitellm.complete = llm_stream, llm_complete
        compact.usable_input_limit, compact.summarize_checkpoint = (
            usable_input_limit,
            summarize_checkpoint,
        )
        cfg.search_top_k, cfg.search_per_file_cap = (
            c["search"]["top_k"],
            c["search"]["per_file_cap"],
        )
        self.run_dir.mkdir(parents=True, exist_ok=True)
        started = time.perf_counter()
        recorded: list[dict[str, Any]] = []
        mode = c["answer"]["citations"]
        blocks: dict[str, str] = {}
        renum: citations.Renumberer | None = None
        version = 0
        final_answer: str | None = None

        def final_citations(order: list[int]) -> dict[str, Any]:
            nonlocal version
            version += 1
            used = [ctx.citations[n - 1].as_citation() for n in order]
            unused = [
                p.as_citation()
                for i, p in enumerate(ctx.citations)
                if i + 1 not in order
            ]
            return {
                "type": "citations",
                "version": version,
                "final": True,
                "citations": used,
                "unused": unused,
            }

        async def structured_answer(raw: str) -> tuple[str, list[int], dict[str, Any]]:
            items = citations.parse_structured(raw)
            note: dict[str, Any] = {"repaired": False, "parse_failed": False}
            if items is None and state.get("last_messages"):
                note["repaired"] = True
                repair = state["last_messages"] + [
                    {"role": "assistant", "content": raw},
                    {"role": "user", "content": citations.REPAIR_PROMPT},
                ]
                assembled = await models.stream_agent_response(
                    repair, model=spec, tools=None
                )
                items = citations.parse_structured(assembled.text)
                state["repair_raw"] = assembled.text
            if items is None:
                note["parse_failed"] = True
                return raw, [], note
            text, order = citations.render_structured(items, len(ctx.citations))
            return text, order, note

        async def shaped(event: dict[str, Any]):
            """Apply the citation mode to one agent event; may yield several."""
            nonlocal renum, final_answer, version
            t = event.get("type")
            if t == "citations":
                version = max(version, event.get("version", 0))
            if t == "error" and state.get("last_error"):
                event = {**event, "detail": state["last_error"]}
            if mode == "as_is" or t == "citations":
                yield event
                return
            if t == "block_start":
                blocks[event["blockId"]] = ""
                renum = citations.Renumberer(lambda: len(ctx.citations))
                yield event
            elif t == "block_delta":
                blocks[event["blockId"]] = (
                    blocks.get(event["blockId"], "") + event["text"]
                )
                if mode == "renumber" and renum is not None:
                    out = renum.push(event["text"])
                    if out:
                        yield {**event, "text": out}
                else:
                    yield event
            elif t == "block_end":
                raw = blocks.get(event["blockId"], "")
                if mode == "renumber" and renum is not None:
                    tail = renum.flush()
                    if tail:
                        yield {
                            "type": "block_delta",
                            "blockId": event["blockId"],
                            "text": tail,
                        }
                    yield event
                    if event.get("kind") == "answer":
                        final_answer, order = citations.renumber(
                            raw, len(ctx.citations)
                        )
                        yield final_citations(order)
                elif event.get("kind") == "answer":
                    text, order, note = await structured_answer(raw)
                    final_answer = text
                    yield event
                    yield {
                        "type": "answer_rendered",
                        "blockId": event["blockId"],
                        "text": text,
                        **note,
                    }
                    yield final_citations(order)
                else:
                    yield event
            elif t == "error" and state.get("last_error"):
                yield {**event, "detail": state["last_error"]}
            elif t == "done":
                if final_answer is not None:
                    yield {
                        **event,
                        "answer_raw": event.get("answer", ""),
                        "answer": final_answer,
                    }
                else:
                    yield event
            else:
                yield event

        try:
            with preference_wording(c), office.local_gateway(state):
                async for raw_event in agent.run_agent(
                    query=self.question,
                    ctx=ctx,
                    history=self.history,
                    model=spec,
                    locale=c["locale"],
                    checkpoint=self.checkpoint,
                ):
                    for extra in state["extra"]:
                        recorded.append(extra)
                        yield extra
                    state["extra"].clear()
                    async for event in shaped(raw_event):
                        if event.get("type") != "block_delta":
                            recorded.append(event)
                        yield event
        except Exception as exc:  # noqa: BLE001 - keep the failed turn on disk
            event = {
                "type": "error",
                "code": "harness_exception",
                "message": f"{type(exc).__name__}: {exc}",
            }
            recorded.append(event)
            yield event
        finally:
            # Production's agent.run_agent: an unfinished PowerPoint is kept.
            for m in self.state["materials"]:
                if m["kind"] == "deck" and not m.get("pptx"):
                    production_deck.keep(
                        m,
                        self.run_dir / "materials" / m["id"],
                        tools.deck_owner(ctx),
                    )
            chat_prompts.chat_messages = saved["chat_messages"]
            chat_prompts.system_prompt = saved["system_prompt"]
            account_chat.system_prompt = saved["account_prompt"]
            tools._gateway_read, tools._post_operation = (
                saved["gateway_read"],
                saved["post_operation"],
            )
            store.workspace_outline = saved["outline"]
            tools.schemas_for, tools.run = saved["schemas_for"], saved["run"]
            tools.mutates, tools.render_result, models.stream_agent_response = (
                saved["mutates"],
                saved["render"],
                saved["stream"],
            )
            store.record_search_events, search.Passage.location = (
                saved["record"],
                saved["location"],
            )
            elitellm.stream, elitellm.complete = (
                saved["llm_stream"],
                saved["llm_complete"],
            )
            compact.usable_input_limit, compact.summarize_checkpoint = (
                saved["usable_input_limit"],
                saved["summarize"],
            )
            cfg.search_top_k, cfg.search_per_file_cap = saved["cfg"]
            registry.set_job_pins(None)
        done = next((e for e in reversed(recorded) if e.get("type") == "done"), {})
        usage = obs.current_usage()
        summary = {
            "id": self.id,
            "started_unix": time.time() - (time.perf_counter() - started),
            "elapsed_seconds": round(time.perf_counter() - started, 2),
            "config": c,
            "question": self.question,
            "history": self.history,
            "system_prompt": (account_prompt if ctx.account else system_prompt)(
                c["locale"]
            ),
            "tool_schemas": state.get("tool_schemas", []),
            "answer": done.get("answer", ""),
            "answer_raw": done.get("answer_raw"),
            "repair_raw": state.get("repair_raw"),
            "citation_mode": mode,
            "telemetry": done.get("telemetry"),
            "citations": next(
                (
                    e["citations"]
                    for e in reversed(recorded)
                    if e.get("type") == "citations"
                ),
                [],
            ),
            "usage": usage.as_dict() if usage is not None else None,
            "provider_calls": state["provider_calls"],
            "calls": state["calls"],
            "captures": state["captures"],
            "compactions": state["compactions"],
            "checkpoint_in": self.checkpoint,
            "events": recorded,
            # What the loop read and wrote. Materials carry their own
            # provenance books, which is the attribution a real material keeps.
            "workspace_only": workspace_only,
            "library_reads": [
                {"excerpt_id": r.excerpt_id, "start": r.start, "section": r.section}
                for r in ctx.library_reads.reads
            ],
            "stall_events": state["stall_events"],
            "materials": state["materials"],
        }
        (self.run_dir / "run.json").write_text(
            json.dumps(summary, ensure_ascii=False, indent=1), encoding="utf-8"
        )
        if state.get("final_pair") and summary.get("answer"):
            # The transcript a "full" history_mode follow-up replays: the last
            # request after its system prompt, then the final response as
            # received (reasoning kept). A tool-called AskUser goes in as the
            # answer it rendered, since a call needs a result after it.
            request, assembled = state["final_pair"]
            final = {
                k: v
                for k, v in (assembled.provider_message or {}).items()
                if k != "tool_calls"
            }
            final.update(role="assistant", content=summary["answer"])
            # The turn's numbered passages go with it: the kept tool results
            # cite by these numbers, so the next turn numbers on from them.
            (self.run_dir / "full_history.json").write_text(
                json.dumps(
                    {
                        "messages": [
                            *(m for m in request if m.get("role") != "system"),
                            final,
                        ],
                        "citations": [asdict(p) for p in ctx.citations],
                        "evidence_passage_ids": sorted(ctx.evidence_passage_ids),
                    },
                    ensure_ascii=False,
                    default=str,
                ),
                encoding="utf-8",
            )
        yield {
            "type": "run_saved",
            "id": self.id,
            "elapsed_seconds": summary["elapsed_seconds"],
            "usage": summary["usage"],
        }


def build_app(target: str):
    from pipeline import registry
    from pipeline.config import cfg
    from pipeline.prompts import chat as chat_prompts
    from pipeline.retrieval import library, store, tools

    # There is no gateway here: create_material and edit_document are handled in
    # process and write files. This only makes tool admission decide as it does
    # in production, so the offered tools match what a real turn would see.
    cfg.gateway_url = cfg.gateway_url or "http://playground.invalid"
    cfg.pipeline_secret = cfg.pipeline_secret or "playground"
    # Production's image holds ppt-master; here it is cloned on first use.
    deck.ensure_ppt_master()
    app = FastAPI(title="Capy agentic playground")
    resolver = PdfResolver(target)
    turn_lock = asyncio.Lock()
    # A running turn temporarily patches prompts and schemas with its own config.
    production_schemas = tools.schemas_for
    production_prompt = chat_prompts.system_prompt
    from pipeline.prompts import account_chat

    production_account_prompt = account_chat.system_prompt
    production_preferences = preference_texts()

    async def library_summary() -> dict[str, Any] | None:
        """What Library turns read: the live library's current books, their
        excerpts and the topic catalog, or None when no library URL is set."""
        if not library.enabled():
            return None
        pool = await library.pool()
        async with pool.connection() as conn:
            cur = await conn.execute(
                "SELECT (SELECT count(*) FROM library_books) AS books, "
                "(SELECT count(*) FROM library_excerpts e JOIN library_books b ON b.content_id = e.content_id) AS excerpts, "
                "(SELECT count(*) FROM library_topics) AS topics"
            )
            row = await cur.fetchone()
        return dict(row)

    async def reconnect() -> None:
        """Reopen the ingest-host tunnel if it died since the last request, and
        drop both pools when it did: their connections went with the old tunnel."""
        if target != "local" and ensure_tunnel():
            await store.close_pool()
            await library.close_pool()

    @app.on_event("shutdown")
    async def close_library():
        await library.close_pool()
        office.close()

    @app.get("/", response_class=HTMLResponse)
    def index():
        return (ROOT / "scripts/ui.html").read_text(encoding="utf-8")

    @app.get("/api/state")
    async def state():
        await reconnect()
        pool = await store.pool()
        async with pool.connection() as conn:
            cur = await conn.execute(
                "SELECT provider_slug, model_slug, version, thinking_levels, default_thinking, capabilities "
                "FROM model_configs WHERE enabled AND 'chat' = ANY(slots) ORDER BY 1, 2, 3"
            )
            models = [dict(r) for r in await cur.fetchall()]
            cur = await conn.execute(
                "SELECT w.id, w.name, count(f.id) AS files, (SELECT count(*) FROM rag_file_contents fc JOIN rag_chunks c ON c.content_id = fc.content_id WHERE fc.workspace_id = w.id) AS chunks "
                "FROM workspaces w LEFT JOIN files f ON f.workspace_id = w.id AND f.trashed_at IS NULL GROUP BY 1, 2 ORDER BY 4 DESC, 2"
            )
            workspaces = [dict(r) for r in await cur.fetchall()]
        quality = sorted(p.name for p in (LOCAL / "quality").glob(f"{target}-*.json"))
        # Adhoc pins saved in configs join the picker beside the catalog.
        adhoc: dict[tuple, dict[str, Any]] = {}
        for p in sorted(CONFIGS.glob("*.json")):
            m = json.loads(p.read_text(encoding="utf-8")).get("model") or {}
            if m.get("adhoc"):
                key = (m["provider_slug"], m["model_slug"], m.get("version", 1))
                adhoc.setdefault(key, m)
        return {
            "target": target,
            # Where runs keep their files, for paths a reader opens in Finder.
            "local": str(LOCAL),
            "configs": sorted(p.stem for p in CONFIGS.glob("*.json")),
            "defaults": DEFAULT_CONFIG,
            "models": models,
            "adhoc_models": list(adhoc.values()),
            "workspaces": workspaces,
            "library": await library_summary(),
            "quality_files": quality,
            "runs": sorted(
                (p.name for p in RUNS.glob("*/run.json") for p in [p.parent]),
                reverse=True,
            )[:200],
        }

    @app.get("/api/workspaces/{workspace_id}/files")
    async def files(workspace_id: str):
        outline = await store.workspace_outline(workspace_id)
        return [
            {
                "id": f["id"],
                "name": f["name"],
                "chunks": f["chunks"],
                "status": f["status"],
            }
            for f in outline["files"]
        ]

    @app.get("/api/configs/{name}")
    def get_config(name: str):
        path = CONFIGS / f"{name}.json"
        if not path.exists():
            raise HTTPException(404)
        return {
            "raw": json.loads(path.read_text(encoding="utf-8")),
            "effective": load_config(name),
        }

    @app.put("/api/configs/{name}")
    async def put_config(name: str, request: Request):
        if not name.replace("-", "").replace("_", "").isalnum():
            raise HTTPException(400, "config names are letters, digits, - and _")
        raw = await request.json()
        merged(raw)
        (CONFIGS / f"{name}.json").write_text(
            json.dumps(raw, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )
        return {"saved": name}

    @app.post("/api/prompt")
    async def prompt(request: Request):
        """The two layers a turn sends: the system prompt and the tools array."""
        from pipeline.prompts import account_chat
        from pipeline.retrieval import contract, profiles, tools

        c = merged(await request.json())
        if user := account.user_of(c):
            await reconnect()
            ctx = tools.ToolContext(
                workspace_id="",
                scope=await account.scope(user),
                user_id=user,
                workspace_only=c["workspace_only"],
                operations=account.OPERATIONS,
            )
            base, rules = production_account_prompt(c["locale"]), account_chat.ALL_SOURCES_RULES

            def schemas(c_):
                # The config's narrowing and descriptions over the account copy
                # (a turn applies them before it; only list_sources differs, as
                # the profile replaces its description).
                return turn_tools(c_, profiles.account.schemas(ctx))
        else:
            ctx = tools.ToolContext(
                workspace_id=c["workspace_id"],
                user_id="playground",
                workspace_only=c["workspace_only"],
                operations=operations_for(c),
            )
            base, rules = production_prompt(c["locale"]), chat_prompts.ALL_SOURCES_RULES

            def schemas(c_):
                return turn_tools(c_, production_schemas(ctx))

        # The pinned version's topic catalog rides in the knowledge tool
        # descriptions, so this reads the library exactly as a turn does.
        await tools.load_library_catalog(ctx)
        return {
            "prompt": effective_prompt(c, base, with_all_sources=False),
            "all_sources_rules": rules,
            "full_prompt": effective_prompt(c, base),
            "tools": schemas(c),
            "skills": skill_texts(c),
            "preferences": production_preferences,
            "tool_prompts": {
                s["function"]["name"]: tool_prompt(s["function"])
                for s in schemas({**c, "tool_descriptions": {}})
            },
        }

    @app.post("/api/turn")
    async def turn(request: Request):
        await reconnect()
        body = await request.json()
        config = {**merged(body["config"]), "target": target}
        try:
            spec = model_spec(config["model"])
            if spec.resolve_thinking(config["model"]["thinking"]) in ("", "instant"):
                raise registry.RegistryError("Chat requires thinking to be enabled.")
        except registry.RegistryError as exc:
            raise HTTPException(400, str(exc)) from exc

        async def relay():
            async with turn_lock:
                run = Turn(
                    config,
                    body["question"],
                    body.get("history") or [],
                    resolver,
                    body.get("checkpoint"),
                    body.get("prior_run"),
                )
                async for event in run.events():
                    yield "data: " + json.dumps(event, ensure_ascii=False) + "\n\n"

        return StreamingResponse(relay(), media_type="text/event-stream")

    @app.get("/api/runs/{run_id}")
    def get_run(run_id: str):
        path = RUNS / run_id / "run.json"
        if not path.exists():
            raise HTTPException(404)
        return FileResponse(path)

    @app.get("/api/runs/{run_id}/materials/{name}")
    def get_material_file(run_id: str, name: str):
        path = RUNS / run_id / "materials" / name
        if path.parent.parent.parent != RUNS or not path.exists():
            raise HTTPException(404)
        return FileResponse(path, filename=name)

    @app.get("/api/runs/{run_id}/requests/{name}")
    def get_request(run_id: str, name: str):
        path = RUNS / run_id / "requests" / name
        if path.parent.parent.parent != RUNS or not path.exists():
            raise HTTPException(404)
        return FileResponse(path)

    @app.get("/api/runs/{run_id}/captures/{name}")
    def get_capture(run_id: str, name: str):
        path = RUNS / run_id / "captures" / name
        if not path.exists():
            raise HTTPException(404)
        return FileResponse(path)

    @app.get("/api/runs/{run_id}/assets/{name}")
    def get_asset(run_id: str, name: str):
        """A figure a note placed, as the note stores it (save_figures)."""
        path = RUNS / run_id / "assets" / name
        if path.parent.parent.parent != RUNS or not path.exists():
            raise HTTPException(404)
        return FileResponse(path)

    @app.get("/api/runs/{run_id}/slides/{deck_id}/{n}.svg")
    def get_slide(run_id: str, deck_id: str, n: int):
        """A written slide as one image: an <img> loads nothing an SVG links,
        so its figures are inlined."""
        import base64

        materials = RUNS / run_id / "materials"
        path = materials / f"{deck_id}.json"
        if materials.parent.parent != RUNS or not path.exists():
            raise HTTPException(404)
        slides = json.loads(path.read_text(encoding="utf-8"))["deck"]["slides"]
        if not 1 <= n <= len(slides) or not slides[n - 1]["svg"]:
            raise HTTPException(404)
        images = materials / deck_id / "images"

        def inline(match: re.Match) -> str:
            data = base64.b64encode((images / match.group(2)).read_bytes()).decode()
            return f'href="data:image/jpeg;base64,{data}"'

        svg = SLIDE_FIGURE.sub(inline, slides[n - 1]["svg"])
        return Response(svg, media_type="image/svg+xml")

    @app.get("/preview/{name:path}")
    def preview(name: str):
        if not (PREVIEW / "index.html").exists():
            return HTMLResponse(
                f"<p>Build the preview first, from the repository root:</p><pre>{PREVIEW_BUILD}</pre>",
                status_code=503,
            )
        path = (PREVIEW / (name or "index.html")).resolve()
        if not path.is_relative_to(PREVIEW.resolve()) or not path.is_file():
            raise HTTPException(404)
        return FileResponse(path)

    @app.get("/embed/")
    def embed():
        """The app's frame for interactive blocks (embed/, as vite-embed.ts
        serves it in development) with the headers of its _headers rule."""
        lines = (EMBED / "_headers").read_text(encoding="utf-8").splitlines()
        headers = dict(
            (key.strip(), value.strip())
            for key, _, value in (
                line.partition(":") for line in lines if line.startswith(" ")
            )
        )
        return HTMLResponse(
            (EMBED / "index.html").read_text(encoding="utf-8"), headers=headers
        )

    @app.get("/mathlive/mathlive-static.css")
    def mathlive_static_css():
        # MathPreview draws with MathLive's static stylesheet, rewritten as
        # vite-mathlive.ts serves it (fonts from the absolute path below).
        css = (REPO / "node_modules/mathlive/mathlive-static.css").read_text(
            encoding="utf-8"
        )
        css = css.replace('font-display:"swap"', "font-display:swap").replace(
            "url(fonts/", "url(/mathlive/fonts/"
        )
        return Response(css, media_type="text/css")

    @app.get("/mathlive/fonts/{name}")
    def mathlive_font(name: str):
        # The static stylesheet's fonts.
        path = REPO / "node_modules/mathlive/fonts" / name
        if path.parent != REPO / "node_modules/mathlive/fonts" or not path.exists():
            raise HTTPException(404)
        return FileResponse(path, media_type="font/woff2")

    @app.get("/api/library/figures/{figure_id}")
    async def library_figure(figure_id: str):
        """Go's route for a chat answer's library figure, so the answer
        preview draws it from the same path (pipeline answer_figure)."""
        await reconnect()
        try:
            shown = await tools.answer_figure(figure_id)
        except tools.FigureUnavailable as exc:
            raise HTTPException(503, str(exc)) from exc
        if shown is None:
            raise HTTPException(404, "library figure not found")
        return shown

    @app.get("/api/page")
    async def page(file_id: str, page: int, bbox: str | None = None):
        import capture

        box = [float(v) for v in bbox.split(",")] if bbox else None
        try:
            jpeg, _ = capture.render(await resolver.path(file_id), page, box, 1400)
        except (KeyError, ValueError) as exc:
            raise HTTPException(404, str(exc)) from exc
        return Response(jpeg, media_type="image/jpeg")

    return app


def check_decks() -> None:
    """Outline, slide checks, figures and export, through the
    local handler. Runs ppt-master's checker and exporter (cloned on first use)."""
    from tempfile import TemporaryDirectory

    from pipeline.retrieval import skills, tools

    deck.ensure_ppt_master()

    def slide(body: str = '<text x="64" y="300">A tangent meets the radius at 90°.</text>', bounds: str = "64 260 1152 60", lang: str = "en-GB") -> str:
        return (
            f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720" lang="{lang}" '
            'data-pptx-page-role="content" font-family="Arial" font-size="20">'
            '<rect id="background" data-pptx-role="background" x="0" y="0" width="1280" height="720" fill="#FAF8F4"/>'
            f'<g id="body" data-pptx-bounds="{bounds}" fill="#1C1C1A">{body}</g></svg>'
        )

    async def flow(run_dir: Path) -> None:
        ctx = tools.ToolContext(workspace_id="ws", user_id="u", operations=BUILD_OPERATIONS)
        state = {"materials": [], "captures": [], "run_dir": run_dir}
        outline = {
            "title": "Tangents",
            "slides": [
                {"title": "Tangent meets radius", "brief": "From: tangents are lines. To: the radius meets one at 90°."},
                {"title": "Two tangents", "brief": "Contrast the rule TA = TB with why it holds (RHS)."},
            ],
            "_tool_call_id": "c1",
        }
        made = await deck_locally("create_deck", outline, ctx, state, "m1")
        assert not made.refused, made.text()
        record = state["materials"][0]
        rid = record["id"]
        assert "1. Tangent meets radius (to write)" in made.text()
        assert "Reference slide toc" in skills.SKILLS[skills.DECK_BUILDING].text()
        long = '<text x="64" y="300">' + "far too long for this box " * 8 + "</text>"
        for args, says in (
            ({"slide": 1, "svg": "<svg"}, "does not parse"),
            ({"slide": 1, "svg": slide().replace('viewBox="0 0 1280 720"', 'viewBox="0 0 800 600"')}, "viewBox must be"),
            ({"slide": 1, "svg": slide(lang="")}, "needs lang"),
            ({"slide": 1, "svg": slide(body=long, bounds="64 260 300 60")}, "refused by the checker"),
            ({"slide": 1, "svg": slide(body='<image href="../images/c13.jpg" x="64" y="260" width="40" height="30"/>')}, "was not made this turn"),
            ({"slide": 9, "svg": slide()}, "the PowerPoint has 2 slides"),
        ):
            refused = await deck_locally("write_slide", {"deck_id": rid, **args}, ctx, state, "m1")
            assert refused.refused and says in refused.text(), refused.text()
        first = await deck_locally("write_slide", {"deck_id": rid, "slide": 1, "svg": slide()}, ctx, state, "m1")
        assert not first.refused and "1. Tangent meets radius (written)" in first.text(), first.text()
        assert "pptx" not in record and record["size"] == "1 of 2 slides written"
        # Figures are captured pages, cropped to the figure.
        from PIL import Image

        image = run_dir / "captures" / "1.jpg"
        image.parent.mkdir(parents=True)
        Image.new("RGB", (40, 30), "white").save(image)
        for page, bbox in ((12, [0, 0, 1000, 1000]), (14, [100, 200, 600, 700])):
            state["captures"].append(
                {"page": page, "bbox": bbox, "image": str(image.relative_to(run_dir.parent.parent))}
            )
        figure = '<image href="../images/c{}.jpg" x="64" y="260" width="40" height="30" preserveAspectRatio="xMidYMid meet"/>'
        whole = await deck_locally("write_slide", {"deck_id": rid, "slide": 2, "svg": slide(body=figure.format(1))}, ctx, state, "m1")
        assert whole.refused and "capture 1 is a whole page" in whole.text(), whole.text()
        done = await deck_locally("write_slide", {"deck_id": rid, "slide": 2, "svg": slide(body=figure.format(2))}, ctx, state, "m1")
        assert not done.refused and "the deck is exported" in done.text(), done.text()
        assert (run_dir.parent.parent / record["pptx"]).stat().st_size > 10_000
        assert (run_dir / "materials" / rid / "images" / "c2.jpg").exists()
        # The exported PPTX is the document from now on.
        again = await deck_locally("write_slide", {"deck_id": rid, "slide": 1, "svg": slide()}, ctx, state, "m1")
        assert again.refused and "now the document" in again.text(), again.text()
        bad_args = await deck_locally("create_deck", {"title": "x", "slides": []}, ctx, state, "m1")
        assert bad_args.refused and "arguments invalid" in bad_args.text()

    with TemporaryDirectory() as tmp:
        asyncio.run(flow(Path(tmp) / "runs" / "r1"))

    # The Sources slide wraps each credit with ppt-master's text_measure and
    # passes its checker: OpenStax Physics's one-line credit ran 17.6% off the
    # canvas, and every deck crediting it failed to export (2026-10-30).
    physics = {
        "id": "physics",
        "title": "Physics",
        "authors": ["Paul Peter Urone", "Roger Hinrichs", "Fatih Gozuacik", "Denise Pattison", "Catherine Tabor"],
        "edition": "1st edition, Texas Education Agency, 2020 WEB PDF",
        "license": "CC BY 4.0",
        "excerptIds": ["exc_1"],
    }
    with TemporaryDirectory() as tmp:
        project = Path(tmp)
        record = production_deck.create({"title": "Relativity", "slides": [{"title": "One idea", "brief": "b"}]}, "deck_sources")
        record["deck"]["slides"][0]["svg"] = slide()
        production_deck.add_books(record, [physics, {**physics, "id": "physics_2"}])
        problem = production_deck.save(record, project, project / "deck.pptx")
        assert problem is None, problem
        assert "<tspan" in (project / "svg_output" / "02_sources.svg").read_text(encoding="utf-8")
        assert (project / "deck.pptx").stat().st_size > 10_000
        # Too many credits for the module's height: ours, said so, not the model's slide.
        production_deck.add_books(record, [{**physics, "id": f"physics_{n}"} for n in range(3, 12)])
        problem = production_deck.save(record, project, project / "deck.pptx")
        assert problem and problem.ours and "cannot hold them all" in problem.text, problem


def check_questions() -> None:
    """The question tools through the run's files: a new quiz saving its valid
    question and naming the other, the fix, an open question and a plot, each
    saved quiz passing quizcheck; a note's quiz fence expanded the same way."""
    from tempfile import TemporaryDirectory

    from pipeline.retrieval import tools

    async def write(name: str, args: dict[str, Any], ctx, state, call: str):
        return await questions_locally(name, {**args, "_tool_call_id": call}, ctx, state, "m1")

    async def flow(run_dir: Path) -> None:
        ctx = tools.ToolContext(
            workspace_id="ws", user_id="u", operations=BUILD_OPERATIONS, assistant_message_id="m1"
        )
        state = {"materials": [], "captures": [], "run_dir": run_dir}
        resting = {"question": "Resting potential?", "accepted": ["about -70"], "unit": "mV"}
        made = await write(
            "add_questions",
            {
                "title": "Neurons",
                "questions": [
                    {"question": "Which ion enters first?", "options": ["Na+", "K+"], "correct": "Na+"},
                    resting,
                ],
            },
            ctx, state, "c1",
        )
        assert made.outcome == "succeeded", made.text()
        assert "questions[1].accepted[0]: expected a plain number" in made.text(), made.text()
        quiz = state["materials"][0]
        assert len(quiz["questions"]) == 1
        fixed = await write(
            "add_questions",
            {"quiz_id": quiz["id"], "questions": [{**resting, "accepted": ["-70 mV"]}]},
            ctx, state, "c2",
        )
        assert not fixed.refused, fixed.text()
        scheme = [{"text": "Na+ channels open", "marks": 1}, {"text": "Na+ flows in", "marks": 1}]
        opened = await write(
            "add_questions",
            {
                "quiz_id": quiz["id"],
                "questions": [
                    {
                        "question": "Explain depolarisation.",
                        "marks": 2,
                        "markscheme": scheme,
                        "model_answer": "Voltage-gated Na+ channels open and Na+ flows in.",
                    }
                ],
            },
            ctx, state, "c3",
        )
        assert not opened.refused and len(quiz["questions"]) == 3, opened.text()
        plot = {
            "type": "plot", "title": "Action potential", "xTitle": "t (ms)", "yTitle": "V (mV)",
            "series": [{"name": "Vm", "points": [[0, -70], [1, 30], [2, -80]]}],
        }
        first = quiz["questions"][0]["id"]
        drawn = await write(
            "add_question_media", {"quiz_id": quiz["id"], "question_id": first, "media": plot},
            ctx, state, "c4",
        )
        assert not drawn.refused, drawn.text()
        assert [b["type"] for b in quiz["questions"][0]["parts"][0]["blocks"]] == ["text", "plot"]
        # A note's quiz fence takes the same shapes, expanded before it is saved;
        # a YAML slip is repaired and named.
        fence = "```quiz\nquestions:\n  - question: Q?\n    options: [A, B],\n    correct: A\n```\n"
        note = await create_material_locally(
            {"kind": "note", "content": "# N\n\n" + fence, "_tool_call_id": "c5"}, ctx, state, "m1"
        )
        assert not note.refused and '"correct": [0]' in state["materials"][-1]["content"], note.text()
        assert "Repaired content quiz fence 1 (trailing commas)" in note.text(), note.text()
        # A later turn of the conversation adds to the quiz an earlier one made.
        later = {"materials": [], "captures": [], "run_dir": run_dir.parent / "r2"}
        growth = {"question": "Growth?", "accepted": ["5%"], "unit": "%"}
        more = await write("add_questions", {"quiz_id": quiz["id"], "questions": [growth]}, ctx, later, "c6")
        assert not more.refused and len(later["materials"][0]["questions"]) == 4, more.text()

    with TemporaryDirectory() as tmp:
        asyncio.run(flow(Path(tmp) / "runs" / "r1"))


def check_figures() -> None:
    """A note placing a library figure keeps its stored crop under the run's
    assets/ and records it for the preview; an edit adds its own, and a quiz
    question takes one through add_question_media as an image block."""
    import io
    from dataclasses import replace
    from tempfile import TemporaryDirectory
    from unittest.mock import patch

    from PIL import Image

    from pipeline.retrieval import library, tools

    figure = library.Figure(
        id="fig_1", book_title="B", page=3, bbox=[0, 0, 500, 500], label="Figure 1",
        description="",
        credit="CC BY 4.0", decorative=False, excluded=False, withheld=False,
        object_key="books/x.pdf", excerpt_ids=["exc_1"], blank=[],
    )
    buffer = io.BytesIO()
    Image.new("RGB", (1, 1), "white").save(buffer, "JPEG")
    crop = buffer.getvalue()

    async def figures(ids):
        return {i: replace(figure, id=i) for i in ids}

    def stored(key):
        return crop

    async def provenance(excerpt_ids):
        return [{"id": "b", "title": "B", "excerptIds": list(excerpt_ids), "version": 1}]

    async def flow(run_dir: Path) -> None:
        ctx = tools.ToolContext(workspace_id="ws", user_id="u", operations=BUILD_OPERATIONS)
        ctx.library_reads.note("exc_1", 0, "1.1")
        state = {"materials": [], "captures": [], "run_dir": run_dir}
        made = await create_material_locally(
            {"kind": "note", "content": "# A\n\n![](figure:fig_1)", "_tool_call_id": "c1"}, ctx, state, "m1"
        )
        assert not made.refused, made.text()
        note = state["materials"][-1]
        assert note["content"] == "# A\n\n![Figure 1 (CC BY 4.0)](figure:fig_1)"
        assert note["figures"] == {"fig_1": {"file": "assets/fig_1.jpg", "bytes": len(crop)}}
        assert (run_dir / "assets" / "fig_1.jpg").read_bytes() == crop
        assert note["provenance"]["books"][0]["excerptIds"] == ["exc_1"]
        edited = await edit_material_locally(
            {"target": {"kind": "material", "id": note["id"]}, "excerpt_ids": ["exc_1"],
             "commands": [{"type": "insert_markdown", "markdown": "![x](figure:fig_2)"}]},
            ctx, state,
        )
        assert not edited.refused and set(note["figures"]) == {"fig_1", "fig_2"}, edited.text()
        ctx.assistant_message_id = "m1"
        made = await questions_locally(
            "add_questions",
            {"title": "Q", "_tool_call_id": "c3", "questions": [
                {"question": "Which?", "options": ["a", "b"], "correct": "a"}]},
            ctx, state, "m1",
        )
        assert not made.refused, made.text()
        quiz = state["materials"][-1]
        placed = await questions_locally(
            "add_question_media",
            {"quiz_id": quiz["id"], "question_id": quiz["questions"][0]["id"],
             "media": {"type": "figure", "id": "fig_3"}, "_tool_call_id": "c4"},
            ctx, state, "m1",
        )
        assert not placed.refused, placed.text()
        image = quiz["questions"][0]["parts"][0]["blocks"][-1]
        assert image == {"type": "image", "image": {"assetId": "figure:fig_3"}, "width": 1,
                         "height": 1, "description": "Figure 1",
                         "attribution": "Figure 1 (CC BY 4.0)"}, image
        assert set(quiz["figures"]) == {"fig_3"}

    with (
        TemporaryDirectory() as tmp,
        patch.object(library, "figures", new=figures),
        patch.object(library, "provenance", new=provenance),
        patch("pipeline.store.blobstore.library_read_bytes", new=stored),
    ):
        asyncio.run(flow(Path(tmp) / "runs" / "r1"))


def check_edits() -> None:
    """inspect_document, read_document and edit_document on a run's note and
    card set: blocks keep their ids across edits and turns, edits land where
    their ids say, and a stale expectation refuses the whole call."""
    from tempfile import TemporaryDirectory

    from pipeline.retrieval import tools

    async def flow(run_dir: Path) -> None:
        ctx = tools.ToolContext(workspace_id="ws", user_id="u", operations=BUILD_OPERATIONS)
        state = {"materials": [], "captures": [], "run_dir": run_dir}
        made = await create_material_locally(
            {"kind": "note", "title": "T", "content": "# T\nIntro.\n\n- a\n- b", "_tool_call_id": "c1"},
            ctx, state, "m1",
        )
        assert not made.refused and "It wrote blocks b1, b2, b3." in made.text(), made.text()
        note = state["materials"][-1]
        target = {"kind": "material", "id": note["id"]}
        seen = inspect_locally({"target": target}, ctx, state).text()
        assert "[b1] (heading) # T\n[b2] (paragraph) Intro.\n[b3] (list) - a\n- b" in seen, seen
        commands = [
            {"type": "insert_markdown", "after_block_id": "b2", "markdown": "Part two.\n\nMore."},
            {"type": "replace_block", "block_id": "b3", "expected_text": "- a\n- b", "markdown": "- c"},
            {"type": "replace_text", "target_id": "b2", "expected_text": "Intro", "text": "Start"},
        ]
        done = await edit_material_locally({"target": target, "commands": commands}, ctx, state)
        assert not done.refused and note["content"] == "# T\n\nStart.\n\nPart two.\n\nMore.\n\n- c", note
        stale = [{"type": "remove_block", "block_id": "b2", "expected_text": "Intro."}]
        refused = await edit_material_locally({"target": target, "commands": stale}, ctx, state)
        assert refused.refused and "b2 now reads: Start." in refused.text(), refused.text()
        read = read_locally({"file_id": note["id"], "start": 1, "count": 2}, state).text()
        assert read == "Start.\n\nPart two.\n\n(next start = 3)", read
        # "end" appends after the last block; the receipt names the new blocks.
        end = [{"type": "insert_markdown", "after_block_id": "end", "markdown": "Last."}]
        appended = await edit_material_locally({"target": target, "commands": end}, ctx, state)
        assert note["content"].endswith("- c\n\nLast.") and "It wrote blocks b7." in appended.text(), (
            appended.text()
        )
        later = {"materials": [], "captures": [], "run_dir": run_dir.parent / "r2"}
        again = inspect_locally({"target": target, "start": 2, "count": 1}, ctx, later).text()
        assert "[b4] (paragraph) Part two.\n(next start = 3 of 6)" in again, again
        cards = await create_material_locally(
            {"kind": "flashcards", "title": "C", "cards": [{"front": "a", "back": "b"}], "_tool_call_id": "c2"},
            ctx, state, "m1",
        )
        assert not cards.refused, cards.text()
        deck_ = {"kind": "material", "id": state["materials"][-1]["id"]}
        assert '[c1] (flashcard) {"back":"b","front":"a"}' in inspect_locally({"target": deck_}, ctx, state).text()
        add = [{"type": "add_card", "after_card_id": "c1", "front": "x", "back": "y"}]
        added = await edit_material_locally({"target": deck_, "commands": add}, ctx, state)
        assert not added.refused and [c["id"] for c in state["materials"][-1]["cards"]] == ["c1", "c2"]
        # A note's Mermaid block inspects as its source, refuses replace_text
        # and takes replace_block expecting that source, as in production.
        diagram = await create_material_locally(
            {"kind": "note", "title": "D", "content": "Flow.\n\n```mermaid\nflowchart LR\n  A --> B\n```", "_tool_call_id": "c3"},
            ctx, state, "m1",
        )
        assert not diagram.refused, diagram.text()
        noted = {"kind": "material", "id": state["materials"][-1]["id"]}
        seen = inspect_locally({"target": noted}, ctx, state).text()
        assert "[b2] (mermaid) flowchart LR\n  A --> B" in seen and "```" not in seen, seen
        typed = [{"type": "replace_text", "target_id": "b2", "expected_text": "A --> B", "text": "A --> C"}]
        refused = await edit_material_locally({"target": noted, "commands": typed}, ctx, state)
        assert refused.refused and "replace_block" in refused.text(), refused.text()
        fence = "```mermaid\nflowchart LR\n  A --> C\n```"
        rewrite = [{"type": "replace_block", "block_id": "b2", "expected_text": "flowchart LR\n  A --> B", "markdown": fence}]
        done = await edit_material_locally({"target": noted, "commands": rewrite}, ctx, state)
        assert not done.refused and state["materials"][-1]["content"].endswith(fence), done.text()

    with TemporaryDirectory() as tmp:
        asyncio.run(flow(Path(tmp) / "runs" / "r1"))


def check_preferences() -> None:
    """skill_addons follow a skill's text; preference_text replaces one value's
    turn-context line for a turn only, and names outside preferences.py are
    refused."""
    from pipeline.prompts import preferences

    c = merged({"skill_addons": {"editing": "Addon."}})
    assert skill_text(c, "editing").endswith("\n\nAddon.")
    production = preferences.lines({"writingStyle": "brief"})
    with preference_wording(merged({"preference_text": {"writingStyle=brief": "Short."}})):
        assert preferences.lines({"writingStyle": "brief"}) == [
            *production[:1], "General: Short.", *production[2:]
        ]
    assert preferences.lines({"writingStyle": "brief"}) == production
    try:
        merged({"preference_text": {"writingStyle=terse": "x"}})
    except HTTPException:
        pass
    else:
        raise AssertionError("an unknown preference value was accepted")


def check() -> None:
    assert merged({"search": {"top_k": 3}})["search"] == {
        **DEFAULT_CONFIG["search"],
        "top_k": 3,
    }
    assert merged({"system_prompt": "x"})["system_prompt"] == "x"
    schemas = [
        {
            "type": "function",
            "function": {
                "name": name,
                "description": "production" + catalog,
                "parameters": {"type": "object", "properties": {}},
            },
        }
        for name, catalog in (
            ("read_library", ""),
            ("search_library", SUBJECT_CATALOG + '- "math" (10 excerpts)'),
        )
    ]
    config = merged(
        {
            "tool_descriptions": {
                "read_library": "custom read",
                "search_library": "custom search",
            }
        }
    )
    customized = configured_tools(config, schemas)
    assert customized[0]["function"]["description"] == "custom read"
    assert customized[1]["function"]["description"] == (
        "custom search" + SUBJECT_CATALOG + '- "math" (10 excerpts)'
    )
    assert (
        customized[1]["function"]["parameters"] == schemas[1]["function"]["parameters"]
    )
    assert tool_prompt(schemas[1]["function"]) == "production"
    assert schemas[0]["function"]["description"] == "production"
    assert configured_tools(merged({}), schemas) == schemas
    for invalid in (None, [], {"unknown": "x"}, {"search_library": 1}):
        try:
            merged({"tool_descriptions": invalid})
        except HTTPException as exc:
            assert exc.status_code == 400
        else:
            raise AssertionError(f"accepted invalid tool_descriptions: {invalid}")
    # A skill's text replaces only that skill.
    from pipeline.retrieval import skills

    edited = merged({"skills": {"note_building": "my building"}})
    assert skill_text(edited, "note_building") == "my building"
    assert skill_text(edited, "editing") != "my building"
    assert skill_text(edited, "deck_building") == skills.SKILLS["deck_building"].text()
    for invalid in (None, {"unknown": "x"}, {"note_building": 1}):
        try:
            merged({"skills": invalid})
        except HTTPException as exc:
            assert exc.status_code == 400
        else:
            raise AssertionError(f"accepted invalid skills: {invalid}")
    # Note fences: flashcards and html-embed are checked here, quizzes by Go.
    note = "```flashcards\ncards:\n- front: a\n  back: b\n```\n"
    embed = "```html-embed\ncaption: t\nhtml: |\n  <p>x</p>\n```\n"
    assert asyncio.run(check_note("text\n" + note + embed + "```mermaid\nflowchart\n```\n")) == ""
    assert EMBED_ORIGINS == [
        "https://cdn.jsdelivr.net",
        "https://cdnjs.cloudflare.com",
        "https://esm.sh",
        "https://unpkg.com",
    ]
    library = (
        "```html-embed\nhtml: |\n"
        '  <script src="https://cdn.jsdelivr.net/npm/d3@7.9.0/dist/d3.min.js"></script>\n'
        "  <script>document.createElementNS('http://www.w3.org/2000/svg', 'g')</script>\n```\n"
    )
    assert asyncio.run(check_note(library)) == ""
    for bad, says in (
        ("```flashcards\ncards: []\n```\n", "non-empty cards"),
        ("```flashcards\ncards:\n- front: a\n```\n", "front and a back"),
        ("```html-embed\ncaption: t\n```\n", "needs html"),
        ("```html-embed\nhtml: <img src='https://x'>\n```\n", "may load only from"),
        ("```html-embed\nhtml: <img src='https://esm.sh.example'>\n```\n", "(https://esm.sh.example)"),
        ("```html-embed\nhtml: <script>fetch('/x')</script>\n```\n", "network"),
        ("```html-embed\n: [\n```\n", "not YAML"),
    ):
        assert says in asyncio.run(check_note(bad)), bad
    check_decks()
    check_questions()
    check_figures()
    check_edits()
    check_preferences()
    # Preview requests must not inherit the monkeypatches of an active turn.
    from tempfile import TemporaryDirectory
    from unittest.mock import AsyncMock, patch

    import httpx

    from pipeline import registry
    from pipeline.prompts import chat
    from pipeline.retrieval import agent, evidence, tools

    async def check_preview():
        app = build_app("local")
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://playground"
        ) as client:
            with patch.object(
                registry.registry,
                "get",
                side_effect=registry.RegistryError(
                    "model config not found: missing v1"
                ),
            ):
                response = await client.post(
                    "/api/turn",
                    json={
                        "config": {"target": "local"},
                        "question": "Summarize the PDF",
                    },
                )
            assert response.status_code == 400
            assert response.json() == {"detail": "model config not found: missing v1"}
            # The preview's deck thumbnails carry their figures, and the
            # interactive frame carries embed/_headers.
            with (
                TemporaryDirectory() as directory,
                patch.dict(globals(), RUNS=Path(directory)),
            ):
                deck_dir = Path(directory) / "r1" / "materials"
                (deck_dir / "d1" / "images").mkdir(parents=True)
                (deck_dir / "d1" / "images" / "c3.jpg").write_bytes(b"jpeg")
                slide = '<svg><image href="../images/c3.jpg"/></svg>'
                (deck_dir / "d1.json").write_text(
                    json.dumps({"deck": {"slides": [{"svg": slide}]}})
                )
                response = await client.get("/api/runs/r1/slides/d1/1.svg")
                assert response.headers["content-type"] == "image/svg+xml"
                assert 'href="data:image/jpeg;base64,anBlZw=="' in response.text
                response = await client.get("/api/runs/r1/slides/d1/2.svg")
                assert response.status_code == 404
            response = await client.get("/embed/")
            csp = response.headers["content-security-policy"]
            assert f"Content-Security-Policy: {csp}\n" in (EMBED / "_headers").read_text(
                encoding="utf-8"
            )
            assert csp.startswith("default-src 'none'")
            for mode in (False, True):
                c = merged({"workspace_only": mode})
                expected = effective_prompt(c, with_all_sources=False)
                with (
                    patch.object(chat, "system_prompt", return_value="active turn"),
                    patch.object(tools, "load_library_catalog", new=AsyncMock()),
                ):
                    response = await client.post("/api/prompt", json=c)
                assert response.status_code == 200
                assert response.json()["prompt"] == expected
                names = [s["function"]["name"] for s in response.json()["tools"]]
                assert names.count("capture_page") == 1
            history = [
                {
                    "id": "m2",
                    "role": "assistant",
                    "content": "Created the note.",
                    "toolEvidence": {
                        "tools": [
                            {"name": "create_material", "text": "Created note mat_1"}
                        ],
                        "passages": [],
                    },
                }
            ]
            checkpoint = {"summary": "Earlier study goals", "throughMessageId": "m0"}

            async def continued_agent(**kw):
                names = [s["function"]["name"] for s in tools.schemas_for(kw["ctx"])]
                assert names.count("capture_page") == 1
                listed = await tools.run("list_sources", {}, kw["ctx"])
                assert listed.text_parts == ["Local workspace sources"]
                assert not kw["ctx"].library_reads.reads
                assert kw["history"] == history
                assert kw["checkpoint"] == checkpoint
                replayed = await evidence.history_turns(kw["history"], kw["ctx"])
                assert "Created note mat_1" in replayed[-1]["content"]
                yield {"type": "done", "answer": "Continued."}

            c = merged(
                {
                    "target": "local",
                    "tools": ["capture_page", "list_sources"],
                    "model": {"adhoc": {"provider_name": "test"}},
                }
            )
            with (
                TemporaryDirectory() as directory,
                patch.dict(globals(), RUNS=Path(directory)),
                patch.dict(
                    globals(),
                    list_sources_locally=AsyncMock(
                        return_value=tools._result("Local workspace sources")
                    ),
                ),
                patch.object(agent, "run_agent", continued_agent),
                patch.object(tools.library, "enabled", return_value=True),
            ):
                response = await client.post(
                    "/api/turn",
                    json={
                        "config": c,
                        "question": "Continue",
                        "history": history,
                        "checkpoint": checkpoint,
                    },
                )
                assert response.status_code == 200
                assert '"answer": "Continued."' in response.text
                saved = json.loads(next(Path(directory).glob("*/run.json")).read_text())
                assert saved["checkpoint_in"] == checkpoint
                assert saved["library_reads"] == []
        bare = merged(
            {
                "all_sources_rules": "",
                "system_prompt": "",
                "capture": {"addon": False},
            }
        )
        assert effective_prompt(bare, "production") == ""
        decks = merged(
            {"all_sources_rules": "", "system_prompt": "", "capture": {"addon": False}}
        )
        # The main explainer format reaches the model with the study
        # preferences in the turn context, not the system prompt.
        assert effective_prompt(decks, "production") == ""
        # The all sources rules sit before the answer format, as production puts
        # them, whether they or the rest of the prompt were edited.
        unedited = merged({"capture": {"addon": False}})
        assert effective_prompt(unedited, chat.system_prompt("en")) == chat.system_prompt(
            "en"
        )
        lib = merged({"all_sources_rules": "MY RULES", "tools": []})
        assert effective_prompt(lib, "base\n\n" + chat.MARKDOWN_RULE) == (
            "base\n\nMY RULES\n\n" + chat.MARKDOWN_RULE
        )
        assert effective_prompt({**lib, "system_prompt": "mine"}, "x") == "mine\n\nMY RULES"
        assert effective_prompt(lib, "base", with_all_sources=False) == "base"

    asyncio.run(check_preview())
    assert (
        material_id("m_1", "call_1")
        == material_id("m_1", "call_1")
        != material_id("m_1", "call_2")
    )
    for path in CONFIGS.glob("*.json"):
        c = merged(json.loads(path.read_text(encoding="utf-8")))
        assert c["capture"]["mode"] in (
            "pixels",
            "ocr",
            "caption",
        ), path
        assert c["answer"]["citations"] in ("as_is", "renumber", "structured"), path
        assert c["capture"]["citation"] in ("page", "new"), path
        assert isinstance(c["workspace_only"], bool), path
    print("playground checks passed")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--target", choices=sorted(TARGETS), default="lab")
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", 8765)))
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    if args.check:
        check()
        return
    dsn = prepare_environment(args.target)
    sys.path.insert(0, str(REPO / "pipeline"))
    import uvicorn

    from pipeline import registry

    registry.registry.start()
    print(
        f"target={args.target} dsn={dsn.split('@')[-1]} http://127.0.0.1:{args.port}",
        flush=True,
    )
    if sys.platform == "win32":
        # psycopg's async pool refuses the Proactor loop that uvicorn installs on
        # Windows, so serve on a selector loop of our own.
        asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())
    config = uvicorn.Config(
        build_app(args.target),
        host="127.0.0.1",
        port=args.port,
        log_level="warning",
        loop="none",
    )
    asyncio.run(uvicorn.Server(config).serve())


if __name__ == "__main__":
    main()
