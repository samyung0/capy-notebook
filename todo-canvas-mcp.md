# Canvas over MCP: agents read and draw on canvases

**Status:** phases 1–4 built on 2026-12-05 on branch `claude/canvas-mcp` (committed, not pushed), on top of `claude/mcp-upload-image-rules`, which lands first. Phase 5 (D7) needs mocks first.

**What Epo asked for** (via the MCP feature session):
- canvas AI, meaning agents that read a drawing board and add to it;
- for MCP clients, drawing through a UI shown inside the client, if MCP Apps make that possible.

**Scope (Epo 2026-12-05):** "its fine to only pass the tools/canvas to mcp, the in chat agent prompt length is quite long already, no need to support for now". So this plan covers MCP only. The in-app chat agent gets no canvas tools.

**Decided (Epo 2026-12-05):**
- **D1.** Agents read and write the board as element JSON, and collab reads and writes it in Rust. No V8. ("sure", asked: "Rewrite the plan around agent-written element JSON in Rust?")
- **D2.** `view_pages` doesn't take canvases. The agent reads the board as text, like Miro and Excalidraw. ("i dont think we need to support view pages for canvas? send as text like miro/excalidraw")
- **D3.** A light viewer inside the client redraws the board after each edit. There's no live co-editing between the person and the agent. ("not need to be live/coediting between person or agent, just the light live viewer that redraws after edits")
- **D4.** The agent may add every kind except freehand strokes, guided by a format reference. ("why not all? if we give enough guide/doc its basically just all json right? (free hand stroke i do agree shouldnt need to be added) what about e.g. linking quiz/flashcards/graphs/coordinate planes/gifs etc")
- **D5.** The agent may change and remove what people drew, with operations like notes': add, edit, replace and remove. ("just like notes we have remove/edit/replace etc for opertions so 5 yes")
- **D6.** Both personal and workspace canvases. ("i say both personal/workspace canvas")
- **D8.** Agents don't place KLIPY GIFs or stickers. They can move or remove ones a person placed. ("skip the klipy gif then probably not important")
- **D9.** The recommended answers to the rest ("yes on rest"):
  - `create_canvas`, plus canvases in `list_files`;
  - the viewer draws plane labels and formulas, and comes before the quiz and flashcard players D16 queued;
  - 50 ops a call, with the editors' caps and the 4 MiB board cap. Reads take the read rate class, edits the write class;
  - two new tools, bringing the total from 32 to 34.
- **D7, after this plan:** a teacher's question Canvas can start from an existing canvas. Question boards have their own size limit and fewer kinds, so this needs its own UI and checks. ("ideally after this make it so that the teacher canvas can choose existing canvas (the size limitation is a bit different so we need additional UI/checks)")

## 1. Where things stand

**Canvases are refused at every layer:**
- Go: `fetch.go:74` answers "Canvases cannot be read yet".
- Python: `mcp.py:394`, `:1257`.
- Rust: `CANVAS_REFUSED`, `edits.rs:412`.
- `list_files` doesn't list canvases, which have their own list (`items.go:65`).
- Epo set this on 2026-12-01 (D26): "canvases out until agents support them".

**How a board is stored:**
- A canvas is a BlockSuite Yjs document in a format-light room (`collaboration-rs/crates/server/src/board.rs`). The server reads only image ids.
- Elements (shape, text, connector, plane, formula, chart and the rest) are Yjs maps in the surface block. Note cards and placed quiz, set and link cards are blocks.
- **What each element may hold, key by key, is a table in TypeScript only:** `boardRules.ts` (811 lines). The browser checks every board against it as the board opens and as peers write. The room checks no content (Epo 2026-11-22). The element types per board come from the Go board catalog (`server/internal/boardcatalog` → `src/api/board.generated.ts`).
- A stored element is already plain JSON, and most keys are optional. A shape, for example, has `type`, `shapeType` and `xywh` (a JSON string) as required keys. Optional keys include `text` (Yjs text), `fillColor`, `strokeColor`, `strokeWidth`, `fontSize`, `rotate` and `index` (z-order).
- A plane's graph elements use the graph model that TS, Go and Rust already validate for quizzes and notes.
- Canvases belong to a workspace or to a person. Each is private to its creator until shared (`huma_canvas.go`).

