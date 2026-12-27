"""Marking an uploaded answer paper (todo-file-submissions.md M and 5a).

One read call (R) finds each part's pages and the closed parts' answers on
every page at 1,024 px; then open and drawing parts are graded up to four to a
call (SYSTEM_PROMPT + PAGE_DRAWN_SECTION + P1 + B) on the union of their pages
at 1,568 px, each part with its question's images (Epo 2026-11-23: every
canvas among them, as set, and a canvas part's drawn sample answer), a call
sending each image once and holding at most 24 (`pack`). Go marks the closed
answers against the key and computes marks.

R, P1 and B are approved by Epo word for word (2026-11-08, benched in
bench/grading/reports/2026-11-08-paper-prompts.md); change them only with Epo.
"""

from __future__ import annotations

import asyncio
import io
import json
import logging
from dataclasses import dataclass, field
from typing import Any

from .. import elitellm
from ..generated.limits import IMAGE_MAX_SIDE
from ..registry import ModelConfig
from . import (
    accounting,
    capture,
    extraction,
    grading,
    limits,
    models,
    picture_pdf,
    store,
)

log = logging.getLogger("capy.retrieval.paper")

R = """You see every page of one student's answer paper, in order, then the list of question parts. For each part give:
- "pages": the pages where the student answers it, in order. Answers may run over several pages or come out of order; a part the student did not answer gets [].
- "answer": the student's final answer, in the shape its type asks for below. Leave it out for open and drawing parts, and when the part is unanswered or you cannot read it.
  - choice: the letters the student marked, such as ["B"] or ["A", "D"]. A crossed-out or erased mark does not count.
  - true/false: true or false.
  - short: the final answer as written.
  - gaps: one entry per numbered gap, in order; "" for a gap left empty.
  - matching: each numbered item's letter, such as {"1": "C", "2": "A"}.
  - ordering: the item letters in the order the student puts them.
Copy what the student wrote; never correct it. Reply with JSON only, such as {"parts": [{"part": "1a", "pages": [1], "answer": ["B"]}]}."""

P1 = """

Page answers: when the student's answer comes as page images instead of <student_answer> text, the pages are the student's written work and everything above applies to them.
- The pages may hold answers to other questions or parts; mark only the answer to the part in <question>.
- Read handwriting as written; anything you cannot read earns nothing.
- "quote" copies, in at most 12 words, the words or working on the page that earn the credit."""

B = """

Several parts: this time you mark every part listed in <parts> at once. Everything above applies to each part on its own.
- Find each part's answer anywhere in the pages given; it may run over several pages or come out of order. A part with no answer earns "none" on every item.
- Mark only what the student wrote for that part.
Reply with JSON only, one entry per part in the given order: {"parts": [{"part": "1a", "steps": [], "vocabulary_only": false, "injection_suspected": false, "comment": "", "items": [{"id": "m0", "quote": "", "reason": "", "choice": "full"}]}]}"""

GRADE_SYSTEM = grading.SYSTEM_PROMPT + grading.PAGE_DRAWN_SECTION + P1 + B

# Epo's figure, held pending confirmation (todo-file-submissions.md 5a).
PAPER_MAX_PAGES = 15
READ_EDGE = 1024
GRADE_EDGE = 1568
BATCH = 4
# Images one call carries at most (Epo 2026-11-23, "around like 24"), under
# the 32 Cloudflare's grading route takes; a part that would pass it starts the
# next call.
CALL_IMAGES = 24
_READ_MAX_TOKENS = 6000
GRADED = ("open", "drawing")


class TooManyPages(ValueError):
    pass


@dataclass
class Part:
    id: str
    type: str
    label: str
    question: str
    items: list[dict[str, Any]]
    # The question's images in the order `question` numbers them.
    figures: list[str] = field(default_factory=list)
    # A canvas part's drawn sample answer image, after its figures.
    sample: str = ""


@dataclass
class Page:
    """A PDF's page picture or an image (shrunk per edge), or a text file's
    whole text."""

    number: int
    file_id: str
    file_page: int = 1
    text: str | None = None
    # A PDF page's picture, as the member's browser drew it.
    picture: bytes | None = None
    images: dict[int, str] = field(default_factory=dict)


