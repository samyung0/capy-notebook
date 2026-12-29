# The burst of messages one user needs, 2026-12-29

What the [2026-10-18 report](2026-10-18-update-rates.md) left out of the
update allowance's burst (`COLLABORATION_UPDATE_BURST`, 10,000 messages, then
200 a second): drawing on a canvas, reconnecting with several documents open,
and edits made offline. Epo picked 1,000 from it (2026-12-29, "maybe 1k for
now, esp office editing is off").

"Burst needed" is the smallest burst that lets every message (updates and
presence) go at once while 200 a second refill it.

## Short version

- **Drawing needs almost none.** Handwriting, a long stroke, erasing, undo and
  dragging 200 shapes send at most 43 updates in any second.
- **A held arrow key needed thousands and now needs 1.** Each press sent one
  update per selected shape: 200 shapes and 30 presses (half a second of
  holding the key) were 6,000 updates and needed a burst of 4,448. Since the
  same day's change (vendor/blocksuite local change 101) a nudge is held like a
  drag and sent once, 200 ms after the key is let go: 1 update of 5.7 KB.
- **Pasting or deleting shapes sends two updates per shape** and needs a burst
  of about 1.5 per shape (270 to 310 for 200 shapes).
- **A reconnect sends 4 messages per document**: JOIN, step 1, presence and
  the reply to the room's step 1. 1,000 edits made offline are in that one
  reply. A user's join limit (240 at once) keeps it under 960.
- **A DOCX paste still needs the most for one action**: 4,999 updates for
  2,500 lines (October's figure). Office files are view-only today.

## Results

| Scenario | Updates | Seconds | Max 1 s | Presence max 1 s | Burst needed |
| --- | ---: | ---: | ---: | ---: | ---: |
| Handwriting, 40 short strokes | 120 | 8.7 | 15 | 19 | 2 |
| One long stroke, 600 points | 59 | 10 | 8 | 20 | 3 |
| Erasing across 40 strokes | 40 | 2 | 20 | 21 | 20 |
| Undo held 66/s | 43 | 0.6 | 43 | 0 | 2 |
| Arrow key held for 30 presses, 200 shapes | 1 | – | 1 | 0 | 1 |
| The same before the change | 6,000 | 7.8 | 860 | 0 | 4,448 |
| Arrow key tapped 10 times, 3 a second, 200 shapes | 10 | 5.4 | 2 | 0 | 1 |
| Dragging 200 shapes | 1 | – | 1 | 18 | 1 |
| Pasting 200 shapes | 400 | 0.7 | 400 | 0 | 269 |
| Select all, Delete (200 shapes) | 400 | 0.4 | 400 | 0 | 311 |
| Undo over all of it | 5 | 0.6 | 5 | 1 | 1 |
| Reconnect, per document | 4 | – | – | – | 4 |

## What a lower burst would do

A tab paces itself under the burst, so an action past it is sent later, not
refused: nothing is lost. The wait for the last message, from the figures
above at 200 a second:

| Action | Burst 1,000 | 2,000 | 5,000 | 10,000 |
| --- | ---: | ---: | ---: | ---: |
| Arrow key held, 200 shapes, 30 presses | 0 | 0 | 0 | 0 |
| The same before the change | 17 s | 12 s | 0 | 0 |
| Pasting 200 shapes | 0 | 0 | 0 | 0 |
| DOCX paste of 2,500 lines | 19 s | 14 s | 0 | 0 |
| Reconnecting with 240 joins | 0 | 0 | 0 | 0 |

**Shipped: 1,000** (2,000 was suggested). It holds a full reconnect (960, the
last of it 0.3 s late) and a paste or Delete of about 500 shapes; a larger one
waits, 2 updates a shape at 200 a second. No Office file can be edited today: before they can, a DOCX
paste and Replace All should each be one update, or the burst goes up
([office-files](../../../openwiki/frontend/office-files.md#before-files-are-editable-again)).

The tab (`src/features/collaboration/allowance.ts`) paces from 900, 100 under
the server. Pacing from the server's own number, a tab past its burst sends as
fast as the server refills, so any message arriving later than the ones behind
it goes over: in a simulation of 400 actions of 1,200 messages, 5 to 100 ms of
jitter put 99 to 100% of them in a timeout, and none from 900 even with the
first message 400 ms late.

## Setup and limits

- `pnpm bench:rates -g canvas`, the Vite dev server with MSW, the real canvas in
  headless Chromium on an Apple silicon Mac, nothing else running. Pointer
  moves every 8 ms. The record is [2026-12-29-mac/rates.jsonl](2026-12-29-mac/rates.jsonl);
  a second run with the arrow key's change is
  [rates-nudge.jsonl](2026-12-29-mac/rates-nudge.jsonl). The table's arrow rows
  marked as before come from the first, the other two from the second, and the
  rest from the first (the second is within 20 of each "burst needed").
- Before the change the page took 7.8 s to work through the 30 presses. A
  production build is faster, so the same keys arrived closer together and
  needed a burst nearer the full 6,000. Counts per action do not depend on
  speed.
- The reconnect was counted on the room provider with its test socket, not
  against a server.
- Several tabs at once were not run. A person edits in one at a time, so
  they add their reconnects and up to 20 presence messages a second for the
  tab in use.
- Not measured: what a burst costs the server, and planes, images and text
  typed on a canvas (text is one update per key, as in notes, by October's
  figures for notes).
