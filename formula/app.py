"""Local formula recognition. One process pool shared by the ingest workers.

Only the ingest containers mount the socket directory. Workers submit one
bounded PNG per request. No PDFs, credentials, file IDs or shared crop cache.
"""

from __future__ import annotations

import asyncio
import io
import logging
import multiprocessing
import os
import signal
from concurrent.futures import ProcessPoolExecutor
from concurrent.futures.process import BrokenProcessPool
from contextlib import asynccontextmanager

from starlette.applications import Starlette
from starlette.requests import ClientDisconnect, Request
from starlette.responses import JSONResponse, Response
from starlette.routing import Route

log = logging.getLogger("capy.formula")
MAX_BYTES = 512 * 1024


def load():
    import cv2
    from rapid_latex_ocr import LaTeXOCR

    global reader
    cv2.setNumThreads(1)
    reader = LaTeXOCR(
        image_resizer_path="/opt/models/image_resizer.onnx",
        encoder_path="/opt/models/encoder.onnx",
        decoder_path="/opt/models/decoder.onnx",
        tokenizer_json="/opt/models/tokenizer.json",
    )
    reader.encoder_decoder.max_seq_len = 128


def looks_like_math(rgb):
    """Reject colorful graphics, solid badges, blank and single-component images."""
    import cv2

    h, w = rgb.shape[:2]
    scale = min(1, 64 / h, 512 / w)
    if scale < 1:
        rgb = cv2.resize(
            rgb,
            (max(1, round(w * scale)), max(1, round(h * scale))),
            interpolation=cv2.INTER_AREA,
        )
    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
    ink = (gray < 150).astype("uint8")
    if ink.mean() < 0.003 or (gray < 200).mean() > 0.45:
        return False
    saturated = cv2.cvtColor(rgb, cv2.COLOR_RGB2HSV)[:, :, 1] > 60
    if saturated[gray < 235].mean() > 0.35:
        return False
    _, _, stats, _ = cv2.connectedComponentsWithStats(ink, connectivity=8)
    areas = stats[1:, cv2.CC_STAT_AREA]
    return bool((areas >= 3).sum() >= 2 and areas.max() < 0.9 * ink.sum())


def recognize(data: bytes) -> str:
    import numpy as np
    from PIL import Image

    with Image.open(io.BytesIO(data), formats=["PNG"]) as image:
        if image.width > 2048 or image.height > 256 or image.mode != "RGB":
            return ""
        rgb = np.asarray(image)
    if not looks_like_math(rgb):
        return ""
    latex, _ = reader(rgb)
    return latex


@asynccontextmanager
async def lifespan(app: Starlette):
    workers = int(os.environ["FORMULA_WORKERS"])
    depth = int(os.environ["FORMULA_QUEUE_DEPTH"])
    if not 1 <= workers <= depth:
        raise ValueError("expected 1 <= FORMULA_WORKERS <= FORMULA_QUEUE_DEPTH")
    app.state.slots = asyncio.Semaphore(depth)
    with ProcessPoolExecutor(
        max_workers=workers,
        initializer=load,
        mp_context=multiprocessing.get_context("spawn"),
    ) as pool:
        app.state.pool = pool
        loop = asyncio.get_running_loop()
        await asyncio.gather(
            *(loop.run_in_executor(pool, os.getpid) for _ in range(workers))
        )
        yield


async def read(request: Request):
    slots = request.app.state.slots
    if slots.locked():
        return Response(status_code=429)
    async with slots:
        data = bytearray()
        try:
            async with asyncio.timeout(5):
                async for chunk in request.stream():
                    if len(data) + len(chunk) > MAX_BYTES:
                        return Response(status_code=413)
                    data.extend(chunk)
        except (ClientDisconnect, TimeoutError):
            return Response(status_code=408)
        if not data:
            return Response(status_code=400)
        try:
            loop = asyncio.get_running_loop()
            result = await loop.run_in_executor(
                request.app.state.pool, recognize, bytes(data)
            )
        except BrokenProcessPool:
            # A dead ONNX process poisons the executor. Let Docker restart it.
            log.error("formula pool lost a worker")
            os.kill(os.getpid(), signal.SIGTERM)
            return Response(status_code=503)
        except Exception as exc:  # noqa: BLE001 - never log decoder input or traceback
            log.warning("formula recognition failed (%s)", type(exc).__name__)
            return Response(status_code=422)
        return JSONResponse({"latex": result})


async def health(request: Request):
    return Response(status_code=204)


app = Starlette(
    lifespan=lifespan,
    routes=[Route("/read", read, methods=["POST"]), Route("/healthz", health)],
)
