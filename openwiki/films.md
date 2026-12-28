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
| Exporter | `cmv-manimgx` in https://github.com/samyung0/cmv-manim (`manimgx/`, Python 3.13, MIT) | Runs a scene with ManimGX 0.1.1, writes both forms and keeps the smaller, or only the drawn form for a film with interactive or live objects or a view marked `interactive_view()` (a video can only play); `cmv-manimgx validate` runs the server's check. Published on its own (Epo 2026-11-27); a ManimGL exporter will join it. |
| Preview | `cmv-manimgx preview` and `inspect` in cmv-manim, on a build of this player (`bench/manim/scripts/preview`) | A local page playing a film, or a scene exported again on each save, in Capy's own player; `inspect` writes storyboard PNGs of the frames it shows (headless Chrome). Capy stays the source; cmv-manim ships the build under its MIT license (Epo 2026-12-01). `FilmView`'s `onPlayer` is the build's only hook. |
| Check | `server/internal/cmvfile` | Header (with live objects, below), chunk index and video framing only; under a millisecond on a 2.6 MB film. Mirrors `cmv.validate` in the exporter. |
| Upload | `sourceupload` kind `film` (`.cmv`), `checkSourceBytes` | A refused film is a 400 `invalid_film` with the reason. Stored only: no ingest job, ready at once, counted in quota like any file. Drive imports refuse a film (`unsupported_file`): the import worker runs no film check. |
| Viewer | `src/features/films` (`FilmView`, from `FileViewer`) | A worker reads the film as it downloads; video films play in `<video>`, drawn films on ManimGX's player from their first second on (below), both under Capy's own controls (`FilmPlayer`, below). |
| Engine | `public/vendor/manimgx/0.1.1-capy.10/`, loaded by `public/films/engine-frame.html` | ManimGX's web player (wasm-bindgen JS, 2.0 MB WebAssembly), without the 24 fonts its own controls are set in (7 MB; Capy hides those controls and a film's text comes as paths, so the engine is given none and sets no words while its face is hidden), built from Capy's fork https://github.com/samyung0/manimgx, branch `capy/players` (on `capy/interactive`): 0.1.1 plus fixes to its GPU memory (it destroys the buffers and textures it replaces or evicts, keeps uploaded images instead of uploading them again each frame and counts them in its budget, grows its buffers by half and moves them on the GPU; `bench/manim/reports/2026-11-27-manimgx-memory.md`), and what Capy's controls need: its face hidden, tagged objects picked, posed, spun and turned (about a pivot, with followers), a 3D view orbited and zoomed, stops shown, scene ↔ canvas mapping, a rate, the Paper theme, a hold at a slide's end, sound started by the page's own Play, and live parts (`livePath`, `liveMesh`, `livePoints`, `liveHide`, `liveStyle`, `liveColors`, `pickAll`) (`engine.ts` types each call). (`THIRD-PARTY-NOTICES.md`; earlier builds are in git history). Each drawn film loads its own copy in a hidden same-origin frame (`loadEngine`), removed with the film: the engine keeps one GPU device and a WebAssembly heap that only grows for its realm's life, so a page-wide engine kept 1.7 GB of GPU memory after every film had gone. |

## In notes and on the canvas

