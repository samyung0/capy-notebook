# Films on PowerPoint slides (plan, 2026-11-30)

Epo 2026-11-30: a PPTX opened in Capy plays a Capy film placed on a slide. The
marker is the slide picture's own click link to the film's Capy page; the
still picture is captured in the browser ("first frame", "client is also fine
(like the thumbnail pathway we have for office files)"). Reviewed by Fable 5.2
the same day; its findings are folded in below.

## What the file holds

A plain picture shape (`p:pic`) whose image is a still of the film and whose
click link (`p:cNvPr/a:hlinkClick`, an external relationship) is the film's
address in Capy, either form the app uses:

```
https://<capy host>/files/<file id>
https://<capy host>/workspaces/<workspace id>?file=<file id>
```

- Both routes exist behind sign-in (`/files/$fileId` and the workspace page,
  `src/router.ts`; `useOpenFilm` in `FilmEmbed.tsx` picks by the file's
  workspace). Capy writes the `/files/<id>` form.
- Outside Capy the link is the fallback: PowerPoint shows the still, and a
  click (in the show, or Ctrl-click while editing) opens the film in Capy,
  where sign-in and the reader's access decide.
- Anyone can make one by hand: any picture linked to a film's address plays
  once the deck is in Capy (a "Copy link" on the film file makes that easy).
- PowerPoint keeps a shape's click link on save. Google Slides and Keynote
  should too; unverified until we have a fixture exported from each.
- The still goes in like any inserted picture: through `fitImage`, then the
  room's picture check (PNG, JPEG or GIF, at most the plan's image cap and
  2400 px on its long side; `collaboration-rs/crates/sources/src/pictures.rs`).
  It counts in the file's size and the owner's quota. A refused still
  (`ImageBudgetError`) fails the insert with the editor's own message.

## Who decides what

- **BetterOffice (general, nothing Capy-specific):** reads a picture's click
  link, carries it on the display list and the snapshot, shows a pointer
  cursor over a linked picture, and reports a click on one. That is all it
  needs to know; nothing streams rectangles.
- **Capy:** a link is a film when its origin is the page's own
  (`window.location.origin`), its path is one of the two forms above with ids
  of the right shape, and the file, read with the reader's access, is a film
  that isn't in the Trash. Anything else stays a picture. A UAT id means
  nothing in production, so no cross-environment list; a future domain move
  would leave old decks as stills (accepted).

## Playing: on click, one at a time

Nothing loads until the reader asks: a slide with many linked pictures costs
no reads, downloads or engines on open (a mounted drawn film holds its engine
whether playing or not, about 1.5 GB of GPU memory for Menger slice;
`openwiki/films.md` Limits).

- **View mode and the show:** a click on a linked picture plays it.
- **Edit mode:** a click selects, as for any shape. Ctrl/Cmd-click plays (the
  PowerPoint habit for links while editing), and a selected film picture gets
  "Play film" in its context menu.
- On that click BetterOffice reports `{url, rect}` (the picture's box in the
  frame's viewport, CSS pixels). Capy checks the link (one `useFile` read),
  then places a `FilmView` over the picture at that box, inside the frame's
  wrapper in `src/features/files/PptxView.tsx` (so it follows page scroll and
  pane resizes, and the fixed full-page mode), clipped to the slide.
- It closes on scroll, zoom, slide change, a selection change in edit mode,
  Escape, or a click outside. One film open per deck view: opening another
  closes the first.
- It plays only on a slide-level picture that is unrotated, unflipped,
  uncropped, rectangular (no custom path), without recolour or tiling, not
  hidden, and not from the layout or master. Anything else stays a picture
  (its link still opens the film in Capy from PowerPoint).
- The presenter (notes) window shows stills only.

### Keys and focus in the show
The film bar takes Space and the arrows, and so does the show. While a film
is open in the show it has the keys; Escape or a click outside closes it and
gives them back, so the arrows step slides again. A click on the film must
not reach the show (which would advance the slide). Proposal; needs a mock.

## Steps

Order: view mode first (Capy's own viewer over `layoutSlide`,
`src/office-runtime/PptxViewer.tsx`, needs only step 1's parse and display
list), then edit mode, then the show.

### 1. BetterOffice: picture links
Branch from `origin/capy-ci`, per AGENTS.md's BetterOffice workflow.
- `pptx-parse`: `parse_base` reads `cNvPr/a:hlinkClick@r:id` and resolves it
  through the slide's relationships; an external relationship's `target`
  already keeps the address (`relationships.rs` only leaves
  `resolved_target` empty). Only `http`/`https` targets count.
- Display list image and `ShapeSnapshot` carry `link: string | null`.
- **The link is seeded:** every picture's shape map gets a `link` key (null
  when it has none), read from the file at seed time and written by an
  insert, so source and inserted pictures are one model and a later "change
  or remove link" is an ordinary edit. This changes seeds, so the pin's
  deploy runs the Office maintenance window
  (`collaboration-rs/crates/sources/src/seed_check.rs`); Epo 2026-11-30: fine,
  no one is using UAT. (The review's seed-free alternative, reading a source
  picture's link from the package like `aspect_ratio_locked` in
  `pptx-edit/src/deck.rs`, stays the fallback if a window is ever a problem.)
