"""Turn a parsed document into retrievable chunks.

Two entry points, one output shape:

- :func:`chunk_content_list` consumes the parser service's ``content_list.json``,
  which carries a heading level and a page plus bounding box per block. That
  structure is the whole reason citations can name a page.
- :func:`chunk_markdown` consumes plain markdown (txt/md uploads). Headings
  still give section paths; there is no page model, so pages stay null.

Both split on structure first and only fall back to length, so a chunk is a
section or a run of consecutive blocks rather than an arbitrary window. Chunks
carry two strings: ``text`` is what a citation shows and what the model reads;
``indexed_text`` prepends the heading breadcrumb, never a logical file name
(renaming a file must not fork canonical content).
"""

from __future__ import annotations

import logging
import math
import re
import unicodedata
from dataclasses import dataclass, field
from html.parser import HTMLParser
from typing import Any

from ..config import cfg
from .lang import CJK_CLASS, CJK_RUN_RE, is_cjk

log = logging.getLogger("capy.retrieval.chunking")

# Bumped when packing, overlap, indexed_text shape, or the text-search
# configuration behind `rag_chunks.search` change. Part of
# rag_contents.pipeline_identity, so a bump invalidates every donor and
# re-parses rather than copying stale chunks.
# v2: search column built with the `english` configuration (was `simple`);
#     packing by estimated tokens; tables flattened to pipe-separated rows;
#     <sub>/<sup> tags stripped; spacing inside inline LaTeX collapsed.
# v3: per-chunk language tag; search column built with that language's
#     configuration (lang.TS_CONFIG).
# v4: blocks repeated on three or more pages dropped as furniture; numeric
#     affiliation/footnote superscripts dropped instead of glued to the word.
# v5: reference lists flagged and left out of the lexical index (chunk
#     boundaries unchanged, so eval indices carry over).
# v6: OpenDataLoader block dialect; source-confirmed headings the packer
#     dropped are retained as their own chunks (retrieval/headings.py).
# v7: the lab packer (retrieval/packing.py): furniture frozen by the parser
#     before table recovery, native tables as their own header-repeating
#     chunks with merged-cell notes and the adjacent caption as section path.
# v8: bounded oversized table context, short visible orphan headings, and
#     extraction confidence in canonical content identity.
# v10: repeated keys preserve interior occurrences; source roles correct heading ancestry.
# v11: newly discarded source-backed banners retain a neutral heading boundary.
# v12: a heading the parser marks as the book title closes the heading stack at
#      its level without entering the path, and its text stays in the chunk.
# v13: retain verified Office headings after inserting VLM page reads.
CHUNKER_VERSION = "v13"

# Picture blocks arrive under two labels: ``image`` for photos and diagrams,
# ``chart`` for plots the layout model recognises as data graphics. Same shape,
# different caption key. Only their native caption, footnote and label text is
# indexed; the figure itself is reached at question time through capture_page.
_IMAGE_TYPES = frozenset({"image", "chart"})

# Text-bearing blocks that are not headings. Indexed as ordinary body text.
#
# ``header`` earns its place here by measurement, not by its name: on a slide
# deck it is the *slide title* (it sits in the top band), and on a book's table
# of contents it is "Contents". Dropping it as running furniture cost real
# titles. It is not promoted to a heading either. The parser gives it no
# ``text_level``, and inventing one would let a genuine running header
# ("Chapter 3") overwrite the section path on every page of a book.
_BODY_TEXT_TYPES = frozenset({"header", "page_footnote"})

# Blocks whose text is a list of items rather than a single string.
_LIST_TYPES = frozenset({"list"})

# Page furniture, dropped on purpose. ``page_number`` is a bare digit,
# ``footer`` is the repeated conference/publisher line, ``aside_text`` is the
# rotated margin stamp a scanner picks up as noise. In one sample it read
# "r00[:0:::02". ``discarded`` is the parser's reject label.
_FURNITURE_TYPES = frozenset({"footer", "page_number", "aside_text", "discarded"})