**Earlier decisions that apply:**
- D14: MCP edits have no Undo. The agent reverses its own edit.
- D9: MCP edits follow the app's permissions.
- D16: MCP Apps come after v1. The quiz and flashcard players were first in line.

**How a note edit works today, which canvases copy:**
1. An MCP write reaches Rust `/internal/documents/edit`.
2. `edit_material` builds the edit on a scratch Yjs doc: the stored state plus a snapshot of the live room, under a fresh client id.
3. `RoomCmd::AgentEdit` hands it to the live room, which admits it through the same checks as a person's update. A stale target refuses the whole call.

**What other canvas apps do over MCP (checked 2026-12-05):**

| App | Agent writes | Agent reads | Converted and saved |
|---|---|---|---|
| Excalidraw (official MCP App) | Excalidraw element JSON, defaults left out, a `label` shorthand | element JSON. The App sends the model only a text diff of the person's edits (`updateModelContext`) | in the App's frame in the client; saved as a 30-day checkpoint |
| tldraw (official MCP App, 2026-03) | create, edit and delete shape tools (format unpublished) | "the current state of the canvas" as chat context | in the App's frame |
| Miro | SVG, matched on `data-miro-id`; an update is a diff against the live board | `canvas_read_as_svg` | Miro's server. Its DSL tools (`diagram_*`, `layout_*`, `doc_*`) were removed |
| Figma | Plugin API JavaScript (`use_figma`) | `get_metadata` XML outline, `get_screenshot` | inside Figma |
| draw.io | XML, CSV or Mermaid | n/a | draw.io's editor |

**MCP Apps:**
- The spec has been stable since 2026-01-26.
- Clients that support it (mcpclients.dev, checked Oct–Nov 2026): Claude web and desktop, ChatGPT, VS Code Copilot, Cursor and Goose. Codex and Claude Code don't; Claude mobile isn't confirmed.
- Capy's Go SDK (v1.9.0) supports resources, tool `_meta` and the extensions capability. Capy uses none of them yet.
- **The model never sees the App's pixels.** An App can send it content through `ui/update-model-context`. The host "SHOULD provide the context to the model in future turns" and "MAY defer" it to the next user message. The spec doesn't say whether images are passed on.

## 2. Design

### 2.1 The agent's element JSON

**The agent's records use the stored keys, with three changes:**
- `x`, `y`, `w` and `h` as numbers, instead of the stored `xywh` string;
- text as a plain string, which collab stores as Yjs text;
- no `id`, `index` or `seed` when adding. Collab gives each new element an id and a z-order key after the elements it's added with.

Default keys are left out, as in Excalidraw. For example:

```json
{"type":"shape","shapeType":"rect","x":40,"y":40,"w":120,"h":60,"text":"Base","fillColor":"blue"}
{"type":"connector","source":{"id":"e1"},"target":{"id":"e2"},"mode":0}
{"type":"formula","x":200,"y":40,"w":160,"h":40,"latex":"\\frac{1}{2}bh"}
{"type":"plane","x":0,"y":120,"w":320,"h":240,"x0":0,"y0":0,"ppu":20,"elements":[...graph elements...]}
```

Cards and images are blocks, and collab writes them as such:

```json
{"type":"note","x":0,"y":400,"w":240,"h":120,"background":"yellow","blocks":[{"type":"h3","text":"Given"},{"type":"bulleted","text":"AB = 5 cm"}]}
{"type":"material","x":300,"y":400,"w":200,"h":120,"kind":"quiz","materialId":"mat_..."}
{"type":"link","x":520,"y":400,"w":240,"h":140,"url":"https://www.youtube.com/watch?v=..."}
{"type":"picture","x":0,"y":0,"w":96,"h":96,"kind":"emoji","ref":"1f600"}
{"type":"image","x":0,"y":0,"w":320,"h":200,"asset":"<asset id from create_upload_link>"}
{"type":"mindmap","style":"...","layoutType":"right","nodes":[{"text":"Triangles"},{"text":"Area","parent":0}]}
```

