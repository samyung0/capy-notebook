"""PDF formula enrichment, sandbox rendering and the host-wide service limits."""

import asyncio
import importlib.util
import json
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import httpx
import pymupdf
import pytest

from pipeline.ingest import decode, formula, worker
from pipeline.ingest.plan import DOCUMENT_PARSE, ProcessingPlan

BOX = [110, 220, 350, 255]


def image(page=0, **kwargs):
    return {
        "type": "image",
        "_native_type": "image",
        "page_idx": page,
        "bbox": BOX,
        **kwargs,
    }


def test_only_pdfs_change_donor_generation(monkeypatch):
    pdf = ProcessingPlan(2, "pdf", DOCUMENT_PARSE, "fast", "none", False, (), ())
    office = ProcessingPlan(2, "docx", DOCUMENT_PARSE, "fast", "none", True, (), ())
    monkeypatch.setattr(worker.cfg, "formula_socket", "")
    old = worker._pipeline_identity(pdf)
    monkeypatch.setattr(worker.cfg, "formula_socket", "/ocr.sock")
    assert worker._pipeline_identity(pdf) == old + ":" + formula.VERSION
    assert worker._pipeline_identity(office) == old


@pytest.mark.asyncio
async def test_repaired_pdf_to_search_with_source_coordinates(monkeypatch, tmp_path):
    # The parser repaired the PDF. Only that file has this expression.
    with pymupdf.open() as document:
        page = document.new_page(width=600, height=800)
        page.insert_text((75, 194), "x + y = 7", fontsize=15)
        document.save(tmp_path / "parsed.pdf")
    blocks = [
        image(),
        image(type="equation", _picture="display", text="[formula]"),
        image(image_caption=["Figure 1"]),
    ]

    def extract(artifact, destination, **kwargs):
        (destination / "parsed.pdf").write_bytes((tmp_path / "parsed.pdf").read_bytes())
        (destination / "refinement.json").write_text(json.dumps({"furniture": []}))
        return blocks

    # Exercise rendering in-process off Linux, where the deployment sandbox
    # isn't available. On Linux use the actual sandbox and its answer checks.
    if not decode.capy_sandbox.LINUX:

        def local(mode, pdf, *, source, data):
            assert pdf == source and pdf.name == "parsed.pdf"
            return {"formulas": decode._formulas, "evidence": decode._evidence}[mode](
                str(pdf), json.loads(data)
            )

        monkeypatch.setattr(decode, "_decode", local)
    monkeypatch.setattr(worker.parser_client, "extract_artifact", extract)
    monkeypatch.setattr(worker.progress, "publish", lambda *a, **kw: None)
    seen = []

    async def read(client, png):
        pix = pymupdf.Pixmap(png)
        assert pix.n == 3 and min(pix.samples) < 50
        seen.append(png)
        return "x+y=7"

    monkeypatch.setattr(formula, "_read", read)
    ocr = formula.FormulaOCR("/unused")
    chunks, unread, _ = await worker._chunks_for(
        payload={"parseArtifact": {}},
        name="book.pdf",
        processing_plan=ProcessingPlan(
            2, "pdf", DOCUMENT_PARSE, "fast", "none", False, (), ()
        ),
        local_path=str(tmp_path / "missing.pdf"),
        source_key="source",
        scope=worker.db.Scope("workspace"),
        file_id="file",
        source_sha256="a" * 64,
        formula_ocr=ocr,
    )
    assert not unread
    assert not ocr.incomplete
    assert len(seen) == 1
    assert blocks[0]["text"] == blocks[1]["text"] == "[formula] [OCR estimate] x+y=7"
    assert blocks[2]["type"] == "image"
    assert "x+y=7" in chunks[0].indexed_text()
    assert any(r.page == 1 and list(r.bbox) == BOX for r in chunks[0].regions)


@pytest.mark.asyncio
async def test_repeated_margin_art_and_captionless_math(monkeypatch):
    blocks = [image(i, bbox=[10, 8, 30, 18]) for i in [0, 1]] + [image(2)]
    monkeypatch.setattr(decode, "formula_crops", lambda pdf, b: [b"same"] * len(b))

    async def read(client, png):
        return "a=b"

    monkeypatch.setattr(formula, "_read", read)
    await formula.FormulaOCR("/unused").enrich(blocks, Path("test.pdf"))
    assert [b["type"] for b in blocks] == ["image", "image", "equation"]


@pytest.mark.asyncio
async def test_busy_reader_with_runaway_output():
    attempts = []

    def reply(request):
        attempts.append(request.content)
        if len(attempts) == 1:
            return httpx.Response(429)
        return httpx.Response(200, json={"latex": r"\alpha_{" * 10})

    async with httpx.AsyncClient(
        transport=httpx.MockTransport(reply), base_url="http://test"
    ) as client:
        assert await formula._read(client, b"png") == ""
    assert attempts == [b"png", b"png"]


@pytest.mark.asyncio
async def test_outage_leaves_native_content_and_marks_partial_result(
    monkeypatch, tmp_path
):
    blocks = [image(type="equation", _picture="display", text="[formula]")]
    monkeypatch.setattr(decode, "formula_crops", lambda pdf, b: [b"crop"])
    ocr = formula.FormulaOCR(str(tmp_path / "offline.sock"))
    await ocr.enrich(blocks, Path("test.pdf"))
    assert ocr.incomplete
    assert blocks[0]["text"] == "[formula]"


@pytest.mark.asyncio
async def test_rejected_crops_and_unrendered_batches_still_complete(monkeypatch):
    blocks = [image(page) for page in range(3)]
    monkeypatch.setattr(decode, "FORMULA_BATCH", 1)

    def crops(pdf, batch):
        if batch[0]["page_idx"] == 0:
            raise decode.DecodeFailed("past its memory")
        return [b"rejected" if batch[0]["page_idx"] == 1 else b"read"]

    async def read(client, png):
        if png == b"rejected":
            request = httpx.Request("POST", "http://formula/read")
            raise httpx.HTTPStatusError(
                "422", request=request, response=httpx.Response(422, request=request)
            )
        return "y=2"

    monkeypatch.setattr(decode, "formula_crops", crops)
    monkeypatch.setattr(formula, "_read", read)
    ocr = formula.FormulaOCR("/unused")
    await ocr.enrich(blocks, Path("test.pdf"))
    assert not ocr.incomplete
    assert [b["type"] for b in blocks] == ["image", "image", "equation"]
    assert blocks[2]["text"] == "[formula] [OCR estimate] y=2"


@pytest.mark.asyncio
async def test_service_enforces_admission_and_request_limits(monkeypatch):
    spec = importlib.util.spec_from_file_location(
        "formula_service", Path(__file__).resolve().parents[2] / "formula" / "app.py"
    )
    assert spec and spec.loader
    service = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(service)
    with ThreadPoolExecutor(1) as pool:
        service.app.state.pool = pool
        service.app.state.slots = asyncio.Semaphore(1)
        monkeypatch.setattr(service, "recognize", lambda png: "x=1")
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=service.app), base_url="http://test"
        ) as client:
            assert (await client.post("/read", content=b"png")).json() == {
                "latex": "x=1"
            }
            assert (
                await client.post("/read", content=b"x" * (service.MAX_BYTES + 1))
            ).status_code == 413
            service.app.state.slots = asyncio.Semaphore(0)
            assert (await client.post("/read", content=b"png")).status_code == 429
