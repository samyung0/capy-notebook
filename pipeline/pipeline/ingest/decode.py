"""Decoding of uploaded bytes for the ingest worker, in a sandboxed helper.

The worker process holds the database, Redis, bucket and provider secrets, so
it never imports MuPDF or Pillow: each decode runs this module as a child
through capy_sandbox (human/deployment-runbook.md, 2026-10-20 S0) with only
its Python path in its environment, its input file the one file it reads
beyond its own code, no network and no new processes, 768 MiB of data, 120 s
of CPU and a 120 s deadline. It answers one JSON object on stdout, which the
worker reads up to ``_MAX_ANSWER`` bytes and checks against the mode's shape:
anything else is a failed decode.

- ``evidence``: a PDF's page texts and the candidate headings its glyphs
  prove visible, for retrieval/headings.py and confidence.py (the parser
  freezes the same evidence for Office files, parser/odl/evidence.py).
- ``formulas``: a batch of PDF picture regions as bounded RGB PNGs.
- ``caption``: an image as the JPEG the caption model reads.
- ``thumbnail``: an image's first frame as the list card's WebP.
- ``page``: the parser's page-1 PNG from the bundle as the card's WebP.
- ``picture``: one picture of an imported Office file compressed (images.py,
  Epo 2026-10-24), within ``_PICTURE_LIMITS`` (Q347).
- ``source_image``: an imported image source shrunk to 5 megapixels, or
  re-saved as JPEG or PNG when it is not a PNG, JPEG, GIF or WebP (Q344).

``audio_seconds`` runs ffmpeg itself, not this module, under the same policy,
and ``heic_jpeg`` runs libheif's decode-only tool within ``_PICTURE_LIMITS``.
"""

from __future__ import annotations

import base64
import binascii
import io
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unicodedata
import warnings
from collections.abc import Iterable
from pathlib import Path

import capy_sandbox

_LIMITS = {"DATA": 768 << 20, "CPU": 120, "NOFILE": 64, "FSIZE": 0, "CORE": 0}
_TIMEOUT_S = 120
# The largest answer is a PDF's page texts. Measured: 4 MiB of JSON for the
# largest real document (1,475 pages) and 22 KiB for the densest page
# (Korean), so 32 MiB holds that page density over 1,400 pages.
_MAX_ANSWER = 32 << 20
# One picture of an Office file, or a HEIC source, has 10 s of CPU (Q347,
# the limit Claude picked): a 12 MP HEIC converts in about 0.4 s, a picture
# compresses in about a second. Its wall deadline is twice that, since the
# ingest host's parsers share its cores.
_PICTURE_CPU_S = 10
_MODE_LIMITS = {"picture": _PICTURE_CPU_S}
_SYSTEM = ("/usr", "/lib", "/lib64", "/etc/ld.so.cache")
# The card thumbnail: 480 px wide, cropped from the top at twice that (the
# parser's page1.png follows the same rule, parser/odl/capture.py), sharp on a
# card of about 240 CSS px at twice the pixels (200 px until Epo 2026-12-08).
THUMBNAIL_WIDTH = 480
_THUMBNAIL_MAX_HEIGHT = 2 * THUMBNAIL_WIDTH
_WEBP_QUALITY = 70


class DecodeFailed(RuntimeError):
    """The helper failed: an unreadable file, or past its memory or time."""


class PixelLimit(ValueError):
    """The image is past the decoded-pixel limit."""


# ------------------------------------------------------------ worker side


def _policy(source: Path | None, cpu_s: int | None = None) -> capy_sandbox.Policy:
    """The helper's sandbox: its interpreter and code, plus ``source``;
    ``cpu_s`` narrows its CPU time, with a wall deadline twice that."""
    return capy_sandbox.Policy(
        limits={**_LIMITS, "CPU": cpu_s} if cpu_s else _LIMITS,
        blocked=frozenset({"setsid", "setpgid", "fork"}),
        read=(
            *capy_sandbox.python_paths(),
            *_SYSTEM,
            *([str(source)] if source is not None else []),
        ),
        env={key: os.environ[key] for key in ("PYTHONPATH",) if key in os.environ},
        timeout_s=2 * cpu_s if cpu_s else _TIMEOUT_S,
    )


def _texts(value: object) -> bool:
    return type(value) is list and all(type(item) is str for item in value)