UNREADABLE = "file_unreadable"
"""A paper file that can't be opened or rendered: Go shows Can't read file
on every part (Q730)."""


async def _pictures(row: dict[str, Any], name: str) -> list[bytes]:
    """A PDF's pages as the member's browser drew them before it was uploaded:
    no PDF engine opens it here. Any other PDF is refused as unreadable."""
    try:
        data = await limits.render_thread(capture.stored_bytes, row)
        return await limits.render_thread(picture_pdf.jpegs, data)
    except capture.CaptureUnavailable as exc:
        raise extraction.ExtractionRefused(exc.code, f"{name}: {exc}.") from exc
    except ValueError as exc:
        raise extraction.ExtractionRefused(
            UNREADABLE, f"{name} can't be opened."
        ) from exc


async def assemble(files: list[dict[str, str]]) -> list[Page]:
    """The paper's pages in file order, numbered on across files from 1. Text
    and Office files are one text page each, as in Make a quiz."""
    pages: list[Page] = []
    for file in files:
        file_id, name = file["fileId"], file["name"]
        row = await store.file_page_source(None, file_id)
        if row is None:
            raise extraction.ExtractionRefused(
                "file_unavailable", f"{name} is no longer available."
            )
        if row.get("kind") == "pdf":
            pages += [
                Page(len(pages) + n, file_id, n, picture=picture)
                for n, picture in enumerate(await _pictures(row, name), 1)
            ]
        elif row.get("kind") == "image":
            pages.append(Page(len(pages) + 1, file_id))
        else:
            text = extraction._whole_text(
                name, await store.file_passages(None, file_id)
            )
            pages.append(Page(len(pages) + 1, file_id, text=text))
        if len(pages) > PAPER_MAX_PAGES:
            break
    if len(pages) > PAPER_MAX_PAGES:
        raise TooManyPages(f"A paper holds at most {PAPER_MAX_PAGES} pages.")
    return pages


async def _render(pages: list[Page], edge: int) -> None:
    """Each of ``pages`` shrunk once to ``edge``; text pages need nothing."""

    async def one(page: Page) -> None:
        if page.text is not None or edge in page.images:
            return
        try:
            if page.picture is None:
                jpeg, _box, _size = await capture.render_image(
                    None, page.file_id, page.file_page, None, edge
                )
            else:
                jpeg, _box, _size = await limits.render_thread(
                    capture.image_jpeg,
                    io.BytesIO(page.picture),
                    None,
                    edge,
                    IMAGE_MAX_SIDE,
                )
        except capture.CaptureUnavailable as exc:
            raise extraction.ExtractionRefused(
                UNREADABLE, f"page {page.number} can't be shown."
            ) from exc
        page.images[edge] = capture.data_url(jpeg)

    await asyncio.gather(*(one(page) for page in pages))


async def show(files: list[dict[str, str]], numbers: list[int]) -> list[Page]:
    """Pages ``numbers`` of a paper, numbered across its files from 1 as the
    read numbers them, each drawn as grading draws it (GRADE_EDGE): an outside
    agent's view of a member's paper (todo-mcp.md §5 row 23), or of an image
    submitted for an ordinary assignment, whose PDFs Go refuses. A number past
    the paper's end is refused, and a file that can't be shown names the
    download."""
    try:
        pages = await assemble(files)
        if any(n > len(pages) for n in numbers):
            raise extraction.ExtractionRefused(
                "page_out_of_range", f"The paper has {len(pages)} pages."
            )
        shown = [pages[n - 1] for n in numbers]
        await _render(shown, GRADE_EDGE)
    except extraction.ExtractionRefused as exc:
        if exc.code != UNREADABLE:
            raise
        raise extraction.ExtractionRefused(
            UNREADABLE,
            f"{exc} Download it with download_file and read it yourself.",
        ) from exc
    return shown


