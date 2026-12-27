"""A paper's PDF of page pictures, read without a PDF engine.

The browser draws every page of a PDF handed in as a paper and stores the
drawings, each filling its page (src/features/files/pagesPdf.ts, `jpegPagesPdf`),
so the teacher and the model see the same pictures. The file has one exact
layout: it is read by writing it again from what it holds, and one that differs
by a byte is refused. tests/fixtures/picture_pages.pdf is what the browser writes.
"""

from __future__ import annotations

import re

_HEAD = b"%PDF-1.4\n%Capy page pictures\n"
_NUMBER = rb"(\d+(?:\.\d+)?)"
_PAGE = re.compile(
    rb"\d+ 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox \[0 0 "
    + _NUMBER
    + rb" "
    + _NUMBER
    + rb"\] /Resources << /XObject << /Im0 \d+ 0 R >> >> /Contents \d+ 0 R >>\nendobj\n"
    rb"\d+ 0 obj\n<< /Type /XObject /Subtype /Image /Width (\d+) /Height (\d+)"
    rb" /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length (\d+) >>\nstream\n"
)
_FIRST_PAGE = re.compile(rb"3 0 obj\n")

# A page's width and height as written, its picture's, and the picture.
_Page = tuple[bytes, bytes, bytes, bytes, bytes]


def _written(pages: list[_Page]) -> bytes:
    out = bytearray(_HEAD)
    offsets: list[int] = []

    def obj(body: bytes) -> None:
        offsets.append(len(out))
        out.extend(b"%d 0 obj\n%b\nendobj\n" % (len(offsets), body))

    obj(b"<< /Type /Catalog /Pages 2 0 R >>")
    kids = b" ".join(b"%d 0 R" % (3 + 3 * i) for i in range(len(pages)))
    obj(b"<< /Type /Pages /Kids [%b] /Count %d >>" % (kids, len(pages)))
    for i, (width, height, across, down, jpeg) in enumerate(pages):
        page = 3 + 3 * i
        obj(
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 %b %b] /Resources"
            b" << /XObject << /Im0 %d 0 R >> >> /Contents %d 0 R >>"
            % (width, height, page + 1, page + 2)
        )
        obj(
            b"<< /Type /XObject /Subtype /Image /Width %b /Height %b /ColorSpace"
            b" /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length %d >>\nstream\n%b\nendstream"
            % (across, down, len(jpeg), jpeg)
        )
        draw = b"q %b 0 0 %b 0 0 cm /Im0 Do Q" % (width, height)
        obj(b"<< /Length %d >>\nstream\n%b\nendstream" % (len(draw), draw))
    xref = len(out)
    count = len(offsets) + 1
    out.extend(b"xref\n0 %d\n0000000000 65535 f \n" % count)
    for offset in offsets:
        out.extend(b"%010d 00000 n \n" % offset)
    out.extend(
        b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (count, xref)
    )
    return bytes(out)


def jpegs(data: bytes) -> list[bytes]:
    """Each page's JPEG in order; ValueError when the file is anything else."""
    pages: list[_Page] = []
    first = _FIRST_PAGE.search(data, len(_HEAD), len(_HEAD) + 4096)
    at = first.start() if first else len(data)
    while page := _PAGE.match(data, at):
        width, height, across, down, length = page.groups()
        end = page.end() + int(length)
        pages.append((width, height, across, down, data[page.end() : end]))
        # Past the picture's end and the drawing object's fixed text.
        after = data.find(b"\nendstream\nendobj\n", end + len(b"\nendstream\nendobj\n"))
        if after < 0:
            break
        at = after + len(b"\nendstream\nendobj\n")
    if not pages or _written(pages) != data:
        raise ValueError("not a PDF of page pictures")
    return [page[4] for page in pages]