def _indices(value: object) -> bool:
    return type(value) is list and all(type(item) is int for item in value)


def _string(value: object) -> bool:
    return type(value) is str


def _true(value: object) -> bool:
    return value is True


# The limits the caption helper may answer, and the worker's own message for
# each: the helper's text never reaches an error or a log.
_PIXEL_LIMITS = {
    "image": "image exceeds the decoded-pixel limit",
    "animation": "animated image exceeds the decoded-pixel limit",
}


def _pixel_limit(value: object) -> bool:
    return type(value) is str and value in _PIXEL_LIMITS


def _count(value: object) -> bool:
    return type(value) is int and value >= 0


def _format(value: object) -> bool:
    return value in ("png", "jpeg")


# Each mode's possible answers: their keys and what each key holds.
_ANSWERS = {
    "formulas": ({"crops": _texts},),
    "evidence": ({"page_texts": _texts, "visible_headings": _indices},),
    "caption": ({"limit": _pixel_limit}, {"raw": _true}, {"jpeg": _string}),
    "thumbnail": ({"none": _true}, {"webp": _string}),
    "page": ({"webp": _string},),
    "picture": (
        {"keep": _true},
        {"unreadable": _true},
        {"too_large": _true},
        {"image": _string, "format": _format},
    ),
    "source_image": (
        {"keep": _true},
        {"unreadable": _true},
        {"too_large": _true},
        {"too_many_pixels": _true},
        {"image": _string, "format": _format},
    ),
}


def _decode(
    mode: str, *args: object, source: Path | None = None, data: bytes | None = None
) -> dict:
    argv = [sys.executable, "-m", __name__, mode, *map(str, args)]
    limit = _MAX_ANSWER
    cpu_s = _MODE_LIMITS.get(mode)
    try:
        completed = capy_sandbox.run(
            argv, _policy(source, cpu_s), input=data, max_output=limit
        )
    except subprocess.TimeoutExpired:
        raise DecodeFailed(
            f"{mode} decode exceeded {2 * cpu_s if cpu_s else _TIMEOUT_S} seconds"
        ) from None
    except capy_sandbox.OutputLimit:
        raise DecodeFailed(f"{mode} decode answered over {limit} bytes") from None
    if completed.returncode != 0:
        detail = completed.stderr.decode(errors="replace").strip()[-500:]
        raise DecodeFailed(f"{mode} decode exited {completed.returncode}: {detail}")
    try:
        answer = json.loads(completed.stdout)
    except ValueError:
        raise DecodeFailed(f"{mode} decode answered no JSON") from None
    if type(answer) is not dict or not any(
        answer.keys() == shape.keys()
        and all(check(answer[key]) for key, check in shape.items())
        for shape in _ANSWERS[mode]
    ):
        raise DecodeFailed(f"{mode} decode answered an unexpected shape")
    return answer


def _bytes(answer: dict, key: str) -> bytes:
    try:
        return base64.b64decode(answer[key], validate=True)
    except binascii.Error:
        raise DecodeFailed(f"the decode's {key} is not base64") from None


def page_evidence(
    pdf: Path, blocks: list[dict], *, indices: Iterable[int] | None = None
) -> dict:
    """``{"page_texts": [...], "visible_headings": [block index, ...]}`` for
    the heading blocks of ``blocks`` the PDF's glyphs confirm."""
    selected = (
        enumerate(blocks) if indices is None else ((i, blocks[i]) for i in indices)
    )
    candidates = [
        [index, block["page_idx"], block["bbox"], block.get("text", "")]
        for index, block in selected
        if block.get("text_level")
        and len(block.get("bbox", [])) == 4
        and isinstance(block.get("page_idx"), int)
        and any(c.isalpha() for c in block.get("text", ""))
    ]
    return _decode("evidence", pdf, source=pdf, data=json.dumps(candidates).encode())


# Even if all 32 PNGs hit the byte limit, base64 fits in _MAX_ANSWER.
FORMULA_BATCH = 32
_FORMULA_BYTES = 512 << 10


def formula_crops(pdf: Path, blocks: list[dict]) -> list[bytes]:
    if len(blocks) > FORMULA_BATCH:
        raise ValueError("formula batch too large")
    regions = [(b["page_idx"], b["bbox"]) for b in blocks]
    result = _decode("formulas", pdf, source=pdf, data=json.dumps(regions).encode())
    if len(result["crops"]) != len(regions):
        raise DecodeFailed("wrong formula count")
    return [_bytes({"png": crop}, "png") for crop in result["crops"]]