Epo 2026-11-27. A note holds a film as a void `film` block `{id, fileId}`
(Upload media's and the slash menu's Manim film); a canvas as a film card
(Misc › Film), each picked from [the films the person manages](#who-links-and-who-plays).
On a device without WebGPU a drawn film in either shows its stored first
frame, labelled as a still. If no editor has captured one, or the image
cannot load, the WebGPU notice stays in its place. A video film plays through
the browser's video element. A captured frame can be blank. Question,
sample and student boards exclude films (Epo 2026-12-13).

Both are live links to the file, not copies, and play it in place
(`FilmEmbed`: `FilmView` `embedded` inside a note’s `MediaFrame`, `contain` inside a
card; the file viewer gives it as much of the pane as its proportions allow,
Epo 2026-11-29), loaded only while on screen and let
go 3 s after leaving it (a drawn film's player holds hundreds of MB); scrolled
back, it opens where it was, paused (`resumeAt` in `FilmView`). Whoever can
open the item plays the film ([who links and who
plays](#who-links-and-who-plays)); one in the Trash says "This film can't be
shown" and comes back when restored.
The player requests a short-lived URL only when the block comes into view
([access rules](authorization-permissions-lifecycles.md)). Every copy and paste follows [one rule](#copies-and-pastes) for the films it
links. Details:
[plate-editor](frontend/plate-editor.md#picking-an-existing-quiz-set-or-film).

A flashcard face is the third place (Epo 2026-12-18, "Pictures both faces +
films", "Always open to play"): `film` on the front or `backFilm` on the back,
`{fileId}`, in place of that face's picture (the live slot `image` or
`backImage` holding `{fileId}`). The card dialog's Add visual › Manim film
picks it as a note does. A card never plays it: every card (study, grids, note decks,
canvas cards, share pages, results) shows the film's still, its file
thumbnail, under a play button, and the button opens the film enlarged in a
dialog without flipping the card (`CardFilm`, `CardFilmDialog`: `FilmEmbed`
`contain`, or `PublicFilmPlayer` on a shared page). It is a live link with the
same access and "can't be shown" rules; signed in, a refused own read takes
the still and the film from the open item's read, as a film block does
(`AppFilmFile`, `useItemFilmStill`, which forgets a failed read so the next
mount reads it again). Signed out, a shared set reads it
through `GET /api/public/flashcards/{token}/films/{fileId}` and a shared
note's embedded set through the note's film route; both answer with the still
(`thumbnailUrl`, hour-stable), which the page reads once per film for its life
(`usePublicFilmStill`: a flip remounts the face, and the edge limits public
reads per IP), while Play reads the film afresh for its short-lived link. A
workspace clone and a single set's clone move card films as they move a
note's. Agents can set or clear either film. Question,
sample and student boards still take no film. Details:
[plate-editor](frontend/plate-editor.md) ("Flashcard sets edit live").

### Quiz playback and agent authoring

Quiz stems, groups and part blocks accept `{"type":"film","fileId":"…"}`. The editor's Insert menu opens the same picker as a flashcard. Readers open the film from its still. A saved thumbnail also replaces an embedded player on load or playback failure. Missing or inaccessible files keep the unavailable notice. Standalone shared quizzes resolve the film through `GET /api/public/quizzes/{token}/films/{fileId}`, and embedded quizzes through their parent note. Copies remap film IDs ([copies](#copies-and-pastes)). Item bank questions hold films too ([question banks](#question-banks)). Solutions, the shared exam bank, drawing boards and student answers have no film slot.

MCP's `get_guide` topic `films` links to the [open-source exporter](https://github.com/samyung0/cmv-manim/tree/main/manimgx) and covers export, validation, preview and uploading. Prefer Manim over graphs and charts for richer visuals. Use a note's `film` fence, `film` or `backFilm` on a card, a workspace canvas material card or a quiz block. Agent writes take any ready film the user manages (`store.CanLinkFilms`), or one the item shows already.

### Who links and who plays

Whoever can open an item plays the films in it (Epo 2026-12-24, "if a person is
able to link an asset A from another asset B, whoever can view or edit asset B
can view asset A"). The rules, with the reasons, are in
[`todo-asset-links.md`](../todo-asset-links.md).

- **Manage** a film: you uploaded it, or you own or edit its workspace
  (`managesFilmSQL`, `server/internal/store/film_links.go`). Whoever manages it
  may link it into any item they edit, in any workspace or none: a note, set,
  quiz, graded quiz or canvas. The pickers list those films, the item's own
  place first and the others under their workspace's name
  (`useLinkableFilmRows`, `useCanvasFilms`). A workspace canvas also lists the
  films there that the person can only open. The lists read what the person can
  open now, so a film they uploaded to a workspace they have since left is not
  in them. A slide's picker keeps to the deck's place ([on slides](#on-slides)).
- **The link** is a `file_links` row (migration 0229): the film, the item (or
  the graded quiz, for its published questions), `shown` while the item's last
  save has the film, and `opens` once someone who manages it linked it.
  `opens` stays when that person loses access, or the film is hidden or moves,
  or its workspace turns private. It ends when the film leaves the item, or is
  trashed or deleted; an undo, by whoever edits the item, or a restore brings
  it back. A film id written by
  someone who doesn't manage the film gets a row that opens nothing, and plays
  by the reader's own access.
- **Who writes it.** Every content write records its films
  (`syncFilmLinksTx`). A room's save doesn't say who typed, so it opens a film
  only when everyone who edits the item manages it, as they do the workspace's
  own. For any other film the writer is named first: a note's pass over what
  was inserted or pasted (`AdoptFilms`), the pickers of quizzes, sets and
  canvases (`POST /api/materials/{id}/films`, `useLinkFilms`, `LinkFilms`; a
  canvas calls it for every film card the tab adds, a paste's in one request),
  and an agent's edit (`checkAgentFilms`). A canvas copies no film: one pasted
  by someone who can only open it plays by each reader's own access. Publishing
  a graded quiz links its films to the assignment (`linkAssignmentFilmsTx`):
  each opens when its quiz's own link does or it is the class's, not because
  the publisher manages it.
- **Reading.** `FilmEmbed` tries the reader's own read of the file, and on a 403
  or 404 (not a 429, a server error or being offline) plays through the item:
  `GET /api/materials/{id}/films/{fileId}` (`MaterialFilm`; a note's covers the
  quizzes and sets in it), `GET /api/assignments/{id}/films/{fileId}` for a
  graded quiz's staff and whoever started it (`AssignmentFilm`), or the public
  routes on a shared page. The page around the film provides that read
  (`ItemFilms`): the item's own page, its study, attempt and review pages, a
  canvas, and every graded quiz page. The refusal is kept per film while the
  item is open (`useItemFilmRead`), so neither a refetch nor another block of
  the film restarts it. A film block a live editor just added can arrive before
  its link is saved, so a refused item read is made once more after 3 s
  (`usePublicFilm`'s `live`).
- **Only there.** They get the film in that item, never its file: not the file
  page, lists, search, chat, Recent or Clone to…. A closed or suspended owner's
  films stop. A removed film may play until the item's next save;
  one taken off a canvas, until the canvas folds, at the latest when everyone
  has closed it: its saves between folds only add films
  (`board_projection_since`), and the delete warning names it until then too.
- A film a republish takes out of a graded quiz stops, unless a submitted copy
  shows it. Before Start, a member plays none of them, and MCP
  refuses them while the quiz is live for a member ([MCP](mcp.md), Epo
  2026-12-23, "Every film in the quiz").

### Copies and pastes

Every copy follows one rule for the films it links (Epo 2026-12-23, "One rule
everywhere"; 2026-12-24, "The same film, linked"): keep the link to a film
whoever copies manages, wherever it is, with nothing copied or charged; else
use the same stored film already where the copy goes; else copy it there,
charged to whoever copies; else leave it out and name it.
`planFilms` (`server/internal/store/film_copies.go`) decides, over the films a
content links (`materialdoc.FilmFileIDs`: note blocks, card faces, question
stems, groups and parts, embedded rows included), and `copyFilmsTx` makes the
files. It serves a note, set or quiz cloned alone, a workspace clone, a quiz
made or filled from a bank, a graded quiz made of a quiz, and a paste into a
note (film blocks, and quizzes and sets with films of their own). A bank
question's films are rows of its own under the same rule
([question banks](#question-banks)).

- **Already there**: a file of the destination workspace, or for a copy in No
  workspace the cloner's own files there, on the same stored object, one
  members see first, else one hidden from them, which the item plays. A trashed or unready one is not used; a
  note's own pasted-back film keeps its id in the Trash too (`AdoptFilms`).
- **Copied**: an ordinary film file next to the copy (its topic, or No
  workspace), under the film's name, on the same stored object, its thumbnail
  copied after the commit. A clone keeps the film's hidden flag; a paste, or a
  quiz's copy, is hidden as its note or quiz is, and showing that later leaves
  the film hidden in Files. It is the read rule, as a pasted picture is
  adopted, not the clone rule (Epo 2026-12-22, FC-M1, "Same as pictures"): any
  film they can open or play in an item (`filmReadable`, `playsFilm`), though
  Clone to… refuses them the film file itself. The
  copies are gated last, after the item and its pictures are charged, and count toward the destination workspace's
  file total only, never an upload's batch cap ("Workspace total only").
- **Left out**: past the copier's per-file cap, as a picture or clip past its
  own is in every copy, named with the cap
  (`droppedAssets`' `limitBytes` and `name`), or gone (one they can't play,
  trashed, not ready). A quiz question whose part
  held nothing else goes whole (`RewriteFilmFileIDs`), named by its number with
  what it lost. A gone film in a question that stays goes unsaid, since the
  source shows it can't be shown; a paste says how many are gone. The app puts
  all of it in one toast (`leftOutText`, `src/lib/leftOut.ts`), and MCP's
  `copy_item` answers `images_dropped`.

A workspace clone takes its own film files with every other file, then copies
the films its items link from elsewhere that the cloner can play and doesn't
manage, when they fit the storage and file count left; when they
do not, it goes on without them (`copyFittingFilmsTx`). It counts what it
leaves out, oversized pictures and clips too, with its files ("some files
were not copied"), without names. A graded quiz's copy of a quiz refuses rather
than lose a question (`bank_questions_emptied`), since its marks are set.

A pasted film block keeps a film the paster manages and copies another to the
note's place (Epo 2026-12-24). The children pass ([plate-editor](frontend/plate-editor.md#stable-ids-and-persisted-node-data))
sends the ids as `filmIds`, points the blocks that paste wrote at the answer's
file or drops them, and leaves other blocks showing the same film alone. A film
the note already showed when last saved, or was linked to before, keeps its id
wherever its file is, so moving or duplicating a block, or undoing its removal,
never drops it ("Blocks deleted"). The pass tells every editor to list files again (`children-ready` with `filesAdded`) and
tells only the paster what was left out (`children-left-out`). Over the
paster's storage or the workspace's file count, the block goes and they see the
storage toast. Films are adopted after the pictures and quizzes, so a pass that
fails makes no file; undoing a paste takes the block out and leaves the file it
made in Files.

Every cloned file records the files it descends from, nearest last, at most
the nearest 32 ("Cap lineage at 32"; `files.copied_from`, migration 0227), so
a slide's film link can find the film's copy ([on slides](#on-slides)).

### Deleting a shown film

A deleted film leaves "This film can't be shown" wherever it is linked until it
is restored. Deleting one, a selection with one, or a whole workspace that
holds some says so first (Epo 2026-12-24, "warn for any item"): *Shown in
"Waves" and 1 private file.* `POST /api/files/shown-in` (`{fileIds}`, or
`{workspaceId}` for its films shown outside it; `store.FilmsShownIn`) answers
the titles of the items the caller edits and the count of the others, only for
films they manage. An item of someone else's where the film doesn't open isn't
counted. A quiz or set inside a note counts as the note, a graded
quiz's own quiz as the graded quiz. The trash dialogs and the workspace's delete
dialog add the sentence (`filmsShownInQuery`, `filmWarning.ts`,
`WorkspaceDeleteDialog.tsx`); other files ask nothing, and neither does moving,
since the link stays. MCP's `trash_item` answers `shown_in` and
`shown_in_others`. The in-app assistant's trash gives no warning.

### Question banks

A film an item bank's question shows is a file of the question's own (Epo
2026-12-22, "Copy owned by the question"; `files.bank_question_id`, migration
0228; `server/internal/store/bank_films.go`): a `files` row on the same stored
film, in no workspace, charged to whoever added it.

- Every bank write (`writeBankQuestionTx`: the bank dialog, Add to bank, MCP's
  `save_questions`, a bank copy, move or duplicate) keeps the question's own
  films, copies any other the caller can open or play in an item (a bank copy
  takes the source question's without asking) and deletes the rows the question no longer names. A film
  already the question's under another id (the same one picked again) keeps
  that row and charges nothing. A film gone or not theirs is left out and named
  in `droppedAssets`, and one that would leave a part empty refuses a save.
- One past the caller's per-file cap (Epo 2026-12-23, "Leave out, tell them")
  is left out of a bank copy, a duplicate, a quiz's copies and Add to bank
  (`POST …/questions?copied=true`), the rest copied, and named in a toast
  ([copies](#copies-and-pastes)). A save and a move refuse instead
  (`file_too_large` with the film's `name`), as a move does a picture or clip
  past its own cap, and a save one a part held alone.
- A copied question that would be left with an empty part, a film or picture
  it held alone too large or gone, is left out whole (Epo 2026-12-23): its
  `droppedAssets` carry `number`, the one its card shows, and every film and
  picture it would lose, and the toast names it and each reason. A copy with no question
  left, and a move of one, refuse with
  `bank_questions_emptied` and the same list (`EmptiedQuestionsError`). A copy
  between banks checks storage and the bank's question cap with that question
  counted, so on a nearly full account the others are copied on their own
  (known limit, Epo 2026-12-23). A move needs storage only for what it adds to
  the mover's account once the source questions are gone, nothing for their own
  (Epo 2026-12-23, "Bank move storage"; `gateStorageGrowthTx`).
- It opens for whoever reads the bank (`FileReadRole`, `bankFilmRole`): the
  question's card, dialog and viewer play it by `GET /api/files/{id}` and its
  links. As a file it does not exist: no file list, search, Recent or chat
  shows it, and rename, move, trash, clone and links from other items
  answer not found, for its payer too. A shared note or set never plays one by
  its id.
- Its payer's Files page lists it as it lists the bank's pictures (Epo
  2026-12-23, "List in Files, as pictures"): an `embed` row, purpose `film`,
  titled Question bank, with nothing to open and Delete forever
  (`DELETE /api/editor-assets/{id}`, `DeleteEditorAsset`), also after they lose
  the bank. MCP's `list_files` lists that row too, an embed of kind `film`
  that `download_file` takes as `file_id`. The question then shows "This film can't be shown". Its payer also
  keeps its download, since they pay for it.
- The bank's editors draw its missing still as a file's editors do
  (`EditsBankFilm`, [thumbnails](thumbnails.md#viewer-captures)).
- The bank dialog's Insert offers Manim film, its picker listing every film
  the person can open, in their workspaces and outside them ("Yes, all my
  films"; `FilmPick` with no `materialId`). Save copies the one picked.
- A quiz made from bank picks, or taking them (From the bank, MCP
  `copy_bank_questions`), links the same stored film already in its workspace
  ("Use the one there"; `planFilms`), hidden or not; a trashed or unready one is not used, and
  one that goes before the quiz is written refuses the write. Any other film
  becomes one ordinary film file in the quiz's topic, whichever questions show
  it, counted toward the workspace's file total and hidden from members when
  the quiz is. Showing the quiz leaves its films hidden in Files. An insert the
  quiz refuses deletes the copies it made that nothing else links
  (`DiscardFilmCopies`).

### Embed settings

Editors choose **Transparent background** and **Hide playback controls** per
file during upload or under **More → Embed settings** in the file player.
The running player previews both changes. Save updates the file metadata
under the same permissions as Rename. The controls remain available in the
file viewer. Notes and canvas cards read the saved choices from the file,
including after a clone. Both switches start off for existing files.

In a note, hover or tap a film in Edit to resize it or open its gear menu.
The editor, Go and Rust accept an optional `width` from 20% to 100% in whole
percentages. Note films keep at least 288 px for the controls, or all of the
available width in a narrower column. A resize rounds the minimum up to a
whole percentage of that column. The saved width also sizes the placeholder.
Until the file loads, it reserves a 16:9 picture and space for the playback
bar unless hidden. The file can supply a different aspect ratio or inherited
display setting. Drawn films in a note start their engines one at a time,
yielding between starts while downloads and decoding proceed in parallel.
Each switch inherits its file's
value until changed. Only that switch is written to the block (`transparent`
or `hideControls`). Reset removes both overrides and keeps the width. The
file and other embeds are unaffected. The MSW Biology lecture note's
Interactive films section demonstrates a trefoil knot, a Julia set with
sliders and a video with playback controls. The trefoil is a single drawn
frame, the smallest valid CMV. Its tagged tube mesh rotates and scales
without a timeline or sliders. Its file settings keep the background
transparent and playback controls hidden.

Notes and slides share the film picker, each with its own list of films ([who
links and who plays](#who-links-and-who-plays)). It opens in a grid and remembers the
last view on the device (`capy.filmPicker.view`). Both views use the file
list's thumbnail URLs and show a film icon when an image is missing. Browsing
doesn't open any players. The MSW gallery uses stills from the example scenes,
including later frames for scenes that open on black. The live viewer
continues to capture the first frame.

The upload metadata and `PATCH /api/files/{id}` accept `filmDisplay`
(`transparent` and `hideControls`, both booleans). Migration 0219 carries the
settings from the upload session to the file. CMV bytes, thumbnails and
the exporter stay independent of presentation.

- Drawn films can clear the outer scene background. WebGPU passes the
  premultiplied alpha through to the page. Light pages use Paper paint.
  Images, camera textures and drawn backdrops keep their pixels. The engine
  build applies `scripts/manimgx-transparent.patch` then `scripts/manimgx-scale.patch` to the revision in
  `THIRD-PARTY-NOTICES.md`. Video backgrounds are part of the encoded frames.
- Any film can hide the timeline, playback bar, slide list, Reset and axis
  buttons. Click empty space to play or pause, or advance at a slide boundary.
  A single still keeps its pose and slider values when clicked. Sliders,
  dragging, keyboard interaction and authored task checks stay available.
  PowerPoint playback keeps its own overlay over the picture.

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
- A copied deck keeps the original film's id in its bytes (and saved edits),
  so the link resolves through copies (Epo 2026-12-22, "Resolve through the
  copy", then the review's fixes): `SlideFilm` asks `GET
  /api/files/{deckId}/films/{linkId}` (`getSlideFilm`, refused as the deck's
  own read is; `store.SlideFilmFile`) and plays its answer:
  - the link when that file sits, untrashed, in the deck's place (its
    workspace, or its owner's No workspace files);
  - else a ready, untrashed film there whose `copied_from` holds it, skipping
    copies hidden from members for a reader who can't edit the deck's
    workspace: the copy fewest clones from it first (`cardinality(copied_from)
    - array_position(copied_from, link)`, so a chain of workspace clones
    keeps to the film's own line; "Direct copy across chains"), the newest
    among equals;
  - else the link, whose own read decides.

  So a workspace clone's deck plays the clone's copy of the film. The lookup
  is asked again on each click, with no cache. The link's own file read and
  playback link start with it ("No extra wait", "Replay without waiting"), so
  only drawing the film waits for the lookup; a copy it answers takes its own
  read and link after. The film shows as loading until the lookup answers; a
  failed lookup plays the link. As built: any file the reader can
  read is taken as the deck, and a deck opened from the Trash plays its link.
  Known limit: a deck cloned alone copies no films and plays the original
  wherever the reader can read it.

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
  decoded with WebCodecs in the worker. Without WebGPU (`webGpuReady`: no
  `navigator.gpu`, or no adapter while WebGPU or hardware acceleration is off
  or the GPU is blocklisted; a yes is kept for the page, a no asked again) the viewer says so, and the
  first such film in a tab's session also raises an error toast (no
  per-browser steps yet).

## Playing as it downloads

Epo 2026-12-10. The worker reads the response as a stream (`FilmIntake`,
`intake.ts`): the header and index first, which give the film's length in
bytes and where each second's chunk ends, then every chunk as its last byte
arrives. One GET, read in order; no range requests, so the read link's 300 s
only has to cover its start.

- **Drawn films** play from their first second. The header reaches the page
  at once, so the engine loads while the film downloads, and each chunk is
  converted and fed to the player as it arrives (`DrawnPlayer.feed(bytes,
  last)`). A film's first second is a median 20 KB of the 40 example films
  under 30 MiB. Playing into a second that isn't here yet, the engine holds
  its last frame and runs on when it is. A seek past what has arrived (the
  line, Next, a slide's row) is kept, not cut short: the picture stays, the
  clock and knob show the time asked for, and the film goes there, playing
  on if it was, once that second is in (`wanted` in `DrawnPlayer`). There is
  no sign on the film that it is waiting (a decision for a mock).
- **Video films** still wait for the whole file: their MP4 is made in one
  piece for a `<video>` (Media Source Extensions would be the way to stream
  them).
- A file that ends short of its index, or runs past it, fails the film as a
  failed fetch does.

**Kept on the device** (Epo 2026-12-10, `todo-asset-loader.md`). A film whose
link names its SHA-256 is kept beside Office bytes (`sourceCache.ts`): the page
reads that copy first and hands the worker its bytes, which it reads as one
arrival. Otherwise the worker streams the download as above and, once its
last take or its video is made, hands the whole file back (`file`); the page
lets the worker go only then, and keeps the file once it hashes to its
SHA-256. The `/links` call stays the film's access check. Where a film was is
kept by its file id, not its link, so a film shown again with a new link
opens where it was.

Measured (`bench/manim/reports/2026-12-10-open-wait-and-fps.md`): a 10 MB
drawn film's first picture, read straight from UAT's bucket, at 1.2–1.7 s
against 3.0–5.7 s for the whole download; on a 200 KB/s link 2.0 s against
52 s.

## The controls

Epo 2026-11-28 (option D of `artifacts/2026-11-27-film-controls-mocks.html`,
like a course player such as iSpring's). `FilmPlayer` draws the same controls
under a drawn film and a video film (`control.ts` makes both a
`FilmControl`): an inset seek bar with a round knob above Play, the clock,
speed and ⋮, with full screen at the far right. The film, bar and slides
list meet edge to edge. The controls and list take the panel's frost fill
(Epo 2026-12-13). Full screen centres the film on black down to the bar (no gaps above or below), pads the bar's buttons off the screen's edges and starts with the slides list hidden (its button shows it). A film with sections (two or more) plays as slides:
the line covers the current slide, the film stops at each slide's end
(a drawn film on the slide's own last frame, the engine's
`holdAt`; a video film where the page pauses it), Play at the last slide's
end starts again from the first, the right side has the slide count, back and Next before full screen (back stops on the previous slide's first frame, or a still slide's one frame with its sliders; off on the first slide), and the
slides are listed beside the film when the player is 860 px or wider
(hideable), else in a "2/4" menu. The list scrolls independently to keep
the active slide visible. It omits durations for stills. Above 520 px the
clock tracks the current timed slide and the bar shows its title when the
list is closed. A timed film without sections shows its elapsed and total time
at every width. Space or k plays and pauses; the arrows step slides, or 5 s.
Clicking the film plays or pauses (the arrow cursor over empty film, the grab hand over what can be taken or turned). Below 520 px the bar tightens. Bar buttons
are borderless with a hover fill (Epo's sign-off against the bordered-button
rule, for the film bar only); full screen sits at the far right, its icon a
size smaller than the others, and Next is an arrow without its word (Epo
2026-11-30, 2026-12-01). The ⋮ menu's theme choice reads Dark and Light (the
engine's film colours and its Paper theme). A slide with nothing to narrate can be one frame (`self.add(…)`,
then `self.wait(1 / config.frame_rate)`): it opens on that frame with its
sliders, no fade in, since the page counts a slide within 0.1 s of its end as
stopped there (`AT_END`; a slide shorter than 0.2 s, a still, counts as
at its end anywhere in it, and Next, back or its row show it stopped instead
of playing it); the Live fractals mock is four
such slides. Still slides and standalone one-frame or zero-duration
films hide the clock, speed and progress line, keeping the line's space.
Play advances between slides. A standalone still omits Play so a click
keeps the current pose and slider values.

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
that only turns) turns it. The wheel and +/− scale the current pose about
its pivot or centre (`scaleBy`), keeping trackball and axis rotations.
On a 3D view a drag on empty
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
Its addendum (2026-11-30, additive: every v1 film reads the same) adds an
implicit curve, a vector field, streamlines, a surface z = f(x, y) and a
parametric surface; addendum 2 (2026-11-30, additive too; Epo: "do the
general version") adds styles from the sliders, the number kind and a press
that goes through what can't be held; addendum 3 (2026-12-01, additive) adds
designs: an L-system and an IFS; addendum 4 (2026-12-01, additive) adds
fractals drawn by the page on the GPU (below); addendum 5 (2026-12-03,
additive) adds a fractal from the film's own complex formula.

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
  `rule` left, right or mid; `y` in x; an `x` range); or, from the
  addendum: `implicit` (`f` in x and y, `x` and `y` ranges, `grid` of fine
  cells, 2–200 each way and 20,000 in all), `field` (`uv`, two trees in x
  and y; `x` and `y` ranges; `arrows` [nx, ny], 1–30 each way, start points
  with both ends; `length` in r, the vector's length in scene units; `tip`
  and `width` in scene units, above 0 and at most 10), `stream` (`uv`; `x`
  and `y` ranges and `lines` [nx, ny], 60 in all, where they start; `dt`
  above 0; `steps` 1–200; a `box` [x0, x1, y0, y1] they stop at), `surface`
  (`z` in x and y; `x` and `y` ranges; `grid` of cells, 1–100 each way;
  optionally `colormap` [lo, hi]) and `surface_uv` (`xyz`, three trees in u
  and v; `u` and `v` ranges; `grid`; `colormap`). Surfaces carry a 3D `map`
  of twelve numbers (`[ax, bx, cx, dx, ay, …, dz]`: X = ax·x + bx·y + cx·z +
  dx, from `ThreeDAxes.c2p`); every other kind the six. A slider may not be
  named as its object's own variable where that isn't reserved (`r` with a
  field, `u` and `v` with a parametric surface). The addendum's caps await
  Epo's sign-off.
- **Addendum 2.** Any live object may carry a `style`: `fill` and `stroke`
  (three trees, red, green and blue in 0–1, or a gradient `{stops, t, mix}`:
  2–16 evenly spaced stops, t in 0–1, mixed in `oklab` as ManimGX's
  `color_gradient` mixes or in `srgb` as its fields colour by length),
  `fill_opacity`, `stroke_opacity` (0–1) and `stroke_width` (ManimGX's,
  hundredths of a scene unit); a key it lacks stays the record's. A colour
  makes a paint one colour (its gradient or per-vertex colours let go); an
  opacity alone keeps them, at that opacity. A Riemann
  sum's style may read each rectangle's `i`, `n`, `x` and `y`, a field's each
  arrow's `i`, `n`, `x`, `y` and `r` (a slider may not be named `i` or `n`
  there); a key reading one is per element, the width never is. `kind:
  "style"` is a part's style alone (no `map`). `kind: "number"` (no `map`,
  scene units) is a DecimalNumber written again: `value` (a tree of the
  sliders and of `from`, up to 4 other live objects' outputs by name: an
  area's signed size, a Riemann sum's, a point's x or y, in math units),
  `digits`, `sign`, `commas` (Python's `format`, half to even, no negative
  zero), `gap`, `anchor` and `edge` (where DecimalNumber keeps its box), and
  `glyphs`: the outlines of 0–9, the minus and the point, comma and plus it
  may need, at the size the film shows them (each a box, up to 256 cubics
  and 64 subpaths). Glyphs count apart from the 32 KiB, at most 64 KiB
  together. These caps await Epo's sign-off too; the exporter's FORMAT.md
  addendum 2 has every rule.
- **Addendum 3, designs.** `kind: "lsystem"`: an `axiom` and up to 16
  `rules` (a letter each; letters and the turtle's `+ - [ ] |`, at most 64,
  brackets closed in order), `depth` in the sliders (floored, kept to
  0–`max_depth`, at most 12), and `angle` (degrees), `step`, `heading` and
  `start` [x, y] in the sliders and `d`, the depth drawn (no slider named
  `d` there). F and G draw a step, f and g move one, + and − turn by the
  angle, | turns round, [ and ] keep and take back the turtle's place and
  heading. No depth up to `max_depth` may grow past 200,000 letters or
  20,000 drawn steps: the server counts them with each letter's rule (the
  counts' matrix, never expanding), so a design that explodes is refused
  at upload. `kind: "ifs"`: 1–8 `maps` (six trees [a, b, c, d, e, f] in the
  sliders: (x, y) → (ax + by + e, cx + dy + f)), a weight tree per map,
  `points` (1–100,000), `skip` (0–1,000) and a `seed`: the chaos game from
  (0, 0), each map picked with mulberry32's next number, so the page draws
  the very points the exporter's `designs.IFS` made. These caps await Epo's
  sign-off; the exporter's `FORMAT.md` (now in its repository) has every rule.
- **Addendum 4, fractals.** `kind: "fractal"` has no `map` and no `style`:
  a `kernel` (`mandelbrot`, `julia`, `newton` or `field`), a `box` [x0, x1,
  y0, y1] in scene units (its image's), a `window` of four trees in the
  sliders (the plane at the box's left, right, bottom and top edges; each
  pixel's middle is its point), 2–16 sRGB `colors` and an `inside` colour.
  Mandelbrot and Julia: `iterations` (1–2,000), `power` 2–8 and `cycle` (the
  iterations a sweep through the colours takes), escaping at |z|² > 256
  and coloured cyclically by the smooth count; Julia has `c`, two trees.
  Newton: 3–9 `coefficients` [re, im] trees (degree 2–8), coloured by the
  angle of the root reached, `inside` where it doesn't converge. Field: `f`
  in x, y and the sliders over a `range`, coloured linearly. Trees that
  aren't finite are no value. These caps await Epo's sign-off; the
  exporter's `FORMAT.md` addendum 4 has every rule.
- **Addendum 5, iterate fractals.** `kernel: "iterate"` brings its own
  formula: complex trees `z0` and `c` in `p` (the pixel's point), `i`, `pi`,
  `e` and the sliders (real), and `step` also in `z`, `c` and `w` (the
  previous z, first 0), each at most 64 nodes. Its ops are `+ - * / neg`,
  `re`, `im`, `conj`, `abs`, `exp`, `sin`, `cos`, `sinh`, `cosh` and `^` to a
  whole number 0–16 or a slider within 0–16 (rounded; no `ln`, `sqrt` or real
  powers, whose branch cuts land differently in f32 and float64). `stop` is
  `{escape: R}` (2–10⁴; tested before each step, a z that isn't finite
  counting as escaped; the smooth count with a `degree`, a whole number or
  slider 2–16, else plain counts) or `{converge: ε, color: count | angle}`
  (10⁻¹⁰–10⁻²; a z that isn't finite stays inside; a |z|² past f32's
  largest counts as not finite in the exporter's numpy too, as on the GPU).
  Iterations × (the step's weighted cost + 25, a slider power at its
  costliest whole number, rounded half to even as the shader rounds) is at
  most 160,000, about 480 ms for a
  1920×1080 settle draw on an M1 (`bench/manim/reports/
  2026-12-03-iterate-gpu-cost.md`). A slider may not be named `z`, `c`, `p`,
  `w`, `i`, `re`, `im` or `conj` beside one. Epo 2026-12-03 took the plan's
  decisions as recommended (human/films.md); the escape, convergence and GPU
  caps await his sign-off. The exporter's `FORMAT.md` addendum 5 has every
  rule.
- **Trees** are a number, a name (the kind's own variable, a slider, `pi`,
  `e`) or `[op, ...args]`: `+` and `*` take two or more, `-`, `/`, `^` two,
  `neg` one, and the functions are the graph rows' (`graph/calls.ts`: sin …
  tanh, exp, ln, log base 10, sqrt, abs, floor, ceil, pow, min, max) plus
  `sign` and `atan2`, one or two arguments as each takes (not the rows'
  `root`, `cot`, `sec`, `csc`). At most 512 nodes (every array, number and
  name) and 32 deep (a lone leaf is 1 deep), and `sliders` and `live` together at most 32 KiB as compact JSON.
  One slider move may evaluate at most 4,000,000 tree nodes over every live
  object, counted at worst before any is drawn (`liveWork`, the server's and
  exporter's alike): each tree's nodes times how often its kind evaluates it
  (a graph's or curve's samples, a Riemann sum's 1000 rectangles, an implicit
  curve's fine cells times 5: a cell's worst is 10, its corner, edge halvings and
  saddle, but the coarse pass leaves most cells untouched, the busiest curve
  measured taking 4.7 and a circle 0.36 (Epo 2026-12-01, ×5); a
  field's arrows, streamlines times steps, a surface's grid corners, once
  otherwise; an L-system's trees once plus its longest string's letters and
  most drawn steps, an IFS's trees once plus 4 a chaos-game iteration), a
  style's trees once per element. About 15 ms of the page's time
  on an M1; a hostile film once froze a tab for 10 s a move without it
  (review 2026-12-01). Signed off by Epo 2026-12-01; the designs' and
  fractals' own costs in it are pending with their addenda (an iterate
  fractal's GPU work has its own cap, above).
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
`livePath` takes (a number: its text laid out as DecimalNumber lays it out,
a minus with its top at the next character's middle, a comma half its height
down, the box's `edge` point at `anchor`; the same text keeps its path): a graph or curve bends through its samples as
`curvePieces` does (Catmull-Rom), broken into subpaths where a sample has
no value (not finite); an area closes each run along y = 0; a rectangle is
four straight cubics. Null is no value (a point or `n` not finite), where
the page keeps what it drew. A 2,000-sample graph builds in about 0.1 ms on
the Mac (10,000 samples 0.5 ms), allocating only the two arrays it returns.

Designs build on the page too (`lsystemBuilder`, `ifsBuilder`). An
L-system's string is made once per depth and kept; each input walks it with
the turtle, a straight cubic a step, a subpath each run of steps without a
move or `]` between them, a step past FAR left out (`livePath`). An IFS's
points go to the engine's `livePoints`, which writes a point cloud's
vertices in place while their count stays and keeps the record's colour and
point size. Measured on the Mac (Node, p50 / p95 of 200 builds): a tree of
4,096 steps 0.26 / 0.74 ms, a Koch curve of 15,625 steps 0.81 / 1.02 ms,
30,000 IFS points 0.25 / 0.28 ms, 100,000 1.24 / 1.33 ms. Dragging each
slider of "Live designs" (input every 8 ms for 3 s, Chrome with WebGPU, at
1,400 and 360 px wide) held 60 frames a second, a frame's gap at most
16.8 ms but for one 33 ms frame.

Fractals are drawn by the page, not the engine (`fractal.ts`). Capy writes
the kernel's WGSL itself from the checked fields (`fractalShader`; authors
never ship shaders): the colours and constants are baked in, a field's
tree becomes an f32 expression (`wgslTree`, its numbers `let`s so WGSL
never refuses a constant expression that overflows, each kept to f32's range
since WGSL refuses a literal past it), an iterate's trees vec2f expressions
(`wgslComplex`: `cmul`, `cdiv`, `cexp`… and `cpow`, which squares and
multiplies, as the exporter's numpy does; a loop of n multiplications took
five times as long on an M1), and the window and a Julia's c, a Newton
polynomial's coefficients or a field's or iterate's sliders are evaluated
each move (`fractalBuilder`) into a uniform buffer. `FractalLayer` puts an
opaque WebGPU canvas over the box (its corners through `toCanvas`, again
once a resized frame is drawn), in the film canvas's pixels (never more
than the film's own), with its own GPU device and pipeline started when
the film's live objects arrive (`prepare`): the first pipeline on a page
took 416 ms to make on an M1, later ones 6–57 ms, so a first slider move no
longer waits for it.
An iterating kernel (all but the field, which is one draw) refines in
batches, each pixel's state kept on the GPU in storage buffers (`stateBytes`:
its status, its z, which holds the colour parameter once coloured, and its w
when the step reads it; 12 or 20 bytes a pixel, 25–41 MB at 1920×1080, held
only while it refines). A compute pass (`advance`) gives each running pixel
the next batch of iterations with the kernel's own maths; the canvas is then
drawn from the state, a running pixel as `inside`. While a slider moves the
drag draw is the first batch (100 iterations); 150 ms after the last move the
refinement continues from it (a still draw, as after a resize, starts with
10). Each batch is submitted once the last is done, sized to 40 ms of GPU
time from the last one's (`nextBatch`, at most four times as many; no stored
calibration); the 10 and the 40 ms await Epo's sign-off. `settled()` (and
`DrawnPlayer.settled`) resolves once the picture is final: the films
preview's `capyFilm.show` waits on it. Measured on an M1
(`bench/manim/reports/2026-12-03-fractal-refine.md`): every final picture
matched the single-pass one pixel for pixel; the mock films refine in one or two
batches of 1–26 ms, as quick as before; a heavy step near the GPU cap at
1920×1080 showed its first refined picture 18 ms after a still draw (was
504 ms) in batches of 39–41 ms, the final one 15% later (580 ms). It covers whatever the film
draws over the box (a limit of drawing beside the engine; the report's
step 9 would put a "shader image" in the engine's draw order). On a 3D
view, a frame without the object, or with no WebGPU or a lost device, the
film's own frame shows; playing or seeking lets it go. Dragging each slider
of "Live fractals" at 1,400 and 360 px held 60 frames a second, no gap over
16.8 ms; the page's picture matched the exporter's numpy picture (the film's
own frame at the film's values, and a zoom of 64 checked against numpy).

The addendum's kinds, as the format has them (the exporter's FORMAT.md
addendum, shared by all three): an implicit curve is traced by the graph
rows' marching squares (`traceRuns` in `graph/curves.ts`, which
`equationRuns` keeps per view; a live curve traces anew on every input) and
each run bent through as a graph is. A field draws one closed outline of
seven straight cubics per arrow, as ManimGX's `Arrow` is shaped (a tip at
most a quarter of its length and as wide as long, a shaft at most a
twentieth), in the record of the first arrow's tip, so every arrow takes
that one's paint unless its style colours each arrow (a field coloured by
its vectors' lengths gets that style from the exporter, as a two-colour
Riemann sum gets its gradient; one whose rectangles `show_signed_area`
inverts below the axis keeps one paint, the exporter saying so). Streamlines step by Euler, as
ManimGX's `StreamLines` does, from each start until the box or `steps`.
Both surfaces are a plain mesh on their grid through the engine's
`liveMesh` (vertex (i, j) at i·(ny + 1) + j, two triangles a cell as
ManimGX's `grid_triangles`, normals from the differences along each way, a
cell with a corner of no value left out), not ManimGX's spline-refined
faces, and without their faces' edges; with a `colormap` each vertex's u is
its height's place on the record's 256-texel colormap (ManimGX's
`set_fill_by_value`), so the film's own colours follow. The mesh's arrays
are the builder's, written again on each input, and its triangles go to the
engine only when the cells drawn change; otherwise the engine rewrites the
vertices in place. Measured on the Mac (Node, p50 / p95 of 200 builds): an
implicit curve on 160×120 cells 0.54 / 0.8 ms (200×100: 0.9 / 1.3 ms), a
30×30 field 0.15 / 0.3 ms, 60 streamlines of 200 steps 0.3 / 0.7 ms, a
100×100 surface 0.64 / 0.72 ms (parametric 0.83 / 1.24 ms): under the 2 ms
past which a Worker would pay, so they build on the page. Dragging each of
the mock films' slides below (input every 8 ms for 3 s, in Chrome with
WebGPU, at 1,400 and 360 px wide) held 60 frames a second, a frame's gap at
most 16.8 ms but one 50 ms frame once on the parametric surface.

A style compiles as the trees do (`styleBuilder`): what reads no element
variable goes to the engine's `liveStyle` (fill and stroke RGBA and the
stroke's width, NaN keeping the record's), what does to `liveColors`, a
row per element (rectangle or arrow, each a subpath) from the elements the
path last drew; the engine draws each subpath of a coloured part as a record
of its own (a path each, made again only when the path changes) and applies
both to the record before paint, so the Paper theme turns them as it turns
the film's colours. A slider only a style reads never builds the path
again. Gradients mix as ManimGX's do (OKLab with its matrices for
`color_gradient`, a plain sRGB mix for fields), within 1e-6 of its colours.
Measured on the Mac under other sessions' load (Node, p50 / p95): 200
Riemann rectangles' path 0.04 / 0.11 ms, with their gradient rows 0.26 /
0.77 ms; a 12×6 field's path and rows by length 0.05 / 0.11 ms; a number's
text and path 0.005 / 0.07 ms (from a 400-sample area 0.01 / 0.05 ms); in
the engine (native, release) a 200-rectangle path 0.09 ms, 0.12 ms coloured
(200 pieces), new rows alone under a microsecond, the 200 records made per
frame 4 µs. Dragging each slider of the re-exported slides and of "Live
styles" (as for the addendum's) held 60 frames a second at 1,400 and 360 px,
a frame's gap at most 16.8 ms, once the Mac was quiet (under other sessions'
load the same runs fell to 14–55 frames a second).

On the page (Epo 2026-11-29 picked B of `artifacts/2026-11-29-film-slider-mocks.html`):
once the film has stopped at the end of a slide (or of a film without
slides), the sliders appear in a floating panel in the film's bottom-left
corner. Each row shows a label, a range and the value at `digits` precision.
The chevron folds the panel into a "Show sliders" button. Both use the app's
overlay colors and the slider tracks use its accent. On narrow films the
panel starts folded. It scrolls if the rows exceed the available height. A slider without a
`section` shows on the last slide, the one frame its `value` describes.
Captions move to the top while it shows. A value is kept at its `digits`
(what shows is what is drawn); arrows step a hundredth of the range, Page
keys a tenth, Home and End its ends. Dragging one (`DrawnPlayer.slide`)
pauses the film and, on the next frame (input comes faster than frames),
draws again every live object that reads a moved slider: a point is posed by
the difference between its place at the value and at the film's own, any
other kind's part gets its new path (`livePath`) and, the first time it is
drawn, its `hide` parts are hidden; its style follows (`liveStyle`,
`liveColors`). A press on the film takes the topmost object its viewer may
hold among all those under it (the engine's `pickAll`): an object tagged
only to be drawn live is part of the picture, so a live area over a
draggable dot lets the dot be taken. A sample past 100 scene units has no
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
drawn across; "Riemann gradient, kept", a sum of up to 200 rectangles keeping
its blue-to-yellow gradient as n moves; "The number follows", the film's own
"b = 0.50" written again in its font as b moves; "The dot under the area", a
live area over a dot that can still be grabbed; whole-number curves on two
sliders);
"Live slider, no slides.cmv", whose slider shows at the film's end; "Live
curves and fields.cmv", a slide each for an implicit curve (its loops part
and join), a vector field and streamlines; and "Live surfaces.cmv", a
surface coloured by height and a twisted strip (its faces' edges go while
it is live); and "Live styles.cmv" (Epo 2026-11-30), "Style trees" (a
graph's colour along a gradient and its width, an area's opacity, a ring's
width and fill, a dot's colour from three trees, and a number showing the
area's signed size) and "Field colours" (a field coloured by its vectors'
lengths as it turns); and "Live designs.cmv" (addendum 3), "Branching tree"
(an L-system's angle and depth), "Koch snowflake" (grown to depth 5, its
angle bent) and "Barnsley fern" (an IFS of 30,000 points, its fronds bent);
and "Live fractals.cmv" (addendum 4), "Julia set" (c's two parts), "Mandelbrot
zoom" (up to 4,096 times into the seahorse valley), "Newton basins" (z³ +
(p + qi)z − 1) and "Colour field" (sin(kx)cos(ky) + x/4); and "Live fractals
2.cmv" (addendum 5), "Burning Ship" (its power), "Multicorn" (conj(z)^m + c),
"Phoenix" (z² + 0.5667 + kw) and "Nova" (z − a(z³ − 1)/3z² + c, converging). Their scenes are in
`bench/manim/fixtures/live/`.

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