# A running header is furniture whatever label the layout model gives it. On
# the lab corpus a journal's title-and-authors line arrived as ``header`` on 22
# of 25 pages and opened 28 of the paper's 75 chunks, so every question near
# its topic came back as copies of it; a slide deck's licence line arrived as
# ``text`` on 40 pages. Any non-heading text block whose text recurs on this
# many pages is a furniture candidate. Its occurrences inside the page body
# survive: formulas and teaching labels legitimately recur there.
_REPEATED_ON_PAGES = 3
_REPEATABLE_TYPES = frozenset({"text"}) | _BODY_TEXT_TYPES

# Parser blocks use a 0..1000 box with the origin at the top-left of the page.
# Recorded per region so a renderer never has to infer it.
BBOX_SPACE = "page-1000-topleft"

_HEADING_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*#*$")

# Inline markup the parser leaves in prose. Sub/superscript tags carry chemical
# and unit notation (H<sub>2</sub>O, m<sup>2</sup>); the content is kept and the
# tags dropped, which is also how a student types the query. LaTeX stays as
# written except for the parser's habit of spacing every brace and operator
# ("\mathsf { m } ^ { 2 }"), which is pure token cost.
#
# The exception is a digits-only superscript riding on a word of three or more
# letters, a CJK character, or a line start: that is an affiliation or footnote
# marker (Mayor-Rocher<sup>1</sup>, Martin∗<sup>1,2,3</sup>, <sup>1</sup>Facebook),
# and kept it glues a digit onto the name ("rocher1") that no query contains.
# Units and variables are one or two letters, so m<sup>2</sup>, dm<sup>-3</sup>
# and 10<sup>15</sup> keep their exponent.
# ponytail: sin<sup>2</sup> loses its exponent; carve out trig names if it shows up.
_MARKER_SUP_RE = re.compile(
    r"(^|[^\W\d_]{3}|" + CJK_CLASS + r")[∗*]?\s?<sup>\s*[\d,+*∗†‡\s]+</sup>",
    re.MULTILINE,
)
_SUB_SUP_RE = re.compile(r"</?su[bp]>")
_INLINE_MATH_RE = re.compile(r"\$([^$]+)\$")
_MATH_SPACING_RE = re.compile(r"\s*([{}^_])\s*")
_TAG_RE = re.compile(r"<[^>]+>")


@dataclass
class Region:
    page: int
    bbox: list[float]

    def as_dict(self) -> dict[str, Any]:
        return {"page": self.page, "bbox": self.bbox, "space": BBOX_SPACE}


# Milliseconds from the start of a recording.
AUDIO_SPACE = "audio-ms"
# A note chunk's regions name its blocks rather than places on a page.
NOTE_BLOCK_SPACE = "note-block"


@dataclass
class AudioRegion:
    """One transcript sentence's span in its recording, and its speaker."""

    start_ms: int
    end_ms: int
    speaker: int | None

    def as_dict(self) -> dict[str, Any]:
        return {
            "start_ms": self.start_ms,
            "end_ms": self.end_ms,
            "speaker": self.speaker,
            "space": AUDIO_SPACE,
        }


@dataclass
class Chunk:
    text: str
    section_path: str = ""
    page_start: int | None = None
    page_end: int | None = None
    regions: list[Region | AudioRegion] = field(default_factory=list)
    # A reference list: embedded and readable, but absent from the lexical
    # index. Citation titles repeat a topic's exact vocabulary, so on a
    # Chinese paper an English question lexically matched the English-tagged
    # bibliography ahead of the Chinese body that answers it.
    reference: bool = False
    # Extraction confidence (retrieval/confidence.py): agreement with the
    # source text layer, None for sources without a page model.
    confidence: float | None = None
    confidence_reasons: list[str] = field(default_factory=list)

    def indexed_text(self) -> str:
        if self.section_path:
            return f"{self.section_path}\n\n{self.text}"
        return self.text


@dataclass
class _Block:
    """One parsed source block, normalized across both input formats."""

    text: str
    level: int | None = None  # heading level, None for body content
    page: int | None = None
    bbox: list[float] | None = None
    reference: bool = False


