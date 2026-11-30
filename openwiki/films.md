# Films

A film is a ManimGX scene (https://github.com/academa-labs/manimgx, Manim CE's
API) that the user rendered on their own computer and uploaded as a `.cmv`
file. Capy runs no scene code anywhere: the user runs the exporter, the server
checks the file's structure, and the browser plays it (Epo 2026-11-26). Files
written for ManimGL (`from manimlib import *`) don't run on ManimGX; a ManimGL
exporter is queued in `todo-queue.md`.

## The pieces

| Piece | Where | Does |
| --- | --- | --- |
| Exporter | `cmv-manimgx` in https://github.com/samyung0/cmv-manim (`manimgx/`, Python 3.13, MIT) | Runs a scene with ManimGX 0.1.1, writes both forms and keeps the smaller; `cmv-manimgx validate` runs the server's check. Published on its own (Epo 2026-11-27); a ManimGL exporter will join it. |
| Check | `server/internal/cmvfile` | Header (with live objects, below), chunk index and video framing only; under a millisecond on a 2.6 MB film. Mirrors `cmv.validate` in the exporter. |
| Upload | `sourceupload` kind `film` (`.cmv`), `checkSourceBytes` | A refused film is a 400 `invalid_film` with the reason. Stored only: no ingest job, ready at once, counted in quota like any file. Drive imports refuse a film (`unsupported_file`): the import worker runs no film check. |
| Viewer | `src/features/films` (`FilmView`, from `FileViewer`) | A worker reads the film; video films play in `<video>`, drawn films on ManimGX's player, both under Capy's own controls (`FilmPlayer`, below). |
| Engine | `public/vendor/manimgx/0.1.1-capy.4/`, loaded by `public/films/engine-frame.html` | ManimGX's web player (wasm-bindgen JS, 2.0 MB WebAssembly), without the 24 fonts its own controls are set in (7 MB; Capy hides those controls and a film's text comes as paths, so the engine is given none and sets no words while its face is hidden), built from Capy's fork https://github.com/samyung0/manimgx, branch `capy/interactive`: 0.1.1 plus fixes to its GPU memory (it destroys the buffers and textures it replaces or evicts, keeps uploaded images instead of uploading them again each frame and counts them in its budget, grows its buffers by half and moves them on the GPU; `bench/manim/reports/2026-11-27-manimgx-memory.md`), and what Capy's controls need: its face hidden, tagged objects picked, posed, spun and turned (about a pivot, with followers), a 3D view orbited and zoomed, stops shown, scene ↔ canvas mapping, a rate, the Paper theme, a hold at a slide's end, sound started by the page's own Play, and live paths (`livePath`, `liveHide`) (`engine.ts` types each call). (`THIRD-PARTY-NOTICES.md`; earlier builds are in git history). Each drawn film loads its own copy in a hidden same-origin frame (`loadEngine`), removed with the film: the engine keeps one GPU device and a WebAssembly heap that only grows for its realm's life, so a page-wide engine kept 1.7 GB of GPU memory after every film had gone. |

## In notes and on the canvas