def caption_jpeg(path: Path, *, max_edge: int, max_pixels: int) -> bytes | None:
    """The image as the caption model's JPEG, or None when Pillow cannot
    decode it (the caller sends the original bytes)."""
    answer = _decode("caption", path, max_edge, max_pixels, source=path)
    if "limit" in answer:
        raise PixelLimit(_PIXEL_LIMITS[answer["limit"]])
    return None if "raw" in answer else _bytes(answer, "jpeg")


def thumbnail_webp(path: Path, format_name: str, *, max_pixels: int) -> bytes | None:
    """The image's card WebP, or None for a format this Pillow cannot read."""
    answer = _decode("thumbnail", path, format_name, max_pixels, source=path)
    return None if "none" in answer else _bytes(answer, "webp")


def page_webp(png: bytes) -> bytes:
    """The parser's page-1 PNG as the card WebP."""
    return _bytes(_decode("page", data=png), "webp")


def office_picture(
    data: bytes, *, image_max_bytes: int, max_pixels: int
) -> tuple[bytes, str] | str:
    """One picture of an imported Office file compressed, as (bytes, "png" or
    "jpeg"), or "keep", "too_large" (no size fits) or "unreadable": Pillow
    cannot decode it, or it ran past its 10 s or memory (Q347), so it is
    removed like an unreadable one."""
    try:
        answer = _decode("picture", image_max_bytes, max_pixels, data=data)
    except DecodeFailed:
        return "unreadable"
    if "image" in answer:
        return _bytes(answer, "image"), answer["format"]
    return next(iter(answer))


def source_image(
    data: bytes, *, max_bytes: int, max_pixels: int
) -> tuple[bytes, str] | str:
    """An imported image source shrunk to 5 megapixels, or re-saved when it is
    not a PNG, JPEG, GIF or WebP, as (bytes, "png" or "jpeg"), or "keep",
    "unreadable" (Pillow cannot decode it), "too_large" (no size fits the
    per-file cap) or "too_many_pixels" (an animated GIF past 5 MP)."""
    answer = _decode("source_image", max_bytes, max_pixels, data=data)
    if "image" in answer:
        return _bytes(answer, "image"), answer["format"]
    return next(iter(answer))


# libheif's decode-only tool (Debian libheif-examples with the libde265
# plugin, both LGPL-3.0; no x265 encoder): Q353.
_HEIF_DEC = "heif-dec"
_HEIC_JPEG_QUALITY = 90
_HEIC_MAX_OUTPUT = 64 << 20


def heic_jpeg(data: bytes) -> bytes:
    """A HEIC/HEIF picture as a JPEG (Epo 2026-10-24, Q353), which the source
    rule then shrinks. heif-dec runs under the decode policy with the
    picture's 10 s of CPU (20 s wall), writing only into its own temporary
    folder."""
    tool = shutil.which(_HEIF_DEC)
    if tool is None:
        raise DecodeFailed(f"{_HEIF_DEC} is not installed")
    with tempfile.TemporaryDirectory(prefix="capy-heic-") as temp:
        source, target = Path(temp) / "in.heic", Path(temp) / "out.jpg"
        source.write_bytes(data)
        policy = capy_sandbox.Policy(
            limits={**_LIMITS, "CPU": _PICTURE_CPU_S, "FSIZE": _HEIC_MAX_OUTPUT},
            blocked=frozenset({"setsid", "setpgid", "fork"}),
            read=(*_SYSTEM, str(source)),
            write=(temp, "/dev/null"),
            timeout_s=2 * _PICTURE_CPU_S,
        )
        argv = [tool, "-q", str(_HEIC_JPEG_QUALITY), str(source), str(target)]
        try:
            completed = capy_sandbox.run(argv, policy, max_output=1 << 20)
        except subprocess.TimeoutExpired:
            raise DecodeFailed(
                f"heic decode exceeded {2 * _PICTURE_CPU_S} seconds"
            ) from None
        except capy_sandbox.OutputLimit:
            raise DecodeFailed("heic decode answered too much") from None
        if completed.returncode != 0 or not target.is_file():
            detail = completed.stderr.decode(errors="replace").strip()[-500:]
            raise DecodeFailed(f"heic decode exited {completed.returncode}: {detail}")
        return target.read_bytes()