# A bibliography entry: a numbered marker, a year, "et al.", pages, a DOI or
# an arXiv id. Measured on the lab corpus, parsers deliver a reference list as
# one ``list`` block in which nearly every item looks like this (14/14, 22/21,
# 18/18), while a body list that happens to cite something does not (10/3).
_CITATION_RE = re.compile(
    r"^\s*\[\d+\]|[（(]\d{4}[a-z]?[)）]|\b(?:19|20)\d{2}[.,，]|et al\.|pp?\.\s?\d|\bdoi\b|arXiv",
    re.IGNORECASE,
)
_REFERENCE_MIN_ITEMS = 5
_REFERENCE_SHARE = 0.8


def _is_reference_list(items: list[str]) -> bool:
    if len(items) < _REFERENCE_MIN_ITEMS:
        return False
    cited = sum(1 for item in items if _CITATION_RE.search(item))
    return cited >= _REFERENCE_SHARE * len(items)


# --------------------------------------------------------------- CJK handling

# Postgres' built-in text search configurations tokenize on whitespace and
# punctuation, which produces exactly one token for a Chinese sentence. Every
# multilingual option that fixes this properly (PGroonga, pg_bigm, zhparser) is
# an extension we would have to build into the Postgres image. Bigramming CJK
# runs in the application gets the same recall from a stock image, at the cost
# of a larger tsvector. CJK chunks are indexed with the 'simple' configuration
# (lang.TS_CONFIG), which keeps every bigram as written.
_is_cjk = is_cjk


def estimate_tokens(text: str) -> int:
    """Cheap token estimate that treats CJK as ~1 token per character.

    Latin tokenizers pack ~4 characters per token. CJK tokenizers pack ~1.
    ``len // 4`` therefore under-counts Chinese/Japanese/Korean by 3-4x and
    would let a 50k-token budget admit ~200k real tokens of CJK.
    """
    if not text:
        return 0
    # The CJK runs found in C, not one Python step per character: the same
    # count, cheap enough for every request (Epo 2026-10-24, Q238).
    cjk = sum(map(len, CJK_RUN_RE.findall(text)))
    return cjk + (len(text) - cjk + 3) // 4


def clip_to_tokens(text: str, budget: int) -> str:
    """Prefix of ``text`` whose estimated tokens fit in ``budget``."""
    if estimate_tokens(text) <= budget:
        return text
    used = 0
    latin_run = 0
    out: list[str] = []
    for ch in text:
        if _is_cjk(ch):
            cost = 1
            latin_run = 0
        else:
            latin_run += 1
            cost = 1 if latin_run % 4 == 1 else 0
        if used + cost > budget:
            break
        used += cost
        out.append(ch)
    return "".join(out)


def _search_fold() -> dict[int, str]:
    """PDFs print ﬀ ﬁ ﬂ ﬃ ﬄ ﬅ ﬆ (U+FB00-U+FB06) as one character each, which
    Postgres indexes as written, so 'ﬁnd' never met a typed 'find'. Printed sub-
    and superscripts fare worse: Postgres drops them from the word, so 'H₀'
    indexes as 'h' and 's²' as the stopword 's'. The lexical index maps both to
    plain letters and digits (decisions 2026-09-24); stored chunk text keeps the
    printed form for quotes. A <sub>/<super> character folds only to a single
    non-CJK character: '™' would turn 'Java™' into 'javatm', and the Kanbun
    marks '㆒㆓' into ideographs."""
    fold = {c: unicodedata.normalize("NFKC", chr(c)) for c in range(0xFB00, 0xFB07)}
    for c in range(0x10000):
        if not unicodedata.decomposition(chr(c)).startswith(("<sub>", "<super>")):
            continue
        plain = unicodedata.normalize("NFKC", chr(c))
        if len(plain) == 1 and not is_cjk(plain):
            fold[c] = plain
    return fold


SEARCH_FOLD = _search_fold()


