"""A PDF's pages as Make a quiz sends them, for benches with no browser: what each page
is, by PyMuPDF. In the app the browser says it (src/features/files/pdfPageLayer.ts) and
draws the pages at FIGURE_PAGE_EDGE (PDF_PAGE_EDGE in src/features/makeQuiz/drawnPages.ts).
Import it after ``run``, which puts the pipeline on the path."""

from __future__ import annotations

from typing import Any

from pipeline.retrieval import extraction

FIGURE_PAGE_EDGE = 2_200
VISIBLE_CHARS = 40
IMAGE_COVERS_PAGE = 0.9
# Far past a page of print.
PAGE_CHARS_MOST = 100_000


def page_layer(page: Any, text: str) -> str:
    """What a PDF page is, from the PDF and its indexed text. Born digital: at least 40 characters the page shows
    (a hidden OCR layer is render mode 3 or zero opacity) and no image covering nine
    tenths of it. Blank: fewer, no image and no page read. Anything else is a scan."""
    import pymupdf

    if len(page.get_text()) > PAGE_CHARS_MOST:
        return extraction.SCAN
    visible = sum(
        len(span["chars"])
        for span in page.get_texttrace()
        if span["type"] != 3 and span.get("opacity", 1) != 0
    )
    images = page.get_image_info()
    covered = max(
        (
            (pymupdf.Rect(image["bbox"]) & page.rect).get_area() / page.rect.get_area()
            for image in images
        ),
        default=0,
    )
    if visible >= VISIBLE_CHARS:
        return extraction.BORN_DIGITAL if covered < IMAGE_COVERS_PAGE else extraction.SCAN
    return extraction.SCAN if images or len(text.strip()) >= VISIBLE_CHARS else extraction.BLANK


def page_layers(pdf: Any, texts: dict[int, str]) -> dict[int, str]:
    import pymupdf

    with pymupdf.open(pdf) as doc:
        return {n: page_layer(doc[n - 1], text) for n, text in texts.items()}