# ffmpeg's progress report: a few key=value blocks, the last one ending with
# progress=end.
_MAX_PROGRESS = 1 << 20


def audio_seconds(path: Path) -> float:
    """The length of the first audio stream, in seconds, measured from its
    packets: ffmpeg copies every packet to the null muxer (nothing is
    decoded) and reports where the last one ends. A container that names no
    duration (a browser recording's WebM) or a wrong one (edited MP4 header
    boxes) is measured all the same. An MP4 edit list still applies, as it
    does when the file plays."""
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg is None:
        raise DecodeFailed("ffmpeg is not installed")
    argv = [
        ffmpeg,
        "-nostdin",
        "-v",
        "error",
        "-i",
        str(path),
        "-map",
        "0:a:0",
        "-c",
        "copy",
        "-f",
        "null",
        "-progress",
        "pipe:1",
        "-nostats",
        "-",
    ]
    try:
        completed = capy_sandbox.run(argv, _policy(path), max_output=_MAX_PROGRESS)
    except subprocess.TimeoutExpired:
        raise DecodeFailed(f"audio probe exceeded {_TIMEOUT_S} seconds") from None
    except capy_sandbox.OutputLimit:
        raise DecodeFailed("audio probe answered too much") from None
    if completed.returncode != 0:
        detail = completed.stderr.decode(errors="replace").strip()[-500:]
        raise DecodeFailed(f"audio probe exited {completed.returncode}: {detail}")
    lines = completed.stdout.decode(errors="replace").split()
    times = [
        line[len("out_time_us=") :] for line in lines if line.startswith("out_time_us=")
    ]
    if not lines or lines[-1] != "progress=end" or not times or not times[-1].isdigit():
        raise DecodeFailed("audio probe found no packet times")
    return int(times[-1]) / 1_000_000


# ------------------------------------------------------------ helper side


def _canonical(text: str) -> str:
    text = unicodedata.normalize("NFKC", text).replace("\xad", "")
    text = re.sub(r"(?<=[^\W\d_])-[ \t]*\n\s*(?=[a-zäöüß])", "", text)
    return "".join(text.split())


def _evidence(pdf: str, candidates: list[list]) -> dict:
    """A candidate is visible when the text inside its box is its text and
    enough of those glyphs are drawn opaque and upright."""
    import pymupdf

    def inside(box, area) -> bool:
        return area.contains(
            pymupdf.Point((box[0] + box[2]) / 2, (box[1] + box[3]) / 2)
        )

    def disjoint(box, area) -> bool:
        return (
            box[0] > area.x1 or box[2] < area.x0 or box[1] > area.y1 or box[3] < area.y0
        )

    flags = pymupdf.TEXTFLAGS_RAWDICT & ~pymupdf.TEXT_PRESERVE_IMAGES
    headings = []
    with pymupdf.open(pdf) as document:
        texts = [page.get_text() for page in document]
        pages: dict[int, tuple[list[dict], list[dict]]] = {}
        for index, number, box, text in candidates:
            if not 0 <= number < len(document):
                continue
            page = document[number]
            if page.rotation:
                continue
            if number not in pages:
                pages.clear()  # Only the current page's glyphs stay in memory.
                pages[number] = (
                    page.get_text("rawdict", flags=flags)["blocks"],
                    page.get_texttrace(),
                )
            groups, traces = pages[number]
            area = pymupdf.Rect(
                box[0] * page.rect.width / 1000,
                box[1] * page.rect.height / 1000,
                box[2] * page.rect.width / 1000,
                box[3] * page.rect.height / 1000,
            )
            source = "\n".join(
                "".join(
                    char["c"]
                    for span in line["spans"]
                    if not disjoint(span["bbox"], area)
                    for char in span["chars"]
                    if inside(char["bbox"], area)
                )
                for group in groups
                if not disjoint(group["bbox"], area)
                for line in group.get("lines", [])
                if abs(line["dir"][0] - 1) < 0.01 and abs(line["dir"][1]) < 0.01
            )
            if _canonical(source) != _canonical(text):
                continue
            visible = sum(
                1
                for span in traces
                if span["opacity"] >= 0.99
                and span["type"] != 3
                and span["dir"][0] > 0.99
                for char in span["chars"]
                if chr(char[0]).isalpha() and inside(char[3], area)
            )
            if visible >= sum(c.isalpha() for c in text):
                headings.append(index)
    return {"page_texts": texts, "visible_headings": headings}