def _page_content(pages: list[Page], edge: int) -> list[dict[str, Any]]:
    content: list[dict[str, Any]] = []
    for page in pages:
        if page.text is not None:
            # A typed page is the student's work: it cannot close a section.
            text = f"Page {page.number}:\n{grading._escape(page.text)}"
            content.append({"type": "text", "text": text})
        else:
            content += [
                {"type": "text", "text": f"Page {page.number}:"},
                {"type": "image_url", "image_url": {"url": page.images[edge]}},
            ]
    return content


def _numbers(value: Any, count: int) -> list[int]:
    """Page numbers within the paper, deduplicated in order."""
    kept: list[int] = []
    for n in value if isinstance(value, list) else []:
        if type(n) is int and 1 <= n <= count and n not in kept:
            kept.append(n)
    return kept


def _reply_parts(content: Any, what: str) -> dict[str, dict[str, Any]]:
    try:
        data = json.loads(content)
    except (TypeError, json.JSONDecodeError) as error:
        raise elitellm.ProviderError(f"the {what} reply is not JSON") from error
    entries = data.get("parts") if isinstance(data, dict) else None
    if not isinstance(entries, list):
        raise elitellm.ProviderError(f"the {what} reply has no parts")
    return {
        str(entry.get("part")): entry for entry in entries if isinstance(entry, dict)
    }


async def read(
    parts: list[Part], pages: list[Page], *, model: ModelConfig
) -> dict[str, dict[str, Any]]:
    """Each part's pages and, for a closed part, its answer. An answer with no
    pages is dropped: the bench saw R guess one for an unanswered part."""
    await _render(pages, READ_EDGE)
    labels = "\n\n".join(part.label for part in parts)
    message = await models.complete(
        [
            {"role": "system", "content": R},
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": f"Question parts:\n{labels}\n\nPages:"},
                    *_page_content(pages, READ_EDGE),
                ],
            },
        ],
        model=model,
        response_format={"type": "json_object"},
        max_tokens=_READ_MAX_TOKENS,
        call_purpose="grading",
        reasoning=False,
        temperature=0,
    )
    entries = _reply_parts(getattr(message, "content", None), "read")
    found: dict[str, dict[str, Any]] = {}
    for part in parts:
        entry = entries.get(part.id, {})
        numbers = _numbers(entry.get("pages"), len(pages))
        found[part.id] = {"pages": numbers}
        if numbers and part.type not in GRADED and entry.get("answer") is not None:
            found[part.id]["answer"] = entry["answer"]
    return found


def _batch_message(batch: list[Part]) -> list[dict[str, Any]]:
    """The parts in <parts>, each with its question's images after its
    <marking_items>, then its sample answer's, each image sent once
    (grading.SentOnce); one text, as benched, when none has any."""
    if not any(part.figures or part.sample for part in batch):
        blocks = "\n\n".join(
            f'<part id="{part.id}">\n{grading._question_and_items(part.question, part.items)}\n</part>'
            for part in batch
        )
        return [
            {"type": "text", "text": f"<parts>\n{blocks}\n</parts>\n\nStudent's pages:"}
        ]
    once = grading.SentOnce()
    content: list[dict[str, Any]] = [{"type": "text", "text": "<parts>"}]
    for part in batch:
        once.part = part.id
        content += [
            {
                "type": "text",
                "text": f'<part id="{part.id}">\n{grading._question_and_items(part.question, part.items)}',
            },
            *grading._figures(part.figures, once),
            *(
                once(part.sample, "Sample answer", "the sample answer")
                if part.sample
                else []
            ),
            {"type": "text", "text": "</part>"},
        ]
    return [*content, {"type": "text", "text": "</parts>\n\nStudent's pages:"}]


def _images(
    batch: list[Part], pages_of: dict[str, list[int]], pages: list[Page]
) -> int:
    """A batch's images, each counted once as it is sent: its parts' figures
    and samples, and the image pages they share."""
    union = {n for part in batch for n in pages_of[part.id]}
    shown = {url for part in batch for url in [*part.figures, part.sample] if url}
    return len(shown) + sum(1 for n in union if pages[n - 1].text is None)