def tokenize_for_search(text: str) -> str:
    """Rewrite text so `to_tsvector` indexes CJK usefully.

    Latin runs pass through untouched apart from typographic ligatures and sub-
    and superscripts (:data:`SEARCH_FOLD`); each CJK run becomes its overlapping
    character bigrams (plus the single character, when the run is one long).
    Queries must be tokenized with the same function — see
    :func:`search_query_terms`.
    """
    text = text.translate(SEARCH_FOLD)
    out: list[str] = []
    cjk: list[str] = []
    other: list[str] = []

    # Non-CJK text is carried as whole segments. Emitting it character by
    # character (an earlier version did) turned every Latin word in a mixed
    # chunk into single-letter tokens: one OCR'd dash read as '一' in a table
    # was enough to remove the surrounding English from the lexical index.
    def flush_cjk() -> None:
        if not cjk:
            return
        chars = "".join(cjk)
        if len(chars) == 1:
            out.append(chars)
        else:
            out.extend(chars[i : i + 2] for i in range(len(chars) - 1))
        cjk.clear()

    def flush_other() -> None:
        if other:
            out.append("".join(other))
            other.clear()

    for ch in text:
        if _is_cjk(ch):
            flush_other()
            cjk.append(ch)
        else:
            flush_cjk()
            other.append(ch)
    flush_cjk()
    flush_other()
    return " ".join(out)


@dataclass(frozen=True)
class QueryTerms:
    """The lexical query in the shapes ``store.hybrid_search`` needs.

    ``any_of`` is the OR-joined websearch string (recall: a long question
    shares only part of its vocabulary with the passage). ``all_of`` is the
    same words joined by AND. ``latin``, ``cjk_runs`` and ``terms`` describe
    the query for the exact tier: ``terms`` is the number of words as typed,
    where each CJK run is one word no matter how many bigrams it became.
    """

    any_of: str
    all_of: str
    latin: str
    cjk_runs: int
    terms: int


# What websearch_to_tsquery would read as syntax inside one word.
_WEBSEARCH_SYNTAX = re.compile(r'(?<!\w)-|-(?!\w)|[!"]')


def search_query_terms(query: str) -> QueryTerms:
    """Build `websearch_to_tsquery`-safe strings matching the index tokens.

    websearch syntax is taken from the words: a "-" the parser reads as NOT
    (any not between two word characters: "-5", "(-5)", "f(-x)", "&-5"; it
    skips ( ) ! & | < on the way, so "-5" matched every passage without a 5),
    "!" and quotes, which open a phrase that swallows the " or " joiners. A
    hyphen inside a word ("cost-push") stays."""
    tokenized = tokenize_for_search(query)
    words = [_WEBSEARCH_SYNTAX.sub("", w) for w in re.split(r"\s+", tokenized)]
    words = [w for w in words if w and w not in "&|!():*<"]
    words = words[:40]
    latin = [w for w in words if not CJK_RUN_RE.search(w)]
    cjk_runs = len(CJK_RUN_RE.findall(query))
    return QueryTerms(
        any_of=" or ".join(words),
        all_of=" ".join(words),
        latin=" ".join(latin),
        cjk_runs=cjk_runs,
        terms=len(latin) + cjk_runs,
    )


# ------------------------------------------------------------ block assembly


def _section_path(stack: list[tuple[int, str]]) -> str:
    return " › ".join(title for _, title in stack)


def _push_heading(stack: list[tuple[int, str]], level: int, title: str) -> None:
    while stack and stack[-1][0] >= level:
        stack.pop()
    stack.append((level, title))