def _frame_indices(frame_count: int, maximum: int = 9) -> list[int]:
    if frame_count <= maximum:
        return list(range(frame_count))
    return sorted(
        {
            min(frame_count - 1, round(index * (frame_count - 1) / (maximum - 1)))
            for index in range(maximum)
        }
    )


def _decoded(image, edge: int):
    """The current frame, shrunk while it decodes when it is at least twice
    ``edge`` both ways: a JPEG at a reduced DCT scale, any image by a whole
    factor before a full-size copy is made."""
    image.draft("RGB", (edge, edge))  # JPEG only; before the pixels load.
    factor = min(image.width // edge, image.height // edge)
    if factor < 2:
        return image.copy()
    if image.mode in ("P", "1"):  # Palette and bilevel images don't reduce.
        image = image.convert("RGBA")
    return image.reduce(factor)


def _caption(path: str, max_edge: int, max_pixels: int) -> dict:
    """Up to nine frames, each oriented, flattened on white and fit within
    ``max_edge``, in one grid. A format this Pillow cannot read answers
    ``raw``: providers may still read the original."""
    from PIL import Image, ImageOps, UnidentifiedImageError

    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            with Image.open(path) as source:
                frame_count = int(getattr(source, "n_frames", 1) or 1)
                frames = []
                total_pixels = 0
                for index in _frame_indices(frame_count):
                    source.seek(index)
                    width, height = source.size
                    pixels = width * height
                    if pixels <= 0 or pixels > max_pixels:
                        return {"limit": "image"}
                    total_pixels += pixels
                    if total_pixels > max_pixels:
                        return {"limit": "animation"}
                    frame = ImageOps.exif_transpose(_decoded(source, max_edge))
                    frame = frame.convert("RGBA")
                    frame.thumbnail((max_edge, max_edge), Image.Resampling.LANCZOS)
                    flattened = Image.new("RGB", frame.size, "white")
                    flattened.paste(frame, mask=frame.getchannel("A"))
                    frames.append(flattened)
    except (Image.DecompressionBombError, Image.DecompressionBombWarning):
        return {"limit": "image"}
    except (OSError, UnidentifiedImageError, ValueError):
        return {"raw": True}

    if len(frames) == 1:
        output = frames[0]
    else:
        columns = min(3, len(frames))
        rows = math.ceil(len(frames) / columns)
        cell_width = max(frame.width for frame in frames)
        cell_height = max(frame.height for frame in frames)
        output = Image.new("RGB", (cell_width * columns, cell_height * rows), "white")
        for index, frame in enumerate(frames):
            x = (index % columns) * cell_width + (cell_width - frame.width) // 2
            y = (index // columns) * cell_height + (cell_height - frame.height) // 2
            output.paste(frame, (x, y))

    buffer = io.BytesIO()
    output.save(buffer, format="JPEG", quality=85, optimize=True)
    return {"jpeg": base64.b64encode(buffer.getvalue()).decode()}


def _webp(image) -> str:
    from PIL import Image

    if image.width > THUMBNAIL_WIDTH:
        height = max(1, round(image.height * THUMBNAIL_WIDTH / image.width))
        image = image.resize((THUMBNAIL_WIDTH, height), Image.Resampling.LANCZOS)
    if image.height > _THUMBNAIL_MAX_HEIGHT:
        image = image.crop((0, 0, image.width, _THUMBNAIL_MAX_HEIGHT))
    buffer = io.BytesIO()
    image.save(buffer, "WEBP", quality=_WEBP_QUALITY)
    return base64.b64encode(buffer.getvalue()).decode()


def _thumbnail(path: str, format_name: str, max_pixels: int) -> dict:
    """The first frame, oriented, shrunk, then flattened on white like
    captioning does."""
    from PIL import Image, ImageOps

    # SVG has no rasterizer here, and HEIC only with a Pillow plugin.
    if f".{format_name}" not in Image.registered_extensions():
        return {"none": True}
    with warnings.catch_warnings():
        warnings.simplefilter("error", Image.DecompressionBombWarning)
        with Image.open(path) as opened:
            width, height = opened.size
            if width * height <= 0 or width * height > max_pixels:
                raise ValueError("image exceeds the decoded-pixel limit")
            # Shrunk while it decodes; the full-size frame goes when the file
            # closes, before anything else is made from it.
            frame = ImageOps.exif_transpose(_decoded(opened, 2 * THUMBNAIL_WIDTH))
    # Shrink first, so the colour conversion and flattening work on the
    # thumbnail rather than the full image.
    frame.thumbnail((THUMBNAIL_WIDTH, frame.height), Image.Resampling.LANCZOS)
    frame = frame.crop((0, 0, frame.width, min(frame.height, _THUMBNAIL_MAX_HEIGHT)))
    rgba = frame.convert("RGBA")
    flat = Image.new("RGB", rgba.size, "white")
    flat.paste(rgba, mask=rgba.getchannel("A"))
    return {"webp": _webp(flat)}


def _page(png: bytes) -> dict:
    """The parser's page image as the stored WebP. Its header is checked
    before any pixel is decoded: a PNG within the thumbnail's own size."""
    from PIL import Image

    with Image.open(io.BytesIO(png)) as image:
        if (
            image.format != "PNG"
            or image.width > THUMBNAIL_WIDTH
            or image.height > _THUMBNAIL_MAX_HEIGHT
        ):
            raise ValueError(f"bundled page image is {image.format} {image.size}")
        return {"webp": _webp(image.convert("RGB"))}


def _picture(data: bytes, image_max_bytes: int, max_pixels: int) -> dict:
    from PIL import Image

    from . import images

    try:
        result = images.compress(data, image_max_bytes, max_pixels)
    except images.TooLarge:
        return {"too_large": True}
    except (OSError, ValueError, RuntimeWarning, Image.DecompressionBombError):
        return {"unreadable": True}
    if result is None:
        return {"keep": True}
    encoded, kind = result
    return {"image": base64.b64encode(encoded).decode(), "format": kind}


def _source_image(data: bytes, max_bytes: int, max_pixels: int) -> dict:
    from PIL import UnidentifiedImageError

    from ..generated.limits import SOURCE_IMAGE_MAX_PIXELS
    from . import images

    try:
        result = images.compress(
            data, max_bytes, max_pixels, max_pixels=SOURCE_IMAGE_MAX_PIXELS
        )
    except images.TooManyPixels:
        return {"too_many_pixels": True}
    except images.TooLarge:
        return {"too_large": True}
    except (OSError, UnidentifiedImageError, ValueError):
        return {"unreadable": True}
    if result is None:
        return {"keep": True}
    encoded, kind = result
    return {"image": base64.b64encode(encoded).decode(), "format": kind}


def _formulas(path: str, regions: list) -> dict:
    import pymupdf

    def render(page, box):
        if page.rotation:
            return ""
        rect = pymupdf.Rect(box) * pymupdf.Rect(0, 0, 1000, 1000).torect(page.rect)
        rect &= page.rect
        if rect.is_empty or min(rect.width, rect.height) < 3:
            return ""
        # Bound allocations before rendering even on oversized PDF pages.
        scale = min(300 / 72, 2046 / rect.width, 254 / rect.height)
        pix = page.get_pixmap(clip=rect, matrix=pymupdf.Matrix(scale, scale))
        png = pix.tobytes("png")
        if len(png) > _FORMULA_BYTES:
            return ""
        return base64.b64encode(png).decode("ascii")

    with pymupdf.open(path) as doc:
        return {"crops": [render(doc[n], box) for n, box in regions]}


def main(argv: list[str]) -> None:
    mode, *args = argv
    if mode == "evidence":
        answer = _evidence(args[0], json.load(sys.stdin))
    elif mode == "formulas":
        answer = _formulas(args[0], json.load(sys.stdin))
    elif mode == "caption":
        answer = _caption(args[0], int(args[1]), int(args[2]))
    elif mode == "thumbnail":
        answer = _thumbnail(args[0], args[1], int(args[2]))
    elif mode == "page":
        answer = _page(sys.stdin.buffer.read())
    elif mode == "picture":
        answer = _picture(sys.stdin.buffer.read(), int(args[0]), int(args[1]))
    elif mode == "source_image":
        answer = _source_image(sys.stdin.buffer.read(), int(args[0]), int(args[1]))
    else:
        raise SystemExit(f"unknown decode mode {mode!r}")
    sys.stdout.write(json.dumps(answer))


if __name__ == "__main__":
    main(sys.argv[1:])