Epo 2026-11-27. A note holds a film as a void `film` block `{id, fileId}`
(Upload media's and the slash menu's Manim film, picked from the workspace's
films); a workspace canvas as a film card (Misc › From the workspace › Film).
Both are live links to the file, not copies, and play it in place
(`FilmEmbed`: `FilmView` `embedded` at the column's width, `contain` inside a
card; the file viewer gives it as much of the pane as its proportions allow,
Epo 2026-11-29), loaded only while on screen and let
go 3 s after leaving it (a drawn film's player holds hundreds of MB); scrolled
back, it opens where it was, paused (`resumeAt` in `FilmView`). The
reader's own access decides: a film they can't read, or one in the Trash,
says "This film can't be shown" and comes back when restored. Share pages
always say so, as they serve standalone notes and a standalone file has no
share link. A workspace clone points the note's films at the copied files and
drops one whose file wasn't copied (`materialdoc.RewriteFilmFileIDs`); a single
note's clone keeps the link. The agent writes no film. Details:
[plate-editor](frontend/plate-editor.md#picking-an-existing-quiz-set-or-film).

## On slides

Epo 2026-11-30 (plan and mocks: `todo-pptx-films.md`,
`artifacts/2026-11-30-pptx-film-mocks.html`). A PowerPoint slide holds a film
as a plain picture whose click link (`a:hlinkClick`) is the film's address in
Capy, `/files/<id>` or `/workspaces/<id>?file=<id>` on the page's own origin
(`filmLinkFileId` in `filmLink.ts`). Outside Capy it stays the still with a
link that opens the film in Capy. BetterOffice reads, keeps and writes the
link and reports a click on a linked picture; Capy decides it is a film.

- Nothing loads until a click: a slide's linked pictures cost no reads.
- It plays in place (Epo, "in place A"): `SlideFilm` puts `FilmView` over
  the picture's box in `PptxView`, its compact bar over the film's bottom and
  a × (`FilmPlayer` fit `overlay`); a box narrower than 320px opens larger
  over the slide view. The file is read with the reader's access, as a
  note's film. Escape (typed on the film or the page, not in a box), the ×,
  a press outside it, a click, scroll, zoom or key in the frame
  (`slideFilmReporter`), and a change of the stage's size close it; one at a
  time. The film's own Full screen is not a size change: Escape steps back
  out of it first. Its menus open inside the stage (`MenuPortalContext`;
  any menu opens inside the element holding full screen).
- Only the slide's own plain pictures play: not a layout's or master's, and
  not rotated, flipped, cropped, tiled, masked or recoloured
  (`playsFilm`, asked by View's canvas and by BetterOffice's
  `linkedPictureAction` in the editor and the show; other linked pictures
  stay pictures). In edit mode a click selects; Ctrl/Cmd-click or the
  picture's Play film item plays. In the show a click plays it without
  advancing the slide, and the press that closes it doesn't advance either; Capy holds the show's full screen so the film can
  draw over it, and in Chromium Escape closes the film and leaves the show
  on (Keyboard Lock). The presenter window shows the still.
- Insert › Manim film (edit mode, `SlideFilmPicker`): the workspace's films,
  then the one picked in its own player, opened on its first frame (Epo:
  a last frame is likelier blank than a first); Insert takes the frame shown as a
  JPEG of at most 1920px with a play circle drawn in (`captureStill`), placed
  linked to `/files/<id>` through the editor's own picture insert (its
  `prepareImage` shrink and refusals). A drawn film needs WebGPU to be shown
  and captured.
- A cloned deck keeps its links to the original workspace's films.

## The file

The exporter's `manimgx/src/cmv_manimgx/cmv.py` describes the format. In short:
`CMV0`, the header (JSON: `cmv` 1, `form`, size, fps, frames, chunks, tracks;
a drawn film also its quantization steps, `engine` {`manimgx`, version,
take 1} and, with tagged objects, `objects`; either form may have `slides`, its sections if it has several, and
`captions`, both [start, end, text] rows; a video film may have `sound`),
an index of one-second chunks, then the chunks, then a video film's sound
(AAC in ADTS frames, where `sound` {offset, bytes} says). A chunk holds a
zstd draw part (drawn films) and a video part (H.264 Annex-B segments, each
led by a keyframe). A drawn film's STOP op (15; take op 16) is a frame
outside its time: the frame a section ended on, drawn again with a values
object at one of its stops. The server's check (`server/internal/cmvfile`)
refuses slides that end before they start or overlap, and a sound that isn't
whole ADTS frames end to end.

- **Video film**: every frame as H.264. The worker moves the units into an
  MP4 (`mp4.ts`, no decoding), its sound (ADTS frames without their
  headers) into a second track whose edit list skips the encoder's 1024
  priming samples, for a `<video>` under Capy's controls.
- **Drawn film**: what the engine was asked to draw. The worker decodes each
  chunk (`cmv.ts`, surfaces refined as ManimGX does in `surface.ts`) and writes
  it as ManimGX take messages (`take.ts`), which the player is fed a chunk at
  a time and draws with WebGPU, its own controls hidden (`face(false)`). An
  image track (an image of 65,536 px or more that changes every frame) is
  decoded with WebCodecs in the worker. Without WebGPU the viewer says so.

## The controls

Epo 2026-11-28 (option D of `artifacts/2026-11-27-film-controls-mocks.html`,
like a course player such as iSpring's). `FilmPlayer` draws the same controls
under a drawn film and a video film (`control.ts` makes both a
`FilmControl`): a thin progress line with a knob, then play, speed, full
screen and ⋮ on the left. A film with sections (two or more) plays as slides:
the line covers the current slide, the film stops at each slide's end with
Next ringed (a drawn film on the slide's own last frame, the engine's
`holdAt`; a video film where the page pauses it), Play at the last slide's
end starts again from the first, the right side has the slide count, back and Next, and the
slides are listed beside the film when the player is 860 px or wider
(hideable), else in a "2/4" menu. A film without sections shows its time
instead. Space or k plays and pauses; the arrows step slides, or 5 s.
Clicking the film plays or pauses. Below 520 px the bar tightens and full
screen moves into ⋮. Bar buttons are borderless with a hover fill (Epo's
sign-off against the bordered-button rule, for the film bar only); Next stays
filled, an arrow without its word, and full screen's icon is a size smaller than
the others (Epo 2026-11-30).

Slides and captions come from the header, for both forms. Captions are off
until ⋮ › Captions turns them on; the page draws them over the film. A drawn
film also has ⋮ › Theme, Film or Paper (the engine turns every drawn
colour's lightness over, keeping hues, before lighting; images and lit
surfaces keep their own shading).

### Grabbing tagged objects

A scene's author tags what its viewer may hold with the exporter's
`interactive(mob, move=, rotate=, scale=, label=, …)`; each record carries its
object's id (the top 16 bits of its flags, the take's OWNERS op), and the
engine picks, outlines and poses them (Capy's fork, below). On a drawn film
(`DrawnPlayer`): a drag moves a tagged object, Shift-drag (or a drag on one
that only turns) turns it, the wheel scales it; on a 3D view a drag on empty
film orbits the camera, the wheel zooms, and a tagged object spins like a
trackball (flicked, it keeps turning and slows down), and X, Y and Z at the
film's top right turn it a quarter about that world axis. A 3D scene seen
straight from above (a slide of flat shapes) is held as a 2D film is. What
else `interactive` may say, kept by the page in the scene's units
(`toScene`/`toCanvas`): `along=` a curve the object only moves along,
`within=` a rectangle it stays inside, `snap=` a grid step, `step=` degrees
it turns in, `pivot=` the point it turns about, `followers=` objects that
move with it (a label), `target=` and `tolerance=` where its viewer is asked
to put it (the label and Check under the bar, then Correct or how far off),
and `values=` with `handle=` for something that depends on a value (the
exporter draws the section's last frame once per value; dragging the handle
shows the nearest one). On a phone two fingers pinch a held object to
scale it and turn it, or zoom a 3D view; a finger on a film with something to
hold (or a 3D view) is the film's, on any other it scrolls the page. From the
keyboard, Tab on a stopped film picks each tagged object in turn (outlined,
its label read out) and leaves the film past the last; arrows move it,
Shift-arrows turn it, + and − scale it, a 3D object's arrows spin it and X, Y,
Z turn it, a values object's arrows step its stops, Escape lets go. Grabbing
pauses the film; playing, a seek, Next or Reset (a chip
at the film's top right once anything moved) puts everything back. While
the film is stopped and untouched, each tagged object has a faint, slow halo
(Epo picked cue G2 and asked for it quiet, `artifacts/2026-11-28-film-grab-
mocks.html`); there is no label on the film (Epo 2026-11-28: it overlapped
other things).

## Live objects

A drawn film may hold values its viewer sets and objects drawn again from
them, without the scene: the header's `sliders` and `live` (format v1,
2026-11-29, shared by the exporter's `slider()`/`live()`, Capy's fork of the
engine and Capy; Epo approved building it). v1 is 2D: a point, a graph
y = f(x), a parametric curve, the area under a graph and Riemann rectangles.

- **`sliders`**, at most 8: `name` (`^[a-z][a-z0-9_]{0,15}$`, not `x`, `y`,
  `t`, `pi`, `e` or a function), `label` (at most 40 characters), `min` <
  `max`, `value` in between (where the film stops for it, so its own drawing
  is every live object at `value`), `digits` 0–6, and optionally `section`,
  the slide it is shown on (an index into `slides`; a film without slides
  has none).
- **`live`**, at most 64: `object` (one of the ids in the header's
  `objects`, the film's tagged objects), `part` (which of its records,
  default 0; an (object, part) at most once), optionally `hide` (up to 1,000
  other parts of the object, unique, that Capy hides with `liveHide` while
  the live path shows: a Riemann group's other rectangles, as the path draws
  them all), `map` (`[ax, bx, cx, ay, by, cy]`: math → scene units) and a `kind`:
  `point` (`at`: two trees in the sliders), `graph` and `area` (`y` in x,
  an `x` range, `samples` 2–10,000), `curve` (`xy` in t, a `t` range,
  `samples`) or `riemann` (`n` in the sliders, floored and kept to 1–1,000;
  `rule` left, right or mid; `y` in x; an `x` range).
- **Trees** are a number, a name (the kind's own variable, a slider, `pi`,
  `e`) or `[op, ...args]`: `+` and `*` take two or more, `-`, `/`, `^` two,
  `neg` one, and the functions are the graph rows' (`graph/calls.ts`: sin …
  tanh, exp, ln, log base 10, sqrt, abs, floor, ceil, pow, min, max) plus
  `sign` and `atan2`, one or two arguments as each takes (not the rows'
  `root`, `cot`, `sec`, `csc`). At most 512 nodes (every array, number and
  name) and 32 deep (a lone leaf is 1 deep), and `sliders` and `live` together at most 32 KiB as compact JSON.
  Fields a kind doesn't read are let be.

The header's `objects` (`[{id, label, move, rotate, scale, …}]`, as the
exporter's notes list them) gives the ids a live object may name; a film
without it (a video film) may have no live ones. The server refuses a film that breaks any rule (`cmvfile/live.go`, an
`*Invalid`); Capy's reader fails it (`checkLive` in `films/live.ts`). Both read
`server/internal/cmvfile/testdata/live-vectors.json` (objects 1–9, three
slides), one vector per line (Biome leaves the file alone), so the two agree.

`liveBuilder(object, sliders)` compiles an object's trees into closures over
a slot array (slot 0 the kind's own variable, then each slider's value: no
`eval` or `new Function`, which Capy's CSPs refuse) and gives, for the
sliders' values, a point's scene position or the cubics the engine's
`livePath` takes: a graph or curve bends through its samples as
`curvePieces` does (Catmull-Rom), broken into subpaths where a sample has
no value (not finite); an area closes each run along y = 0; a rectangle is
four straight cubics. Null is no value (a point or `n` not finite), where
the page keeps what it drew. A 2,000-sample graph builds in about 0.1 ms on
the Mac (10,000 samples 0.5 ms), allocating only the two arrays it returns.

On the page (Epo 2026-11-29 picked B of `artifacts/2026-11-29-film-slider-mocks.html`):
once the film has stopped at the end of a slide (or of a film without
slides), that slide's sliders show in a dark panel over the film's
bottom-left corner, one row each (label, range, value at `digits`), with a
chevron that folds it to a "Show sliders" button; on a narrow film (a phone)
it starts folded, and it scrolls past the film's height. A slider without a
`section` shows on the last slide, the one frame its `value` describes.
Captions move to the top while it shows. A value is kept at its `digits`
(what shows is what is drawn); arrows step a hundredth of the range, Page
keys a tenth, Home and End its ends. Dragging one (`DrawnPlayer.slide`)
pauses the film and, on the next frame (input comes faster than frames),
draws again every live object that reads a moved slider: a point is posed by
the difference between its place at the value and at the film's own, any
other kind's part gets its new path (`livePath`) and, the first time it is
drawn, its `hide` parts are hidden. A sample past 100 scene units has no
value (far off the frame, kept inside the GPU's floats), and a graph that
leaps more than a frame's height (8 units) between samples breaks there, so
an asymptote isn't drawn across; a Riemann rectangle is kept to 100 units. A
resting film shows no panel; a click on its picture wakes it where it was,
stopped. Play, a seek,
Next or Reset lets go (the engine's `reset()` drops live paths and hides), so
the film's own drawing shows again; a film with a slider set never rests.
The mock workspace (Biology 101) has three: "Slide a (live).cmv", the
exporter's demo (a graph, the area under it, Riemann rectangles, a point and
a curve on one slider); "Live sliders, every kind.cmv", a slide per kind and
per known limit (two sliders on one graph; a moving asymptote, broken, not
drawn across; a gradient Riemann sum of up to 200 rectangles, which turns its
first rectangle's colour once moved, as a live path takes one record's paint;
the film's own "b = 0.50", which doesn't follow the slider, the panel showing
the value; a live area over a draggable dot, which takes the press as the
engine picks the topmost tagged object; whole-number curves on two sliders);
and "Live slider, no slides.cmv", whose slider shows at the film's end. Their
scenes are in `bench/manim/fixtures/live/`.

## The take writer

The player keeps every array it is sent (coded, outside WebAssembly memory)
and decodes a chain of differences when a frame needs it. The writer codes an
array against the one it replaces where the film did, compresses with zstd
level 1 (`@bokuweb/zstd-wasm`), and cuts chains at 4 versions: on the menger
example that made seeks ten times faster and the worst draw a third, for a
20 MB take instead of 13 (`take.ts`). Takes the writer makes draw pixel for
pixel as the Python decoder's do (`bench/manim/scripts/check.py`, derivative
and menger).

## Limits

The check refuses a film (or image track) past 1080p either way round (long
side 1920, short side 1080) or 60 fps (Epo 2026-11-27), and one past 16 tracks, a 64 KiB header
or a chunk whose draw part inflates past 64 MiB (`cmvfile` and `cmv.py`, the
same numbers). Per-file size caps are the plan's, as for any upload (10 MiB
Free, 30 MiB Pro; Epo 2026-11-27). A drawn film takes about 5 to 7.5 times its
size in the page while it plays, so a 30 MiB one may need 150 to 230 MB: kept,
as a tab already spends more on the editor or a video site.

A note with eight films (five drawn, three video), each played in turn, peaks
near 3 GB in Chrome on the Mac; once they have all scrolled away and the page
has collected, 1.2 GB is left against 0.76 GB with no films, where the
page-wide engine left 3.0 GB (`bench/manim/reports/
2026-11-27-note-films-memory.md`). The peak is the films themselves: Menger
slice, a 2.5 MB drawn film, takes about 1.5 GB of GPU memory on its own while
it plays, inside ManimGX's engine.

Two limits on Capy's side (`bench/manim/reports/2026-11-27-manimgx-memory.md`):
a drawn film's canvas never draws more pixels than the film was exported at
(its render targets cost about 90 bytes a pixel, so a full-screen Retina
canvas would hold about 600 MB for a picture no sharper than the export), and
a drawn film paused and untouched for 60 s rests: its player and engine go,
its last picture stays, and a click on it, or any of its controls, wakes it
where it was, at its speed and theme (`DrawnPlayer` `onRest`, `FilmView`).
Any use of the film (keys, X/Y/Z, seeking, the theme) counts as a touch, and
a film whose viewer has moved something never rests, so waking never loses
their arrangement. Its take stays
in the page meanwhile (tens of MB), so waking converts nothing again.

Measurements, both forms on 48 examples and 68 real scenes, and playback cost:
`bench/manim/reports/2026-11-26-cmv-playback.md`.