def _pack(
    blocks: list[_Block], section_path: str, overlap_tokens: int | None = None
) -> list[Chunk]:
    """Pack consecutive blocks of one section into token-bounded chunks.

    Blocks are never split unless a single block exceeds the target on its own,
    so a table or a paragraph stays whole and its bbox stays meaningful.
    ``overlap_tokens`` defaults to ``CAPY_CHUNK_OVERLAP_TOKENS``.
    """
    if overlap_tokens is None:
        overlap_tokens = cfg.chunk_overlap_tokens
    chunks: list[Chunk] = []
    current: list[_Block] = []
    size = 0
    fresh = False

    def flush() -> None:
        nonlocal size, fresh
        if not current:
            return
        if not fresh:
            current.clear()
            size = 0
            return
        chunks.append(_build(current, section_path))
        # Overlap by trailing blocks rather than characters: a partial sentence
        # carried into the next chunk helps neither embedding nor reading.
        carry: list[_Block] = []
        carried = 0
        for blk in reversed(current):
            if carried >= overlap_tokens:
                break
            carry.insert(0, blk)
            carried += estimate_tokens(blk.text)
        current.clear()
        if carried < cfg.chunk_tokens // 2:
            current.extend(carry)
        size = sum(estimate_tokens(b.text) for b in current)
        fresh = False

    for block in blocks:
        text = block.text.strip()
        if not text:
            continue
        tokens = estimate_tokens(text)
        if tokens > cfg.chunk_tokens:
            flush()
            for piece in _split_long(text):
                chunks.append(
                    _build(
                        [_Block(piece, None, block.page, block.bbox, block.reference)],
                        section_path,
                    )
                )
            # The split block now separates this text from any earlier overlap.
            current.clear()
            size = 0
            fresh = False
            continue
        if size + tokens > cfg.chunk_tokens and current:
            flush()
        current.append(block)
        size += tokens
        fresh = True

    if current and fresh:
        chunks.append(_build(current, section_path))
    # A small tail can contain the only copy of source prose. Furniture is
    # filtered before packing; only overlap without new source content is omitted.
    return chunks


def _split_long(text: str) -> list[str]:
    """Last-resort split of one oversized block, preferring sentence ends.

    Every character costs at least a quarter token, so a window never spans
    more than ``4 * chunk_tokens`` characters, and one more decides whether the
    rest still overflows. Looking only that far ahead keeps the split linear.
    """
    pieces: list[str] = []
    start = 0
    span = 4 * cfg.chunk_tokens + 1
    while estimate_tokens(head := text[start : start + span]) > cfg.chunk_tokens:
        window = clip_to_tokens(head, cfg.chunk_tokens)
        cut = max(
            window.rfind("。"),
            window.rfind(". "),
            window.rfind("\n"),
            window.rfind("！"),
        )
        if cut < len(window) // 2:
            cut = len(window) - 1
        pieces.append(text[start : start + cut + 1].strip())
        start += cut + 1
    if text[start:].strip():
        pieces.append(text[start:].strip())
    return pieces


# ------------------------------------------------------------ text cleanup


def clean_inline(text: str) -> str:
    """Drop sub/superscript tags and collapse spacing inside inline LaTeX."""
    text = _MARKER_SUP_RE.sub(r"\1", text)
    text = _SUB_SUP_RE.sub("", text)
    return _INLINE_MATH_RE.sub(
        lambda m: "$" + _MATH_SPACING_RE.sub(r"\1", m.group(1)).strip() + "$", text
    )


class _TableRows(HTMLParser):
    """Collect the cell text of an HTML table, row by row."""

    def __init__(self) -> None:
        super().__init__()
        self.rows: list[list[str]] = []
        self._cell: list[str] | None = None

    def handle_starttag(self, tag: str, attrs) -> None:
        if tag == "tr":
            self.rows.append([])
        elif tag in ("td", "th"):
            if not self.rows:
                self.rows.append([])
            self._cell = []
        elif tag == "br" and self._cell is not None:
            self._cell.append(" ")

    def handle_endtag(self, tag: str) -> None:
        if tag in ("td", "th") and self._cell is not None:
            self.rows[-1].append(" ".join("".join(self._cell).split()))
            self._cell = None

    def handle_data(self, data: str) -> None:
        if self._cell is not None:
            self._cell.append(data)


def flatten_table(html: str) -> str:
    """Render a parser table as one pipe-separated line per row.

    The parser's HTML carries ``rowspan=1 colspan=1`` on every cell and image
    tags for embedded figures; on the lab corpus that markup was a fifth of all
    indexed characters. Cells keep their text and order, which is what search
    and the model need; the layout geometry is not recoverable from text anyway.
    """
    parser = _TableRows()
    try:
        parser.feed(html)
        parser.close()
    except Exception:  # noqa: BLE001 - malformed markup falls back to tag stripping
        return " ".join(_TAG_RE.sub(" ", html).split())
    lines = [" | ".join(row) for row in parser.rows if any(row)]
    if not lines:
        return " ".join(_TAG_RE.sub(" ", html).split())
    return "\n".join(lines)


