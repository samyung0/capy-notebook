import io
from pathlib import Path

import pytest
from PIL import Image

from pipeline.retrieval import picture_pdf

# What the browser's jpegPagesPdf writes, held to it by pagesPdf.test.ts.
WRITTEN = (Path(__file__).parent / "fixtures" / "picture_pages.pdf").read_bytes()


def test_the_browsers_page_pictures_are_read_back_in_order():
    sizes = [Image.open(io.BytesIO(jpeg)).size for jpeg in picture_pdf.jpegs(WRITTEN)]
    assert sizes == [(20, 28), (28, 20)]


@pytest.mark.parametrize(
    "data",
    [
        # A viewer follows the cross-reference table: one that points elsewhere
        # would show the teacher another page than the model reads.
        WRITTEN.replace(b"0000000141 00000 n", b"0000001303 00000 n"),
        WRITTEN + b"\n4 0 obj\n<< >>\nendobj\n",
        WRITTEN.replace(b"/Count 2", b"/Count 1"),
        WRITTEN[:-10],
        b"%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n",
        b"",
    ],
    ids=["xref", "appended", "count", "cut", "other", "empty"],
)
def test_any_other_pdf_is_refused(data):
    assert data != WRITTEN
    with pytest.raises(ValueError):
        picture_pdf.jpegs(data)