- Insert: `insertImage(bytes, name, type, { link })`; the writer's
  `picture_shape` (today `cNvPr` with only id and name, `write.rs`) writes
  `a:hlinkClick` and the external relationship for an added picture.
- Existing shapes keep their link by construction (Keep and Patch leave the
  source element and its relationships alone). Tests: move, resize,
  `set_shape_rect`, z-order, remove and undo, a text edit on the same slide, a
  picture inside a group, slide move and delete, and insert → save → reopen →
  save again (an inserted picture stays `ShapeWrite::Add` until re-seeded, and
  the rebase's saved-edits comparison must still agree,
  `office-service/src/rebase`). Any future duplicate or paste op must carry
  `link`.
- Editor and `PresentationOverlay`: pointer cursor over a linked picture and
  an `onLinkedPicture({url, rect})` callback (click in view mode and the show;
  Ctrl/Cmd-click or the context item in edit mode).
- `PresentationOverlay` lets its host own full screen (below).

### 2. Runtime ↔ host protocol
`src/features/files/officeProtocol.ts`, version bump.
- Runtime → host `linked-picture` `{url, rect}`. The frame parses hostile
  files, so the host validates it: finite numbers, the box clamped to the
  frame, a URL length cap, one message per click.
- Host → runtime `insert-picture-link` `{bytes, type, name, link}`.
- Show full screen moves to the host, which calls `requestFullscreen` inside
  the user's click on a wrapper holding the frame and the film layer (a
  request after a round trip may lose user activation outside Chromium).
  Also: host → runtime "full screen ended, end the show", and the full-screen
  state the show reports to the presenter window today. Today's capability
  delegation (`useOfficeRuntime.ts`) and the overlay's own Full screen button
  and `fullscreenchange` handling change with it.

### 3. Capy host
In `PptxView.tsx`: the link check, the `FilmView` layer, closing rules, one
film at a time, keys in the show.

### 4. Insert film (edit mode)
- PPTX editor menu: Insert › Manim film, opening the workspace-film picker
  notes use.
- The picker shows the chosen film in a visible `FilmView`, opened on its
  first frame (Epo 2026-11-30, "use first frame, its more likely to have
  blank last frame then first frame"; it first opened at the first stop). The
  user can scrub to another frame; Insert captures what the canvas shows. This
  settles which frame without seek-and-wait
  machinery: an unshown player draws nothing and has no "frame drawn" signal
  after a seek (`drawnPlayer.ts`).
- Capture: `toDataURL('image/jpeg')` on the shown canvas (the resting poster
  already reads a presented WebGPU canvas back); a video film draws its
  `<video>` frame into a canvas first. Long side at most 1920.
- The picture lands at the film's proportions, centred, as wide as fits.
- Without WebGPU a drawn film can't be shown or captured: the picker says so
  (a video film still works).

**Why not on the server:** films have no ingest job. A video film's frame
needs an H.264 decoder (ffmpeg, a new job per film); a drawn film's needs the
engine on a GPU or a software rasteriser. Neither is cheap. The one cheap
server path is the exporter writing a poster into the `.cmv` (the server would
check and copy bytes): a later option, as old films wouldn't have one.

### 5. Docs and tests
- `openwiki/films.md` (On slides), `openwiki/test-catalog.md`.
- Vitest: link check (origin, both paths, id shape, non-films), protocol
  validators, capture encoding.
- BetterOffice: Rust tests above; TS tests for the click callback.
- Fixtures: PowerPoint-, Google Slides- and Keynote-exported decks with a
  linked picture.
- Playwright (CI): view mode, edit mode and the show with a film link;
  insert a film; the link survives save and reopen.

## Decided
- Epo 2026-11-30, "for powerpoint, do in place A": a clicked film plays in
  place over the picture, its compact bar inside the box, × to close (mock
  `artifacts/2026-11-30-pptx-film-mocks.html` section 2, A). On a phone the
  box is too small for a bar, so there it opens larger over the slide view.
  Edit mode, the Insert picker and the show follow the mock as drawn.

- Epo 2026-11-30, "its fine": the review's open points stay as built. A
  transparent shape over a film picture doesn't block its click; the
  edit-mode film is clipped to the deck view, not the slide, so it can cover
  the ribbon; the picker lists films not shared with members, with no hint;
  the show's cursor is an arrow, a pointer only over a picture that plays.
- Epo 2026-11-30, "use first frame": the picker opens the film on its first
  frame.

## Pending Epo
- Only the page's own origin counts; both address forms accepted.
- Which pictures play (the conditions above).
- The still: JPEG, long side at most 1920.
- Clones: a workspace clone rewrites a note's films to the copies
  (`materialdoc.RewriteFilmFileIDs`), but a cloned deck would still point at
  the original workspace's films, so a class clone's members may see only the
  stills. v1 keeps the links; rewriting them in the cloned PPTX is a
  follow-up if Epo wants it.

## Out of scope (v1)
- Playing inside PowerPoint itself (baked MP4 or an Office add-in; the add-in
  is the only route that needs a public film URL and a new asset policy).
- Film list-card thumbnails (could reuse `POST /api/files/{id}/thumbnail`
  later, extended past Office formats).
- The chat agent placing films on deck slides (`deck.py`).
- Removing or changing a picture's link in Capy's editor.