def _bbox_coords(bbox: object) -> list[float]:
    try:
        coords = [float(x) for x in bbox]  # type: ignore[union-attr]
    except (TypeError, ValueError):
        return []
    if len(coords) != 4 or not all(math.isfinite(value) for value in coords):
        return []
    x0, y0, x1, y1 = coords
    if x1 <= x0 or y1 <= y0:
        return []
    return coords


def _build(blocks: list[_Block], section_path: str) -> Chunk:
    pages = [b.page for b in blocks if b.page is not None]
    regions: list[Region] = []
    for b in blocks:
        if b.page is None or not b.bbox:
            continue
        coords = _bbox_coords(b.bbox)
        if coords:
            regions.append(Region(page=b.page, bbox=coords))
    return Chunk(
        text="\n\n".join(b.text.strip() for b in blocks if b.text.strip()),
        section_path=section_path,
        page_start=min(pages) if pages else None,
        page_end=max(pages) if pages else None,
        regions=regions,
        reference=all(b.reference for b in blocks),
    )


# ------------------------------------------------------------------ entrypoints


def _book_title_level(block: dict) -> int | None:
    """The level of a heading the parser marked as the book title (parser v10):
    it ends the headings above it but is never a path component."""
    level = block.get("text_level")
    if (
        block.get("type") == "text"
        and block.get("_source_role") == "book-title"
        and type(level) is int
        and level > 0
    ):
        return level
    return None


def _heading_boundary_level(block: dict) -> int | None:
    level = block.get("_heading_boundary_level")
    if (
        block.get("type") == "discarded"
        and block.get("_source_role") == "running-banner"
        and type(level) is int
        and level > 0
    ):
        return level
    return None


