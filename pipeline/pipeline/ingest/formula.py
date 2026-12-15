"""Best-effort search text for PDF picture formulas, scoped to one ingest."""

from __future__ import annotations

import asyncio
import hashlib
import logging
import math
import re
from collections import defaultdict
from dataclasses import dataclass
from pathlib import Path

import httpx

from . import decode

log = logging.getLogger("capy.ingest.formula")
VERSION = "rapid-latex-0.0.9-v1"
# Leave time for embedding and publishing even if the shared service is saturated.
DOCUMENT_SECONDS = 120
IN_FLIGHT = 4


def _candidate(block: dict) -> bool:
    page = block.get("page_idx")
    box = block.get("bbox")
    if not (
        type(page) is int
        and page >= 0
        and isinstance(box, list)
        and len(box) == 4
        and all(isinstance(n, (int, float)) and math.isfinite(n) for n in box)
        and box[0] < box[2]
        and box[1] < box[3]
    ):
        return False
    if block.get("type") == "equation":
        return bool(block.get("_picture")) and block.get("text") in ("", "[formula]")
    return (
        block.get("type") == "image"
        and block.get("_native_type") == "image"
        and box[3] - box[1] <= 50
        and not any(
            block.get(k)
            for k in ("image_caption", "image_footnote", "figure_labels", "text")
        )
    )


def _reading(value: str) -> str:
    # A degenerate decode can fill its token limit with repeated operators.
    if (
        len(value) > 512
        or not value.isprintable()
        or re.search(r"(.{1,24})\1{5}", value)
    ):
        return ""
    return " ".join(value.split())


async def _read(client: httpx.AsyncClient, png: bytes) -> str:
    while True:
        response = await client.post(
            "/read", content=png, headers={"Content-Type": "image/png"}
        )
        if response.status_code != 429:
            response.raise_for_status()
            return _reading(response.json()["latex"])
        # One shared pool. Keep this crop at the client until a slot opens.
        await asyncio.sleep(0.2)


@dataclass
class FormulaOCR:
    socket: str
    incomplete: bool = False

    async def _read_batch(
        self,
        client: httpx.AsyncClient,
        pending: dict[bytes, bytes],
        readings: dict[bytes, str],
    ) -> None:
        # Keep a free slot working while a neighboring matrix takes longer.
        queue = iter(pending.items())

        async def consume():
            for digest, png in queue:
                try:
                    readings[digest] = await _read(client, png)
                except httpx.HTTPStatusError as exc:
                    # A crop the model rejects has no reading; only an outage
                    # makes the result incomplete (Epo 2026-12-15).
                    if exc.response.status_code != 422:
                        raise
                    readings[digest] = ""

        async with asyncio.TaskGroup() as tasks:
            for _ in range(min(IN_FLIGHT, len(pending))):
                tasks.create_task(consume())

    async def enrich(self, blocks: list[dict], pdf: Path) -> None:
        """Keep all native blocks on a failed read. Attach estimates in reading order."""
        candidates = [b for b in blocks if _candidate(b)]
        if not candidates:
            return
        # Duplicate pictures can be legitimate math. Only suppress exact repeats
        # at the same header/footer position on different pages.
        margins: dict[tuple, set[int]] = defaultdict(set)
        placements = []
        readings: dict[bytes, str] = {}
        try:
            transport = httpx.AsyncHTTPTransport(uds=self.socket)
            async with (
                asyncio.timeout(DOCUMENT_SECONDS),
                httpx.AsyncClient(
                    base_url="http://formula", transport=transport, timeout=15
                ) as client,
            ):
                for start in range(0, len(candidates), decode.FORMULA_BATCH):
                    batch = candidates[start : start + decode.FORMULA_BATCH]
                    try:
                        crops = await asyncio.to_thread(
                            decode.formula_crops, pdf, batch
                        )
                    except decode.DecodeFailed:
                        # A batch the sandbox cannot render has no readings;
                        # the next batch still runs.
                        log.warning("formula OCR skipped a batch it could not render")
                        continue
                    pending = {}
                    for block, png in zip(batch, crops, strict=True):
                        if not png:
                            continue
                        digest = hashlib.sha256(png).digest()
                        box = block["bbox"]
                        key = None
                        if box[1] > 900 or box[3] < 100:
                            key = (digest, *map(round, box))
                            margins[key].add(block["page_idx"])
                        placements.append((block, digest, key))
                        if digest not in readings:
                            pending[digest] = png
                    await self._read_batch(client, pending, readings)
        except (ExceptionGroup, TimeoutError, OSError) as exc:
            # Leave results from completed requests available on timeout.
            self.incomplete = True
            failure = exc.exceptions[0] if isinstance(exc, ExceptionGroup) else exc
            log.warning("formula OCR stopped (%s)", type(failure).__name__)

        count = 0
        for block, digest, key in placements:
            text = readings.get(digest)
            if not text or (key and len(margins[key]) > 1):
                continue
            # An inline marker may already be inside a paragraph. The picture
            # block still carries the exact rectangle, so retain it for citations.
            marker = (
                ""
                if block.get("_picture") == "inline" and not block.get("text")
                else "[formula] "
            )
            block.update(type="equation", text=f"{marker}[OCR estimate] {text}")
            count += 1
        log.info(
            "formula OCR candidates=%d unique=%d placed=%d incomplete=%s",
            len(candidates),
            len(readings),
            count,
            self.incomplete,
        )