**What each kind needs:**
- **Note card:** paragraphs, headings and lists as plain text, without inline formatting in v1. Images inside a note card work as below.
- **Material card:** a quiz, set or film the caller can open (the card's kinds are `quiz`, `flashcards` and `film`). Collab fills in the title.
- **Link card:** any web address. A YouTube address plays in place.
- **Graphs:** these are a plane's graph elements (points, segments, angles, arcs, functions), in the graph model quizzes and notes use.
- **Mind map:** its nodes are shapes. The editor lays nodes out and collab can't, so the agent gives each node's box. The browser check in §3 confirms the editor takes and re-lays an agent's map.
- **Uploaded image:** the image must be the canvas's own asset. So `create_upload_link` takes a canvas as `material_id`, images only, within the board's caps: 10 images, 1 MiB each.
- **Emoji:** a code from the catalog's list.
- **KLIPY GIF or sticker:** not placed by agents (D8). The agent reads one a person placed as a record with its label, and may move or remove it.

### 2.2 One key table, generated for TS and Rust

- **Move the key table into the Go board catalog.** This is the per-type keys from `boardRules`: required or optional, enums and limits. Generate both `board.generated.ts` (which `boardRules` reads) and a Rust file (which collab's writer reads) from it, as the embed catalog already generates JSON, TS and Rust.
- The browser and collab then check one table, and the two can't drift.
- Plane elements reuse the graph model's existing Rust checks.
- Checks for kinds agents don't write in v1 stay in TS until they do: freehand strokes' points, stickers and media, and mind maps.

### 2.3 Collab (Rust)

**A board module next to the notes code:**
- **Reader:** Yjs → records, in z-order. A `seen` hash per element and a `version` for the board.
- **Writer:** records → Yjs maps and blocks on the scratch doc. It checks each against the generated table, then hands the edit over through `AgentEdit` admission, as notes do.
- **Z-order keys** use BlockSuite's fractional-index format, so the editor can keep placing between them.

A stale `seen` refuses the call and shows the element as it is now, like `edit_document`'s expected text.

### 2.4 Tools

- **`fetch(canvas)`:** JSON pages of at most 36 KB, with a cursor.
  - Board info: bounds, element count, `version`.
  - One record per element, with its id and `seen`.
  - Freehand strokes give their box and point count, never their points.
  - Images give their asset id.
- **`list_files`** lists canvases, with kind `canvas`.
- **`edit_canvas`**, new: at most 50 ops, named like `edit_document`'s (D5).
  - `add`: records without ids. The answer gives the new ids.
  - `edit`: an id, its `seen` and the changed keys.
  - `replace`: an id, its `seen` and a whole new record. The new one takes its place in z-order.
  - `remove`: ids with their `seen`.
  - Kinds (D4): every kind in §2.1, plus groups, and solids once the geometry round lands. Freehand strokes and KLIPY pictures are never added (D8). The agent can still move or remove ones a person placed.
- **A canvas format reference** for the agent, like Excalidraw's `read_me`: every kind's keys, colours, emoji codes and limits. Each kind's keys and limits are generated from the same key table, so they can't drift.
  - **Where:** MCP's guide tool. `get_guide` is on `claude/mcp-upload-image-rules`, not yet handed over; it serves one page per topic (today `notes`, `quizzes`, `flashcards`, `uploads`).
  - **Split into pages** (Epo 2026-12-05: "maybe split the doc/guide if its getting too large/complex"), so an agent reads only what its figure needs:
    - `canvas`: reading a board, records, ids and `seen`, the four ops, coordinates and z-order, colours, limits, and which page covers each kind;
    - `canvas-shapes`: shapes, text, connectors and groups;
    - `canvas-math`: planes and their graph elements, formulas, charts, and solids once they land;
    - `canvas-cards`: note cards, quiz, set and film cards, link cards, images (with `create_upload_link`) and emoji;
    - `canvas-mindmaps`: nodes, parents and boxes.
  - `fetch` on a canvas, `edit_canvas` and `create_canvas` name the `canvas` page in their descriptions.
  - If `get_guide` hasn't landed by phase 2, it lands first.
  - The tool count is 34 without `get_guide`, or 35 with it.
- **`create_canvas`**, new: empty, or with first ops. It uses the existing canvas route, and Rust already holds a board's first state (`model.rs:21`).
- **`view_pages`** doesn't take canvases (D2).
- **Limits:** the editors' caps (plane elements, chart bars, LaTeX length), the 4 MiB board cap and the room's 2 s work cap. Rate classes: `fetch` is read; `edit_canvas` and `create_canvas` are write.
- **When a person and the agent edit at once:** Yjs merges the two by key, as with notes.

**Outside collab:**
- **Go gateway:**
  - the two tools;
  - canvases in `fetch` and `list_files`;
  - app routes for reading and editing a board, which call new collab endpoints. MCP tools call app routes in-process as the user, so a canvas's own checks apply: private until shared, the caller's role, storage full.
- **Python:** `edit_document`'s refusal of a canvas points to `edit_canvas`.
- **No new service and no V8.**

### 2.5 The viewer App (D3)

- `fetch`, `edit_canvas` and `create_canvas` carry `_meta.ui.resourceUri = ui://capy/canvas`. Go serves the page as an MCP resource.
- **The page** is a small bundle with our own `drawBoardPreview`. It runs in the client's frame and never loads BlockSuite.
  - After each tool result, it calls an app-only tool (`visibility: ["app"]`, hidden from the model). That tool returns the board's saved state, and the page redraws.
  - It has an **Open in Capy** button (`ui/open-link`).
  - It's view-only, with no room connection, and the model sees none of it.
- **Where it shows:** Claude web and desktop, ChatGPT, VS Code Copilot, Cursor and Goose. Codex and Claude Code get the JSON and the canvas link only.
- **What the preview leaves out today** (made for lists): plane labels and formulas, LaTeX shown as source, link cards, emoji and mind maps' lines. The viewer is where a person checks the agent's figure, so it adds them (D9). Images and GIFs stay grey boxes: the page fetches nothing.
- The resource, the extension capability, CSP and host tests are also what the queued quiz and flashcard players need.

## 3. Phases

| Phase | What | Mainly touches |
|---|---|---|
| 1 | Key table into the Go board catalog, generated for TS and Rust; `boardRules` reads the generated table | `boardcatalog`, `server/cmd/openapi`, `boardRules.ts`, collab |
| 2 | Read: the Rust reader, `fetch` and `list_files` for canvases, MCP wording and blind tests | collab board module, `fetch.go`, `items.go`, `agenttools` |
| 3 | Write: the Rust writer, `edit_canvas`, `create_canvas`, board agent edits with stale refusals | collab `edits.rs`, `room.rs`, Go routes |
| 4 | Viewer App in Claude, ChatGPT and VS Code | `mcpserver` resources and capabilities, viewer bundle |
| 5, after (D7) | A question's Canvas part starts from an existing canvas: a picker in the question editor, a copy into the quiz's board asset, and checks for what a question board holds | question editor, `boardRules` question board, quiz board assets |

**What D7 has to handle:**
- Question boards hold no mind maps and no material, link or picture cards (board catalog).
- A question board has its own size limit, smaller than the workspace canvas's 4 MiB.
- So copying a canvas has to show what won't come across, or what's too big, before the teacher confirms. This needs mocks first.

**Checks for every phase:**
- a corpus test that runs `boardRules` over everything the Rust writer makes;
- a Playwright open of agent-written boards in the real editor, with no placeholders and no console errors;
- a blind agent test that draws a question figure from the JSON alone;
- a reviewer subagent.

## 4. Open questions

None. Every question was decided on 2026-12-05 (D1–D9 above).

## 5. Sources

- MCP Apps spec: https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx
- Client support: https://mcpclients.dev/ and https://www.devmoment.dev/journal/mcp-apps-field-log-2026
- Excalidraw MCP App: https://github.com/excalidraw/excalidraw-mcp
- tldraw MCP App: https://tldraw.dev/blog/tldraw-mcp-app
- Miro MCP tools: https://developers.miro.com/docs/miro-mcp-tools
- Figma write to canvas: https://developers.figma.com/docs/figma-mcp-server/write-to-canvas
- draw.io MCP: https://github.com/jgraph/drawio-mcp

## 6. Build contract (2026-12-05, branch `claude/canvas-mcp`)

The branch is based on `claude/mcp-upload-image-rules`, which has `get_guide`. That branch lands first. Every part below is built to this contract.

### 6.1 The key table (Go board catalog → TS + Rust)

`server/internal/boardcatalog` gains:
- `Enums`: BlockSuite's enums, moved from `boardRules.ts` `ENUMS`, plus `chartKind: ["bar","pie"]`;
- `Keys`: every element type's and block flavour's stored keys.

`pnpm gen:openapi` writes them into `src/api/board.generated.ts` and into a new generated Rust file, `collaboration-rs/crates/server/src/board_catalog.rs`.

**One key** is `{name, required, unset, value}`:
- `name`: the stored key. Blocks use their stored names (`prop:xywh`, `meta:createdAt`, `sys:id`).
- `unset`: may hold `undefined`, for BlockSuite's undefined-default props.
- `value`: one of these names, and only these:
  - **plain values:** `string`, `number`, `positive`, `boolean`, `colour`, `place` (the `"[x,y,w,h]"` string), `box` (4 numbers), `pair` (2 numbers), `booleans` (an object of booleans), `maxWidth` (`false` or a number), `listOrder` (`null` or a number), `axisMax`;
  - **parameterised:** `enum:<name>`, `upTo:<LIMIT>`;
  - **ids and Yjs values:** `id` (equals its key), `text` (Yjs text), `strokePoints` (bytes), `children` (block child ids), `surfaceElements`;
  - **shaped plain values:** `connection`, `shadow`, `labelStyle`, `labelOffset`, `labelConstraints`;
  - **keyed lists:** `keyed:<LIMIT>:<item>`, where item is `graphElement`, `bar`, `pieLabel` or `spoke`;
  - **maps:** `groupChildren` (id → true), `mindmapChildren`, `booleanMap` (id → boolean);
  - **note parts:** `background`, `edgeless` (the note's nested style);
  - **card checks:** `card:link`, `card:material` and `card:picture`, which check a card's keys together.
- `ELEMENTS_MAX` (the plane's graph elements, `fieldlimits.QuestionGraphElements`) joins `Limits`.

**`boardRules.ts`** builds its tables from the generated keys and a map from each value name to its TS rule. That map is typed exhaustively, so a name added in Go fails the type check. Behaviour stays exactly as today: its tests and the corpus test pass unchanged.

**The generated Rust API:**
```rust
pub struct Key { pub name: &'static str, pub required: bool, pub unset: bool, pub value: &'static str }
pub struct Element { pub kind: &'static str, pub boards: &'static [&'static str], pub keys: &'static [Key] }
pub struct Block { pub flavour: &'static str, pub parents: &'static [&'static str], pub boards: &'static [&'static str], pub keys: &'static [Key] }
pub enum EnumValue { Str(&'static str), Int(i64) }
pub const ELEMENTS: &[Element];
pub const BLOCKS: &[Block];
pub const ENUMS: &[(&str, &[EnumValue])];
pub const EMOJI: &[&str];
pub mod limits { pub const LATEX_MAX: i64 = ...; /* every Limits entry */ }
```

### 6.2 The agent's records (collab reads and writes them)

**Element records:** `{"id","type","seen", ...stored keys}`, with these changes:
- `xywh` becomes `x`, `y`, `w`, `h` (numbers);
- text-valued keys (`text`, a group's `title`) are plain strings, and formatting is dropped on read;
- `index`, `seed` and `comments` are left out; the record list's order is the z-order;
- `lockedBySelf: true` becomes `"locked": true`;
- keyed lists (a plane's `elements`; a chart's `bars`, `labels`, `spokes`) are arrays in order, of the items (each with its `id`);
- a group's `children` is an array of ids;
- a mind map's `children` becomes `nodes: [{id, parent?, collapsed?}]` in order;
- strokes (`brush`, `highlighter`) leave out `points` and give `pointCount`.

**Surface block records:**
- **note:** `{"type":"note", x, y, w, h, background?, blocks:[...]}`. Each block is one of:
  - `{"type": "paragraph"|"quote"|"h1".."h6", "text", children?}` → `affine:paragraph`, with `prop:type` `text` for `paragraph`;
  - `{"type": "bulleted"|"numbered"|"todo"|"toggle", "text", "checked"?, children?}` → `affine:list`;
  - `{"type":"image", "asset", "caption"?}` → `affine:image`.
- **image:** `{"type":"image", x, y, w, h, "asset", "caption"?}` → `affine:image` under the surface (`prop:sourceId` = asset).
- **material:** `{"type":"material", x, y, w, h, "kind":"quiz"|"flashcards"|"film", "materialId", "title"}`. Go fills in `title`.
- **link:** `{"type":"link", x, y, w, h, "url"}`. Collab derives `videoId` with the same YouTube pattern as `youtubeUrl.ts`.
- **picture:** `{"type":"picture", x, y, w, h, "kind":"emoji"|"klipy", "ref", "label"}`. An add takes `emoji` only, and collab fills in `label` (the emoji's character).
- Cards also read `rotate`.

**Other fields:**
- `seen`: the first 16 hex characters of a SHA-256 of the record's full stored content (a note's whole subtree).
- **Board read:** `{"version", "bounds": {x,y,w,h}|null, "count", "records": [...]}`, in z-order. Elements and surface blocks share BlockSuite's `index` order. `version` is a hash of the board's state vector.

### 6.3 The agent's ops

At most 50 per call, applied in order, all or nothing:
- `{"op":"add", "record":{...}}`
  - `id` is optional: agent-chosen if it matches `^[A-Za-z0-9_-]{1,128}$` and is unused, else generated.
  - A new record goes on top, after the current highest index.
  - Strokes and `klipy` pictures are refused.
- `{"op":"edit", "id", "seen", "set":{key: value|null}}`
  - `null` drops an optional key.
  - Partial `x/y/w/h` merge with the current box.
  - `text` replaces the whole text.
  - `blocks`, `nodes`, `children` and keyed lists replace the whole value. A keyed list keeps the entries whose ids stay.
- `{"op":"replace", "id", "seen", "record":{...}}`: a new record under the same id, in the old one's z-order place.
- `{"op":"remove", "id", "seen"}`: refused while a connector end, a group or a mind map still names the id, unless the same call removes or changes those too.

**Refusals:**
- A `seen` that doesn't match refuses the whole call with code `stale` and the current records.
- A missing id refuses with `not_found`.
- A locked element refuses `edit`, `replace` and `remove`.
- A freehand stroke is moved and turned, never resized: an `edit` changing its `w`, `h` or `lineWidth`, or any `replace` of it, refuses with `invalid_input`. BlockSuite fits a stroke's points to a new size only for a person's own change, never for an update it receives.
- A mind map left with no nodes refuses with `invalid_input`: the browser's `mindmapNodesFit` wants its root, and draws one without as a placeholder.

**What's written:** every written element and block is checked against the generated key table and its value rules before the update leaves collab. The room's own caps still apply (4 MiB, the 2 s work cap).

**The answer:** `{"version", "records": [{"id","type","seen"}], "removed": [ids]}`.

### 6.4 Collab's internal routes

These use the same secret as `/internal/documents/*`.
- `POST /internal/boards/read` `{"actor_user_id","material_id","state":false}` → the board read from §6.2.
  - With `"state": true` it returns `{"version","state":"<base64 Yjs update of the whole board>"}`, which is what `drawBoardPreview` takes.
  - It needs read access, and reads the live room's state when the room is loaded.
  - A loaded room that doesn't answer within 10 s refuses the read or edit with 409 `unavailable_target` (try again shortly), never answering from the stored board, which lacks the room's unsaved updates. The stored board answers only when no room is loaded.
- `POST /internal/boards/edit` `{"actor_user_id","material_id","operation":{"id","request_hash"},"ops":[...]}` → the answer from §6.3.
  - It needs write access.
  - It's admitted as an agent edit, as a person's update would be, and loads the room if needed.
  - A board with no stored state starts from `BOARD_FIRST_STATE`.
  - A retry of the same operation id gets the first answer.
  - A canvas's edits take turns from their snapshot to their admission (an in-process lock by material: collab runs as one process), so two calls adding one id, or passing one `seen`, never both land. A person's updates meanwhile are not waited for; the `seen` of each record an op names covers them.

### 6.5 Gateway and MCP

- **Store:** `ReadCanvasBoard` and `EditCanvasBoard` call those routes.
- **`fetch`** on a canvas returns the board read, paged at 36 KB with a cursor.
- **`list_files`** lists canvases (kind `canvas`). This is MCP only; the app's Files page is unchanged.
- **`edit_canvas`** `{file_id, ops}` and **`create_canvas`** `{title, workspace_id|"none", ops?}` are new. Their descriptions point to the `get_guide` page `canvas`.
- **Material cards:** Go checks the caller can open the material and that its kind fits, then fills in `title`.
- **Images:** Go checks each `asset` is the canvas's own image asset (`CanvasImageAssets`).
- **`create_upload_link`** takes a canvas as `material_id`, for images only.
- **Rate classes:** read for `fetch`, write for the two new tools.
- **Python:** `edit_document`'s canvas refusal says to use `edit_canvas`.

### 6.6 Viewer and guide pages

- **App-only tool:** `view_canvas` `{file_id}`, with `_meta.ui.visibility: ["app"]`, returns `{state, title}` to the App only.
- **Resource:** `ui://capy/canvas` (`text/html;profile=mcp-app`). The server advertises the `io.modelcontextprotocol/ui` extension.
- **Which tools show it:** `edit_canvas` and `create_canvas` carry `_meta.ui.resourceUri`. `fetch` doesn't, because a tool's UI shows on every call and `fetch` reads every kind of item.
- **The page:** draws `drawBoardPreview` from `view_canvas`'s state, with plane labels and formulas, and has an Open in Capy button (`ui/open-link`).
- **Guide pages:** `canvas`, `canvas-shapes`, `canvas-math`, `canvas-cards` and `canvas-mindmaps`, in `server/internal/mcpserver/guides/`. Their key lists and limits come from the catalog.

## 7. Geometry over MCP (2026-12-07, after `claude/canvas-geometry-95f2d4`)

The canvas-geometry branch merged into this branch. Its keys sit in the board catalog: a shape's `corners`, `from`, `marks` and `marksFrame`, and the `solid` element. Epo's picks ("Yes, all recommended"; recorded in `human/mcp.md`):

- **Q1. Rust checks the geometry keys** as `boardRules` does:
  - polygon corners, marks frame, shape marks counted per shape type, and "a polygon has corners";
  - solid form, marks and pitch.
  - An added shape or solid gets an empty marks map, and a solid gets the model's defaults.
  - A write bringing a solid past 32 marks in view is refused.
- **Q2. Collab places ruled points.** After an add or replace of a plane or shape, or an edit setting its `elements` or `marks`, it puts every point with a rule where the rule says. This matches `rules.ts` `settle`; on a shape it runs in the figure's frame. A shared TS/Rust fixture holds the two equal.
- **Q3. A `canvas-geometry` get_guide page** covers shape figures, own-corner and regular polygons, rules, and solids. `canvas-shapes` and `canvas-math` point to it, and `canvas-math` lists the plane elements' geometry fields.
- **Q4. Agents write a solid's marks as stored refs**: part, corner, edge and face numbers, with the guide's numbering per kind.
- **Q5. The viewer draws a shape's labels.**
- **Q6. The blind-test harness stays uncommitted.**

Findings and the blind-test plan: the session notes `canvas-mcp-geometry-plan.md`.

Built on this branch (2026-12-07). Collab also refuses what settling would drop from the agent's own write: a rule naming a missing element, removing what a rule stands on, a rule on a ready-made point or beside a number `at`, a ready-made point away from its place, a new mark on another shape type. People's merged leftovers are settled as the editor settles them. Blind tests (10 runs, no refusals, every board opens with no misfit): `canvas-mcp-geometry-blind-tests.md` in the session notes.

A right angle at a ruled point now draws its square (`graph/draw.ts` takes 90° within 1e-3 rad, Epo 2026-12-07 "Yes, fix it"; ruled points are stored to 1e-4). Open: a `lineFace` drop inside a solid draws solid.