def chunk_content_list(
    content_list: list[dict[str, Any]], *, furniture: frozenset[str] | None = None
) -> list[Chunk]:
    """Chunk the parser's block list, keeping page and bbox per block.

    ``furniture`` is the running header/footer text to drop; by default it is
    inferred from this list (:func:`_repeated_across_pages`). The document
    packer (``packing.py``) passes the parser's frozen decision instead.

    Block types follow the parser bundle schema: ``text`` with ``text_level`` on
    headings), ``table``, ``equation``, the picture types in
    :data:`_IMAGE_TYPES`, the prose types in :data:`_BODY_TEXT_TYPES`, and
    :data:`_LIST_TYPES`. Pictures contribute their caption, footnote and
    label text; a bare one adds nothing to retrieval and is skipped, as is the page furniture in :data:`_FURNITURE_TYPES`.

    Anything else is counted and logged rather than silently discarded. Parsers
    add block types between versions, and a type this function does not know
    about is content that vanishes from search with nothing failing.
    """
    stack: list[tuple[int, str]] = []
    pending: list[_Block] = []
    chunks: list[Chunk] = []
    unknown: dict[str, int] = {}
    if furniture is None:
        furniture = _repeated_across_pages(content_list)

    def flush_section() -> None:
        if pending:
            chunks.extend(_pack(list(pending), _section_path(stack)))
            pending.clear()

    for item in content_list:
        if not isinstance(item, dict):
            continue
        boundary = _heading_boundary_level(item)
        if boundary is not None:
            if stack and stack[-1][0] >= boundary:
                flush_section()
                while stack and stack[-1][0] >= boundary:
                    stack.pop()
            continue
        page = item.get("page_idx")
        page_no = int(page) + 1 if isinstance(page, int) else None
        bbox = item.get("bbox") if isinstance(item.get("bbox"), list) else None
        kind = item.get("type")

        if kind == "text":
            text = clean_inline(str(item.get("text") or "")).strip()
            if not text:
                continue
            level = item.get("text_level")
            if _book_title_level(item) is not None:
                if stack and stack[-1][0] >= level:
                    flush_section()
                    while stack and stack[-1][0] >= level:
                        stack.pop()
                pending.append(_Block(text, None, page_no, bbox))
                continue
            if isinstance(level, int) and level > 0:
                flush_section()
                _push_heading(stack, level, text)
                continue
            if _is_furniture(item, furniture):
                continue
            pending.append(_Block(text, None, page_no, bbox))
        elif kind in _BODY_TEXT_TYPES:
            text = clean_inline(str(item.get("text") or "")).strip()
            if text and not _is_furniture(item, furniture):
                pending.append(_Block(text, None, page_no, bbox))
        elif kind in _LIST_TYPES:
            # A reference list arrives as one block of many items and is the
            # only place a paper's citations exist in the parse.
            items = _as_list(item.get("list_items"))
            text = clean_inline("\n".join(items))
            if text:
                pending.append(
                    _Block(text, None, page_no, bbox, _is_reference_list(items))
                )
        elif kind == "table":
            body = flatten_table(str(item.get("table_body") or ""))
            caption = " ".join(_as_list(item.get("table_caption")))
            footnote = " ".join(_as_list(item.get("table_footnote")))
            text = clean_inline("\n".join(p for p in (caption, body, footnote) if p))
            if text:
                pending.append(_Block(text, None, page_no, bbox))
        elif kind == "equation":
            text = clean_inline(
                str(item.get("text") or item.get("latex") or "")
            ).strip()
            if text:
                pending.append(_Block(text, None, page_no, bbox))
        elif kind in _IMAGE_TYPES:
            caption = " ".join(
                _as_list(item.get("image_caption"))
                + _as_list(item.get("chart_caption"))
            )
            footnote = " ".join(
                _as_list(item.get("image_footnote"))
                + _as_list(item.get("chart_footnote"))
            )
            # A drawn figure's own words (axis and callout labels, parser v13).
            labels = " ".join(_as_list(item.get("figure_labels")))
            text = "\n".join(p for p in (caption, footnote, labels) if p)
            if text:
                pending.append(_Block(f"[Figure] {text}", None, page_no, bbox))
        elif kind not in _FURNITURE_TYPES:
            unknown[str(kind)] = unknown.get(str(kind), 0) + 1

    if unknown:
        log.warning("dropped unrecognised content_list block types: %s", unknown)

    flush_section()
    return chunks


def _normalized(text: str) -> str:
    return " ".join(text.split())


def strip_carried(previous: str, text: str, min_chars: int = 40) -> str:
    """``text`` without the leading words it repeats from ``previous``'s tail.

    ``_pack`` carries a chunk's trailing blocks into the next one; a reader
    showing both chunks drops the repeat. It is the longest run of words that
    ends ``previous`` and starts ``text``, compared with whitespace collapsed,
    and at least ``min_chars`` long. Stored chunks keep it for search.
    """
    tail, head = previous.split(), text.split()
    if not tail or not head:
        return text
    for i, word in enumerate(tail):
        n = len(tail) - i
        if word == head[0] and tail[i:] == head[:n]:
            if len(" ".join(head[:n])) < min_chars:
                return text
            words = list(re.finditer(r"\S+", text))
            return text[words[n - 1].end() :].lstrip()
    return text


def _is_furniture(block: dict, furniture: set[str] | frozenset[str]) -> bool:
    """A frozen repeated key cannot erase a supported interior occurrence."""
    box = block.get("bbox")
    interior = (
        isinstance(box, (list, tuple))
        and len(box) == 4
        and all(type(n) in (int, float) for n in box)
        and 50 <= box[0] < box[2] <= 950
        and 100 <= box[1] < box[3] <= 900
    )
    return (
        not interior
        and block.get("type") in _REPEATABLE_TYPES
        and not block.get("text_level", 0)
        and _normalized(clean_inline(str(block.get("text") or ""))) in furniture
    )


