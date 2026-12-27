"""The PDF pages a chat turn looks at, drawn in the user's browser.

capture_page sends a ``page_request`` event down the turn's stream; the browser
draws the page and posts it to Go, which checks the JPEG's size from its header
and hands it on (``/chat/page``). It goes to the model as it came: nothing here
decodes it. A browser that can't draw the page says so and the call is refused;
with no browser on the turn it is refused after ``WAIT_S``, and the turn's next ones
after ``AGAIN_S`` until a page comes. The turn goes on.
"""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from typing import Any

from . import capture, events

# An ordinary page takes under a second; a slow connection first downloads the PDF.
WAIT_S = 20.0
AGAIN_S = 5.0

# A drawn page's JPEG and its size, or None from a browser that couldn't draw it.
Drawn = tuple[bytes, tuple[int, int]] | None


class BrowserPages:
    """One turn's page requests. ``send`` puts an event on the turn's stream at
    once, while its tool runs; ``left`` is set when the turn's user stops it or
    Go hangs up, which ends every wait."""

    def __init__(
        self, send: Callable[[dict[str, Any]], None], left: asyncio.Event
    ) -> None:
        self._send = send
        self._left = left
        self._waiting: dict[str, asyncio.Future[Drawn]] = {}
        self._unanswered = False

    async def draw(
        self,
        call_id: str,
        file_id: str,
        page: int,
        bbox: list[float] | None,
        edge: int,
    ) -> tuple[bytes, tuple[int, int]]:
        answer: asyncio.Future[Drawn] = asyncio.get_running_loop().create_future()
        left = asyncio.ensure_future(self._left.wait())
        self._waiting[call_id] = answer
        try:
            self._send(events.page_request(call_id, file_id, page, bbox, edge))
            await asyncio.wait(
                {answer, left},
                timeout=AGAIN_S if self._unanswered else WAIT_S,
                return_when=asyncio.FIRST_COMPLETED,
            )
            self._unanswered = not answer.done()
        finally:
            left.cancel()
            del self._waiting[call_id]
        drawn = answer.result() if answer.done() else None
        # A larger picture than asked for would cost more than a page does.
        if drawn is None or max(drawn[1]) > edge:
            raise capture.CaptureUnavailable(capture.NOT_DRAWN, "unavailable_target")
        return drawn

    def answer(self, call_id: str, drawn: Drawn) -> bool:
        """Give a waiting call its page. The first browser's answer counts."""
        waiting = self._waiting.get(call_id)
        if waiting is None or waiting.done():
            return False
        waiting.set_result(drawn)
        return True