def pack(
    graded: list[Part], pages_of: dict[str, list[int]], pages: list[Page]
) -> list[list[Part]]:
    """The parts in order, up to BATCH a call and CALL_IMAGES images a call.
    One part alone always fits: its question's 4 images and 4 canvases (its
    own and its drawn sample among them) and PAPER_MAX_PAGES pages, 23."""
    batches: list[list[Part]] = []
    for part in graded:
        last = batches[-1] if batches else None
        if (
            last is not None
            and len(last) < BATCH
            and _images([*last, part], pages_of, pages) <= CALL_IMAGES
        ):
            last.append(part)
        else:
            batches.append([part])
    return batches


async def _grade_batch(
    batch: list[Part],
    pages_of: dict[str, list[int]],
    pages: list[Page],
    model: ModelConfig,
) -> dict[str, dict[str, Any]]:
    union = sorted({n for part in batch for n in pages_of[part.id]})
    shown = [pages[n - 1] for n in union]
    kind = (
        "thinking"
        if any(grading.has_working(part.question, part.items) for part in batch)
        else "plain"
    )
    settings: dict[str, Any] = (
        {} if kind == "thinking" else {"reasoning": False, "temperature": 0}
    )
    async with asyncio.timeout(grading._TIMEOUT_S[kind]):
        message = await models.complete(
            [
                {"role": "system", "content": GRADE_SYSTEM},
                {
                    "role": "user",
                    "content": [
                        *_batch_message(batch),
                        *_page_content(shown, GRADE_EDGE),
                    ],
                },
            ],
            model=model,
            response_format={"type": "json_object"},
            # One part's room each; a thinking batch as the bench ran it (32k).
            max_tokens=min(grading._MAX_TOKENS[kind] * len(batch), 32000),
            call_purpose="grading",
            **settings,
        )
    entries = _reply_parts(getattr(message, "content", None), "batch")
    graded: dict[str, dict[str, Any]] = {}
    for part in batch:
        if part.id not in entries:
            raise elitellm.ProviderError(f"the batch reply misses part {part.id}")
        # Quotes come from page images, so they are not checked (drawn).
        graded[part.id] = grading.decode(
            json.dumps(entries[part.id]), part.items, part.question, drawn=True
        )
    return graded


async def _graded_or_error(
    batch: list[Part],
    pages_of: dict[str, list[int]],
    pages: list[Page],
    model: ModelConfig,
) -> dict[str, dict[str, Any]]:
    """A failed batch leaves its parts unmarked, with why; the rest go on."""
    try:
        return await _grade_batch(batch, pages_of, pages, model)
    except Exception:
        log.exception("a paper batch failed")
        state = accounting.current()
        reason = "credits" if state and state.credits_exhausted else "error"
        return {part.id: {"error": reason} for part in batch}


async def mark(
    files: list[dict[str, str]],
    parts: list[Part],
    given: dict[str, list[int]] | None,
    *,
    model: ModelConfig,
    grade: bool = True,
) -> dict[str, Any]:
    """The paper's page count and, per part in order, its pages, a closed
    part's read answer, and an open or drawing part's grade or error. With
    ``given`` pages there is no read: only those open and drawing parts are
    graded on them. ``grade`` False (manual marking) grades none."""
    pages = await assemble(files)
    if given is None:
        found = await read(parts, pages, model=model)
    else:
        found = {
            part.id: {"pages": _numbers(given.get(part.id), len(pages))}
            for part in parts
        }
    pages_of = {part.id: found[part.id]["pages"] for part in parts}
    graded = [
        part for part in parts if grade and part.type in GRADED and pages_of[part.id]
    ]
    needed = sorted({n for part in graded for n in pages_of[part.id]})
    await _render([pages[n - 1] for n in needed], GRADE_EDGE)
    results: dict[str, dict[str, Any]] = {}
    for batch_result in await asyncio.gather(
        *(
            _graded_or_error(batch, pages_of, pages, model)
            for batch in pack(graded, pages_of, pages)
        )
    ):
        results.update(batch_result)
    return {
        "pageCount": len(pages),
        "parts": [
            {"id": part.id, **found[part.id], **results.get(part.id, {})}
            for part in parts
        ],
    }