def _repeated_across_pages(content_list: list[dict[str, Any]]) -> set[str]:
    """Text of non-heading blocks that recurs on ``_REPEATED_ON_PAGES`` pages."""
    pages: dict[str, set[int]] = {}
    for item in content_list:
        if not isinstance(item, dict) or item.get("type") not in _REPEATABLE_TYPES:
            continue
        if isinstance(item.get("text_level"), int) and item["text_level"] > 0:
            continue
        page = item.get("page_idx")
        text = _normalized(clean_inline(str(item.get("text") or "")))
        if text and isinstance(page, int):
            pages.setdefault(text, set()).add(page)
    return {text for text, seen in pages.items() if len(seen) >= _REPEATED_ON_PAGES}


def _as_list(value: Any) -> list[str]:
    if isinstance(value, list):
        return [str(v).strip() for v in value if str(v).strip()]
    if isinstance(value, str) and value.strip():
        return [value.strip()]
    return []


def chunk_markdown(text: str, *, overlap_tokens: int | None = None) -> list[Chunk]:
    """Chunk markdown by heading, with no page model."""
    stack: list[tuple[int, str]] = []
    pending: list[_Block] = []
    chunks: list[Chunk] = []

    def flush_section() -> None:
        if pending:
            chunks.extend(_pack(list(pending), _section_path(stack), overlap_tokens))
            pending.clear()

    paragraph: list[str] = []

    def flush_paragraph() -> None:
        if paragraph:
            joined = "\n".join(paragraph).strip()
            if joined:
                pending.append(_Block(joined))
            paragraph.clear()

    in_fence = False
    for line in text.splitlines():
        if line.lstrip().startswith("```"):
            in_fence = not in_fence
            paragraph.append(line)
            continue
        if in_fence:
            paragraph.append(line)
            continue
        heading = _HEADING_RE.match(line.strip())
        if heading:
            flush_paragraph()
            flush_section()
            _push_heading(stack, len(heading.group(1)), heading.group(2).strip())
            continue
        if not line.strip():
            flush_paragraph()
            continue
        paragraph.append(line)

    flush_paragraph()
    flush_section()
    return chunks


# A gap this long between sentences, like a new speaker, is where a transcript
# chunk past half its size prefers to end.
_TRANSCRIPT_PAUSE_MS = 2_000


def chunk_transcript(sentences: list[dict[str, Any]]) -> list[Chunk]:
    """Pack whole transcript sentences into chunks, one region per sentence.

    ``sentences`` are ``{"start_ms", "end_ms", "speaker", "text"}`` in time
    order. A chunk's text is its sentences alone, one per line, so search sees
    speech and nothing else; times and speakers live in the regions. A chunk
    never splits a sentence and has no overlap, so no time range repeats.
    """
    chunks: list[Chunk] = []
    lines: list[str] = []
    regions: list[Region | AudioRegion] = []
    size = 0
    previous: dict[str, Any] | None = None
    for sentence in sentences:
        tokens = estimate_tokens(sentence["text"])
        if previous is not None:
            turn = (
                sentence["speaker"] != previous["speaker"]
                or sentence["start_ms"] - previous["end_ms"] >= _TRANSCRIPT_PAUSE_MS
            )
            if size + tokens > cfg.chunk_tokens or (
                turn and size >= cfg.chunk_tokens // 2
            ):
                chunks.append(Chunk(text="\n".join(lines), regions=regions))
                lines, regions, size = [], [], 0
        lines.append(sentence["text"])
        regions.append(
            AudioRegion(sentence["start_ms"], sentence["end_ms"], sentence["speaker"])
        )
        size += tokens
        previous = sentence
    if regions:
        chunks.append(Chunk(text="\n".join(lines), regions=regions))
    return chunks


def outline_from_chunks(chunks: list[Chunk]) -> list[dict[str, Any]]:
    """Distinct section headings in document order, for the file summary."""
    seen: set[str] = set()
    out: list[dict[str, Any]] = []
    for chunk in chunks:
        if not chunk.section_path or chunk.section_path in seen:
            continue
        seen.add(chunk.section_path)
        out.append({"title": chunk.section_path, "pageStart": chunk.page_start})
    return out
