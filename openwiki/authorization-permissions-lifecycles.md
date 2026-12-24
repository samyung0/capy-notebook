---
type: Backend
title: "Authorization, Permissions, and Lifecycles"
description: "Authorization roles, account lifecycle gates, storage ownership, and file cleanup behavior across workspaces and materials."
tags: [backend, authorization, permissions, lifecycle, storage, quota, files]
---

# Authorization, permissions, and lifecycles

This page documents the authorization behavior implemented as of 2026-09-08.

Authorization is the intersection of four independent questions:

1. **Visibility:** is the resource private, shared by link, or public?
2. **Role:** is the requester an owner, explicit workspace member, signed-in
   shared visitor, or anonymous visitor?
3. **Actor lifecycle:** may the signed-in user still hold a session and perform
   this category of mutation?
4. **Storage ownership:** whose quota is charged if the operation adds bytes?

Passing one layer does not bypass another. For example, an editor has permission
to upload, but the upload is still refused when the uploader's own quota
cannot accept it (uploader pays, Sam 2026-10-18).

## Permission matrix

Membership roles are `owner`, `editor`, `viewer`. A link/public workspace also
carries a `shareRole` of `editor` or `viewer` that applies to every signed-in
nonmember of a public workspace, and to a nonmember of a link workspace once
it has presented the signed link (see Link and public workspaces). A caller's **effective role** is the more permissive of their
membership and the share role. Content authority follows the effective role;
workspace settings and membership follow persisted membership only. Migration
`0032_workspace_editor_viewer_roles.sql` applies these role constraints and ACL
triggers to existing databases; unsupported persisted roles fail migration
validation instead of being remapped.

| Capability                                                                                  | Owner | Editor member | Link/public editor | Viewer member | Link/public viewer | Anonymous    |
| ------------------------------------------------------------------------------------------- | ----- | ------------- | ------------------ | ------------- | ------------------ | ------------ |
| Read materials and files, download sources, use workspace chat                              | Yes   | Yes           | Yes                | Yes           | Yes                | Summary only |
| Edit material document content (collaboration `write`)                                      | Yes   | Yes           | Yes                | No            | No                 | No           |
| Create and edit comments; delete **own** comments                                           | Yes   | Yes           | Yes                | No            | No                 | No           |
| Delete **another user's** comment or discussion                                             | Yes   | No            | No                 | No            | No                 | No           |
| Topics, upload/rename/move/delete files, material metadata and delete, generate materials | Yes   | Yes           | Yes                | No            | No                 | No           |
| See items hidden from members; hide or show an item ([Hidden from members](#hidden-from-members)) | Yes   | Yes           | Yes                | No            | No                 | No           |
| Workspace name, description, tags, privacy, `shareRole`, statistics                  | Yes   | Yes           | No                 | No            | No                 | No           |
| Invite/remove members, change roles, delete or transfer the workspace                       | Yes   | No            | No                 | No            | No                 | No           |
| Leave the workspace (remove its own member row)                                             | No    | Yes           | No                 | Yes           | No                 | No           |
| Member roster (`userId`, `name`, `avatarUrl`, `role`; never email)                          | Yes   | Yes           | No                 | Yes           | No                 | No           |
| Mention directory (`userId`, `name`, `avatarUrl`)                                           | Yes   | Yes           | Yes                | No            | No                 | No           |
| Choose the workspace's kind, class or personal, when making it; it is fixed after (below)    | Yes   | No            | No                 | No            | No                 | No           |
| Clone the workspace (a class: [viewers don't](#class-clones))                               | Yes   | Yes           | Yes                | Yes           | No                 | No           |
| Clone one of its files or materials (into a workspace the cloner edits, or standalone; a class: [viewers don't](#class-clones)) | Yes   | Yes           | Yes                | Yes           | No                 | No           |
| Clone a standalone link/public quiz, flashcards, or material                                | Yes   | —             | —                  | —             | Yes                | No           |
| Take a standalone link/public quiz or study its flashcards through the signed link           | Yes   | —             | —                  | —             | Yes                | Yes, kept in the browser |
| Record own study progress and review ratings ([study-progress.md](study-progress.md))        | Yes   | Yes           | Yes                | Yes           | Yes                | No           |

Owner and editor satisfy `canEdit`; only owner satisfies `canManageMembers`.
The API returns these request-scoped capabilities on workspace and material
responses. On a workspace response `role` is the persisted membership (absent
for a share-role visitor) while `capabilities` follow the effective role, so a
client keys settings on `role` and content controls on `capabilities`. A
frozen account turns `canEdit` off: the requester's own (everywhere, and
`canClone` with it), and on a material the frozen (or suspended) payer's;
quiz and flashcard `canEdit` follow the same rule. A material's
`canEditContent` (edit mode, comments, annotations, quiz and card edits) is
`canEdit` narrowed further by its payer at or over its limit (usage `full`,
grace included), so organizing stays on while content is view-only; the
workspace's `canEditContent` equals its `canEdit` (uploader pays: storage
narrows items, not workspaces).
The client has no frozen or storage-limit logic of its own for these.

A workspace is for a class or for personal use (`workspaces.kind`, default
`personal`; Epo 2026-11-04, board U3). It decides who sees what in Study, not
who may do what above: the invite, hidden items and every capability in the
table read the same in both.

| | Class | Personal |
| --- | --- | --- |
| Study, owner and editor members | Members, Assignments, Practice: the quizzes and topics to manage, add and edit. No Summary, Suggested or Practise | Summary, Practice: Suggested, Practise, add and edit |
| Study, anyone else | Summary, Assignments, Practice: Suggested, Practise | Summary, Practice: Suggested, Practise |
| Dashboard, owner and editor members | To do (answers to approve, anything given to themselves), Activity | What to practise next, Activity |
| Dashboard, anyone else | To do (what was given to them), What to practise next, Activity | What to practise next, Activity |
| Whose results | The owner and editor members see everyone's; a member their own | Each person their own |
| An editor member is called | Teaching assistant, in the UI only (the invite's role switch, member rows' role dropdowns and text, the role-changed notification, the transfer confirmation, clone refusals); API, role value and anything sent to a model say editor | Editor |
| A viewer member is called | Member, in the UI only (the invite's role switch, member rows' role dropdowns and text, the role-changed notification); API, role value and anything sent to a model say viewer | View in the role controls, Viewer in the notification |
| Clone | Owner, editor members and link or public editors alone, never a viewer member. An owner's or editor member's stays class; a link or public editor's is personal | Any member or editor; stays personal |
| Change it | Never: set when the workspace is made and fixed after (Epo 2026-12-01). Workspace settings → General shows the owner the switch disabled, and `PATCH /api/workspaces/{id}` takes no kind (422). Make a new workspace to use one differently | The same |

#### Class clones

Students should not clone as viewers (Epo 2026-11-04), enforced on the server first,
at two levels:

- **Permission.** A viewer member of a class clones neither the workspace nor any
  file or material in it. `CanCloneFrom(kind, member, effective)` is the one rule:
  in a class an effective editor grant is needed, so owners, teaching assistants and
  link or public editors keep cloning, and a viewer member who also holds a link's
  editor grant counts as an editor. `canClone`, a file row's
  `rights.clone` and `assertCloneSourceTx` agree with it. A personal workspace
  doesn't change, viewers included. A refusal answers the usual non-disclosing 404.
- **Graded quiz** (Epo 2026-11-14). A quiz a marked assignment owns
  (`materials.assignment_id`) is never cloned, by staff either (`CloneMaterial`
  answers 404), a workspace clone leaves it and its images out, and Explore
  never lists it. No other quiz is held by an assignment.

The server applies Practice's row: `WorkspacePractice` gives member counts and
averages to a class's owner and editor members only, and suggestions and own
reviews to everyone else. Recent files, on both Dashboards, is not in the
board's lists and stays as boards H1 and H2 drew it. Not built, and belonging to
the grading switch and its own round: the join notice ("the owner sees your
results", class only) and who pays for AI marking (class: the owner for
assignments, a member for their own practice; personal: each person).

Assignments ([study-progress.md](study-progress.md#assignments)) are a class's
alone, made by its owner and editors; nobody sets work for themself (Epo
2026-11-21), and the store checks each of these itself (`assignmentStaff`,
`lockAssignmentStaffTx`):

| Action | Owner | Editor member | Link/public editor | Viewer member it went to | Other viewer member |
| --- | --- | --- | --- | --- | --- |
| Make, change, publish, close, reopen or delete one | Yes | Yes | No | No | No |
| Read every assignment, the report, any member's results; change marks | Yes | Yes | No | No | No |
| Set or clear a member's grade on a graded Assignment (`PUT /api/assignments/{id}/grades/{userId}`, Epo 2026-11-14; a frozen account cannot) | Yes | Yes | No | No | No |
| See and take it, read own results, tick an unmarked one | If they ticked "You" | If they ticked "You" | No | Yes | No |
| Tick a quiz or a hand-in off their own To do without doing it (`PUT /api/assignments/{id}/todo-check`) | If they ticked "You" | If they ticked "You" | No | Yes | No |
| Tick the answers waiting off their own To do (`todo-check` with `approvals`) | Yes | Yes | No | No | No |
| Delete rows from their own Done tab, changing nothing else (`POST /api/todo/done/hide`; work not given to them is skipped) | If they ticked "You" | If they ticked "You" | No | Yes | No |
| A running attempt | Only their own | Only their own | No | Their own | No |
| Study → Members and a member's profile: every viewer member's marks, topic labels, practice counts and full storage | Yes | Yes | No | No | No |

Everything else answers 404. A personal workspace has no assignments: it takes
no new one (`POST /api/workspaces/{id}/assignments` answers 404 there and to a
class's viewer members) and lists none; in a personal workspace every other
assignment route answers 404; Members' store refuses a class's own viewer
members with `ErrForbidden` (`membersStaff`), which the API answers as 404 like
the rest (`TestMembersRoutesAuthorize`). Members shows staff a member's practice
as counts only, never answers; its Frequently wrong lists prompts from the class's
own quizzes only, never from a member's own practice quiz, whose title Recent
activity hides too (Q723). Who pays and a frozen account: making or marking
is editing and refused when frozen; a member's own start, save, submit and tick
are study data and go through, as ratings do.

Sources: [role definitions](../server/internal/store/enums.go#L62),
[role resolution](../server/internal/store/share.go#L27), and
[capability contract test](../server/internal/store/contracts_test.go#L9).

## Visibility and shared access

### Anonymous workspace summaries

`GET /api/public/workspaces/{token}/summary` reads live metadata for
link/public workspaces; it takes the share token `{id}.{signature}` and
verifies it again, so a bare id answers 404 (Sam 2026-10-18). `HEAD` checks the same visibility without returning a body. The
browser link is `/w/{id}.{signature}`, returned as `sharePath` on every workspace
response: a 12-byte HMAC-SHA256 of `share:v1:{id}` under `SHARE_LINK_SECRET`,
base64url-encoded ([Go](../server/internal/store/share_link.go),
[TypeScript](../src/lib/shareLink.ts)). The site Worker answers an unsigned or
forged path with the same 404 page before any API call, so guessed IDs never
reach Go or Postgres. The signature only proves the link came from us; the
summary query still decides visibility, so unsharing works as before, and
rotating the secret replaces every link at once. The response includes the workspace name, icon, cover, description,
tags, privacy, owner display name and avatar, and topic names. The topic tree combines visible uploads, notes, diagrams and mindmaps
in workspace order. Each row carries a name, size and date. Uploads may have
a workspace-scoped thumbnail reference. Documents include their kind.
Visible quizzes and flashcard sets contribute only a title and kind. Hidden, trashed, assignment and embedded materials stay out.
Readers can see a file's small preview, which can include page-one content.
Original downloads, full materials, films and chat still require sign-in and
workspace access. The summary omits file and material IDs, raw blob keys,
extracted text, member details and account email.

The query reads visibility, owner lifecycle and metadata in one SQL snapshot.
Private, missing or malformed IDs and suspended, deletion-pending or deleted
owners return `404`; an authenticated owner does not bypass private-summary
exclusion. Over-quota owners retain summary reads under the existing read policy.
The API answers with `Cache-Control: no-store`. The site Worker caches
the rendered page and individual thumbnails for five minutes. More than 1000
topics or a projection larger than 256 KiB returns `422`.

The preview shows the workspace cover and description above a collapsible file
outline and separate Quizzes and Flashcards lists. The first nonempty topic
starts open. The topic control expands or collapses all nonempty topics.
Each practice list shows up to three titles before Show all. On narrow
screens the lists stack. Opening an item follows the
same signed `/open/{token}` path as Open workspace. The header has text-only
branding on the left and a sun/moon theme
toggle and Sign in on the right at every width. The same header serves everyone without a session lookup,
so the edge copy stays shared. Sign in opens /sign-in without a return path. Signed-in visitors land on the
dashboard and new visitors can register from the sign-in page. The Worker renders the header. CSS picks
the theme icon and publicChrome.ts switches between Light (Latte) and Dark (Mocha) after the head script
applies the stored theme before first paint. The summary script wires the switch, points the file icons at
the sprite and loads analytics after the page (public pages carry no Sentry). Every public page's head comes
from `src/lib/seoHead.ts`. The title names the kind unless the name already does.
The snippet uses up to 160 characters of the written description. With none, the renderer
uses note text, a quiz or set count and sample prompt, or workspace counts and topic names.
Tag names supply JSON-LD `keywords`. The head also includes a canonical URL, robots (`index` only for
public items on the production app), Open Graph with `og:locale` `en_US` and `article:modified_time` when the item has one, a Twitter summary
card and schema.org JSON-LD (`CreativeWork`, `Quiz`, `LearningResource` for flashcards, `Article` for notes). A live uploaded banner supplies `og:image`, `twitter:image` (large card) and JSON-LD `image`.
The stable `/p/{kind}/{token}/images/cover` URL serves the current banner under the page's
share checks and five-minute cache; on the production app it carries no `X-Robots-Tag`, so search engines may index it, while other hosts keep `noindex, nofollow`. Public links stay the same when narrowed to link-only (the Public hint says search engines may list them); Private takes a page down. Generated covers, icons and deleted uploads leave the card text-only. The workspace uses its stored icon and
shows the owner's avatar (`authorAvatarUrl`, 1px high) beside their name in its byline. Topic and file rows use the file panel's
Catppuccin sprite and filename icon mapping. The client supplies the hashed
sprite URL. Files outside topics appear in Other files. Workspace Share and Settings → Sharing put
Preview beside Copy for link/public workspaces; it opens the summary in a new
tab. Private workspaces still have no anonymous or owner-bypass summary.

Local MSW development renders signed `/w/` paths from the server's seed data,
with seed `sharePath` values signed by the dev secret in `src/lib/shareLink.ts`, since
browser MSW cannot intercept the server-side fetch. World History (`ws_hist`)
has four topics and twelve readable source files for previewing the outline.
Biology 101 (`ws_bio`) is also shared by link in the seed, with a sample description for immediate preview.
Browser-only changes to MSW records do not update this server seed snapshot.

Workspace POST accepts optional `iconId` and `description`, with the same catalog
validation and 500-character description limit as PATCH. Omitting the icon keeps
the persisted random Waves default; new workspaces remain private. Create and
edit share the General form fields and SimpleDialog styling; settings embeds that form.
Each frontend creation draft selects a random Waves icon when opened, preserves
it while the draft is edited, and submits the previewed icon with the form.

Owners edit an optional description through ordinary workspace PATCH. It accepts
at most 500 characters; omission preserves the value and an empty string clears
it. Clones copy the description. Existing name/tag and lifecycle
permissions remain in force.

Sources: [public handler](../server/internal/httpapi/huma_workspace_summary.go),
[live projection](../server/internal/store/workspace_summary.go), and
[authentication boundary](../server/internal/httpapi/server.go).

### Anonymous quizzes, flashcards and notes

Standalone quizzes and flashcard sets that are link-shared or public open for
signed-out visitors at `/share/quizzes/{id}.{signature}` and
`/share/flashcards/{id}.{signature}`, the `sharePath` their API responses carry
(notes at `/share/notes/…`; `GET /api/materials/{id}` carries it too, for the
owner's Share item in the open material's ⋮ menu, as the Files page's block
rows do). The token is the summary's `share:v1:{id}` HMAC. Workspace materials have no
sharing of their own (a check constraint keeps their privacy `private`) and
embedded ones follow a note visitors cannot open, so neither is reachable.

The site Worker renders these pages (`workers/site/handler.ts`) the way it renders summaries: it verifies the
token before any API call, reads `/api/public/{quizzes|flashcards|notes}/{token}`, renders the page in
English (public pages ignore `Accept-Language`: there are no per-language paths and only a few UI strings
differ), puts the page's own stylesheets inline (`inlineStylesheets`, so first paint waits on no other request;
MathLive's static stylesheet only when the note has math) and caches the HTML at the edge for five minutes, one
copy per item. Images go through
`GET /p/{quizzes|flashcards|notes}/{token}/assets/{assetId}`, verified and cached the same way. A note's
audio takes the same route, which answers `302` to the five-minute bucket link Go signs, with
`Cache-Control: no-store` (Epo 2026-10-15): the player reads it in ranges, which a cached, buffered copy
would not serve, and re-requests the route on a media error, so a seek after the link expired gets a fresh
one (`MediaAssetView`). The share pages' policy has no `media-src` or `default-src`, so the bucket host is
not blocked. Anything else (SVG, any other type) is still refused with `503`. A quiz's or a note's canvas
board is board JSON read from its row through
`GET /p/{quizzes|notes}/{token}/boards/{assetId}` (Go's `/api/public/{quizzes|notes}/{token}/boards/{assetId}`,
the asset route's rule; Epo 2026-12-12), cached the same way; a flashcard set's is 404. A check posts
straight to `/api/public/.../grade`, because a Worker subrequest reaches the API without the visitor's IP, which
the rate limit keys on. Go verifies the token again on `/api/public/...` because the API hostname is public, and
reads visibility and the owner's lifecycle in the same statement as the content. Initial quiz reads are answer-free
(`questions.LearnerView`). Show answer requests the key for one practice question
through the quiz or embedding note's current share token. Grading returns the
keys for the attempt just graded and stores nothing on the server. Flashcard
reads include cards with text or a visual on either face. They omit empty
placeholders and the owner's study state. An image is served only when it
belongs to the item and appears in its
current content, checked against the full content so a worked solution's images resolve after grading.
Unsharing takes up to five minutes to clear the edge. A forged link, unknown kind, or private, unshared or
missing item gets the summary's not-found page (404), any other failure its unavailable variant (503); owners
preview their items in the app.

The renderer (`src/share/server.tsx`) is built by Vite as its own bundle (`vite build --ssr` into `dist/_ssr`,
kept out of the static assets by `.assetsignore`; `wrangler.jsonc` aliases it as `capy-share-render`), so the page
components keep their browser imports; libraries that only run in effects or on click (Mermaid, MathLive's
editor, KaTeX, the app's embed editors) are empty modules there. It writes the data it rendered from
into `<script id="share-state">`, and the page's script (`share.html`, `src/share/main.tsx`) never fetches it
again. A quiz or flashcard set hydrates whole (`StudyPage.tsx`, the same tree on both sides, in English). Nothing on these pages counts, signed in or out, and they read no session (Epo 2026-11-05, Q640 B; 2026-11-06, Q663 A):
a quiz's check takes the share route, which marks what has one right answer and leaves an answered open part Not marked
with its marking points and worked solution to compare, with no AI marking and no self-marking, and the browser keeps
the try; a card's rating runs ts-fsrs here and stays in this browser. No page the Worker renders loads Clerk (Epo
2026-11-06, Q668), so nothing there identifies a visitor to analytics. Under MSW the dev
server signs the mocks' placeholder links and answers the Worker's API reads from the MSW handlers
(`src/summary/vite.ts`). The pages drop the label
above the title; the owner (`author`: name and avatar, on the public reads and on the single quiz and
flashcard reads) sits under the title with the item's `updatedAt` after a centre dot ("Name · Updated
{date}", in UTC so server and browser agree), then, further down and closer to the content, the question
count, or for flashcards Card N of M just above the card.

Shared notes and quizzes have a sticky **On this page** outline beside the
reading column. Below 1024 px the label and links share one bordered accordion under the title.
Choosing a link closes the accordion before the browser scrolls to the destination. Notes link to the
nonempty top-level headings in the full document, even when the Worker streams
the blocks in slices. Quizzes link to numbered questions. Shared flashcards
use the same reader and show one card at a time.

Link and public standalone notes open at `/share/notes/{id}.{signature}` the same way. The API read returns
the note's read projection (Plate JSON) with its owner and update time; the Worker renders it with the static
renderer (`MaterialPreview`) to HTML for good, leaving out a first heading that repeats the title, and the
browser loads no renderer: equations are MathLive's static markup (the page links MathLive's static and font
stylesheets only when the note has math), code is highlighted on the server, a YouTube block is its poster
until clicked, and the contents block scrolls with plain script. Only islands take React
(`src/features/materials/Island.tsx`, `src/share/islands.tsx`): images, charts and graphs (double-click preview),
diagrams (Mermaid draws in the browser), interactive HTML blocks (no View source: its dialog needs the app
router; `PublicPageContext`) and embedded quizzes and sets, each hydrated from the props the server wrote
beside it, all at load so nothing changes size mid-scroll; a note without them loads no React. Public pages
load no zod: `@/i18n` leaves zod's message locale to the app entry (`src/main.tsx`), and grading's number
pattern lives in `src/features/questions/quantity.ts`. Mentions render the name stored in the note.
`GET /p/notes/{token}/assets/{assetId}` serves an image or audio only when the note's current content shows it
(`materialdoc.EditorAssetIDs`). The read also returns `embeds`: each quiz and flashcard set the note owns,
references in its current content and has not trashed, in reference order (quizzes answer-free, flashcards
written cards only); they render in place (`src/share/PublicEmbed.tsx`) and are the only note data the page's
script receives. The note's asset route also serves an image one of those embeds shows, owned by that embed.
Every visitor checks an embedded quiz one question at a time (`questionId` in, the graded question out) at
`POST /api/public/notes/{token}/quizzes/{quizId}/grade`, which marks as the quiz's check does, stores nothing, and
returns 404 for any quiz the note does not embed and reference.
A shared quiz resolves a film through `GET /api/public/quizzes/{token}/films/{fileId}` only if a stem, group or part block references it. A quiz embedded in a shared note uses the parent note’s film route. The same ownership and availability checks apply.

A film block on a shared note requests `GET /api/public/notes/{token}/films/{fileId}`
when it comes into view. A card's film (Epo 2026-12-18) is read when its card
shows, for its still: through the note's route in a shared note's embedded
set, through `GET /api/public/flashcards/{token}/films/{fileId}` on a shared
set (`getAnonymousFlashcardFilm`). The note or set must currently be shared
and reference that ready, untrashed film: the note in a top-level film block
or on a face of a written card of a set it embeds (`AnonymousNoteFilm`), the
set on a face of one of its written cards (`AnonymousFlashcardFilm`). The
material's owner must own the file (workspace owner for a workspace file).
Submission files are excluded. The response is `no-store` and contains
display settings, a five-minute signed read URL and, when the film has one,
the hour-stable link to its first frame (`thumbnailUrl`, a card's still).
Unlinking the film or making the item private prevents new links even while
the HTML is cached. A previously issued URL lasts until it expires. Only
notes, quizzes and sets allow the same-origin film engine frame.

Signed in, the same films play (Epo 2026-12-18, "both should allow playing"):
a reader who may view the note or set (`MaterialEffectiveRole`: its owner, a
redeemed link, a public item) but cannot read the film's file or workspace
gets the same answer from `GET /api/materials/{id}/films/{fileId}`
(`getMaterialFilm`, `store.MaterialFilm`). The view check takes the place of
the token; every check above still applies, so the item must be a standalone
link or public note or set. Through a set embedded in a note, only films on
that set's own written cards play, while its visible note references it
("Tighten embedded sets"). A workspace item's films follow the workspace's
access only: the route answers 404 for them, and a member's own read plays
one hidden from members that the item shows ([shown films](films.md#hidden-films)). The app asks it only after the reader's own read of the file is
refused with 403 or 404, and remembers that per film while the item is open
(`ItemFilms`, [films](films.md#in-notes-and-on-the-canvas)), on the
item's page and on a set's attempt result page ("Result pages too"; attempts
are kept only for workspace sets, so there it answers 404 today).

Embedded quizzes and flashcard sets are named by a random UUID that is never displayed, and they are left out of
every materials listing, Explore, search and the workspace quiz count.

#### Existing dashboard clone links

Shared pages and Explore omit Clone. Question banks still offer copying. The frontend still accepts
`?clone=<kind>:<id>.<signature>` (`src/lib/cloneLink.ts`). The app's sign-in check sends a
signed-out visitor through sign-in and back with the query. The dashboard loads the item into its clone form
(`CloneLinkDialog`: a workspace through the clone form below, a quiz, flashcards or note through `CloneItemDialog`,
whose standalone source defaults to No workspace), shows a refused clone's reason in the dialog (a link viewer
cloning a workspace sees that only members and editors may clone it, a full plan the storage message), and opens
the copy. An item is checked before its form opens: an embedded quiz or flashcards, or an item in a workspace whose
`canClone` is false (a link or public viewer), shows why it cannot be copied instead of a form ending in "not
found".

Visitors' attempts and flashcard reviews live only in that browser's IndexedDB
(`src/lib/localDb.ts`) and are never imported into an account on sign-in. Every
part is graded through that API route, by reference to the stored quiz; the
anonymous caps in [observability-metering.md](observability-metering.md) count
only the open parts a model grades.

Sources: [Worker routes](../workers/site/public.ts),
[public handlers](../server/internal/httpapi/huma_anonymous.go) and
[projections](../server/internal/store/anonymous_materials.go).

### Private workspaces

Only the owner and explicit members can read a private workspace. Unauthorized
callers generally receive `404`, which avoids revealing whether the private
resource exists.

### Link and public workspaces

Public workspaces are open to every signed-in user and listed in Explore
(`GET /api/explore`), which also requires authentication; so are public
standalone quizzes and flashcard sets and public item banks
([Item banks](#item-banks)). Link sharing copies Google's "anyone with
the link" plus resource key (Sam 2026-10-18): a signed-in nonmember reaches a
link workspace, or a standalone link material, only after presenting its signed
link once (`/w/{id}.{signature}`, the summary's Open going through
`/open/{token}`, or a public
page's Clone, which carries the token as `?clone=<kind>:<token>`). `POST
/api/share/redeem` verifies the token, checks the resource is link or public
now, and records the grant (`workspace_link_grants`, `material_link_grants`,
migration 0096; an item bank's `item_bank_link_grants`, migration 0211, see
Item banks); later calls use the bare id. Members and owners never need it.
Making the workspace or material private deletes every grant, so sharing it
again needs the link again; so does filing a standalone material into a
workspace, which turns it private from a BEFORE trigger (the clearing triggers
are plain `AFTER UPDATE` with a `WHEN` on the final row, since `UPDATE OF
privacy` would miss that). The checks are `workspaceRoles`,
`materialEffectiveAccess`, `linkReachSQL` (source access, chat), the comment
lock, the collaboration server's `live_access` and the pipeline's source
refresh fences. Logs and telemetry keep share and invite tokens out
(`stripUrlTokens`, `obs.LogPath`), and the SPA moves an arriving token out of
the address bar into sessionStorage before anything records the page
(`urlTokenStash.ts`; see the observability doc). Files and
materials inherit their workspace visibility, but reading their content requires
a session. Anonymous visitors receive only the minimal workspace summary below.

The workspace's `shareRole` grants an effective role to every **signed-in**
nonmember; see the permission matrix above for what each column may do.

Important boundaries:

- A share-role editor holds the same content authority as an editor member:
  document body, comments, topics, files, material metadata and deletion,
  generation and clone. Bytes and inference credits are charged to the actor
  (uploader pays). This is deliberate so users can predict what an edit
  link grants.
- A share role never reaches workspace settings or membership. Renaming,
  tagging, changing privacy or `shareRole`, reading statistics,
  inviting, and deleting or transferring read persisted membership only.
- Anonymous visitors cannot read workspace contents, notes, files, previews,
  or Explore. The public summary is their only workspace read; standalone
  link/public quizzes and flashcard sets (and those quizzes' images) are their
  only material reads, through signed links. Write routes still require
  authentication.
- Roles are grants rather than caps, so a member's effective role is the **more
  permissive** of their membership and the share role. A viewer invited to a
  workspace shared for editing edits like any other editor. Capping them would
  not restrain anyone, since the same link already hands editing to every other
  signed-in account.
- A share role never lowers a membership. An editor member keeps editing on a
  view-only link.
- A link/public viewer reads and chats but cannot clone the workspace, nor
  any file or material in it one by one (Epo 2026-10-11); members of any role
  and share-role editors can, except a class's viewer members
  ([below](#class-clones)). Workspaces are large and cloning is kept rare;
  sources remain downloadable one file at a time. Workspace responses carry
  `canClone` computed server-side from the caller's effective grant
  (`CanCloneFrom`); the client offers the workspace action in the workspace
  card menu and the settings General tab, and Clone on file and material rows,
  only when it is true. Explore offers no Clone and shows no clone counts (Epo
  2026-12-03, "i dont want to promote cloning"): its items carry no
  `canClone`. A viewer member's otherwise empty row menu then holds Clone
  alone.
- The share URL is the permanent `ws_` identifier so bookmarks and search
  listings keep working. Revoking access means setting privacy to `private`;
  re-enabling link sharing re-arms the same URL.
- A workspace material has no independent visibility policy. Its stored privacy
  is forced to `private`, and read access always follows the workspace. Only a
  standalone material may be private, link-shared, or public on its own. The
  one narrowing is [Hidden from members](#hidden-from-members), which keeps a
  file or material to the workspace's editors.
- Changing visibility or `shareRole` moves everyone's effective role. As with
  a membership change, narrowing closes the live collaboration connections of
  those it took something from, and widening closes nothing (see the eviction
  outbox under [live collaboration](#comments-and-live-collaboration)).
- Content writes lock the workspace and re-read the actor's current effective
  role in the same transaction as the mutation; settings writes re-read the
  persisted membership. A request that began while someone was an editor
  cannot commit after the owner removes or demotes them or narrows the share
  role. Upload and editor-asset finalization apply the same final check to the
  actor who created the reservation.

- Transactions that lock several of these rows take them in one order:
  workspace (`storageOwnerTx`, `FOR UPDATE`), then accounts in ID order
  (`lockAccountSessionsTx`), then the material or file. A foreign key counts:
  inserting a row that references the workspace share-locks it, so a provider
  session or note index job locks the workspace before the account
  (`BeginProviderSession`, `RequestMaterialIndex`); the other order deadlocked
  against source checkpoints and projections. Work under these locks stays on
  its transaction's connection (an ingest job payload reads its rates there),
  since a second pool connection can wait behind requests that themselves wait
  on those locks. Read-only admission rechecks take no locks: a source edit
  recheck (`CheckSourceAccess`, one repeatable-read snapshot) and a note writer
  recheck read committed state. The save that persists the edits rechecks locked
  accounts (deleted, deletion pending, suspended) under the locks; roles, frozen
  accounts and the storage limit are admission-only and rely on the 30 s writer
  recheck window (Q635; an agent edit with no room still has its actor's role
  checked by its save).

Sources: [role resolution and access rules](../server/internal/store/share.go#L13),
[transactional editor checks](../server/internal/store/storage.go#L183), and
[sharing end-to-end coverage](../e2e/sharing/workspace-sharing.spec.ts#L34).

### Hidden from members

A workspace file or material can be hidden from members (Epo 2026-11-03,
todo-study-tracking.md §8): only callers whose effective role on the workspace
is owner or editor (members, or a link/public editor share role) can list,
open or search it. Viewers, members or not, do not see it anywhere: the
workspace's Files and materials lists, the cross-workspace lists of what the
caller can open (Dashboard Recent, pickers, the Files page's All files), the
Dashboard's recent rows and opens, Study's lists, review pool and counts,
Learning's progress map and counts, search, the account chat's document scope,
every retrieval tool and the chat's unindexed-edit hints. Opening it by id answers 404, as for any item the
caller cannot reach. The anonymous workspace summary leaves hidden files out.
The Files page's own list (what the caller pays for) still shows the payer
its rows. The flag narrows reading only; what editors may do with the item is
unchanged.

- **Storage.** `files.hidden` and `materials.hidden` (migration 0140), false by
  default; `upload_sessions.hidden` (migration 0142) carries an upload's
  choice to its file row. A standalone item has no members and an embedded quiz or set
  follows its note, so the flag is read only on a top-level workspace item.
  `workspace_item_visible(hidden, workspace_id, viewer)` is the SQL rule the
  lists and searches call; single-item reads check it in Go
  (`materialEffectiveAccess`, `FileEffectiveRole`, a file's source room and
  annotations in `sourceActorsAllowed`), the collaboration server in
  `live_access`, and the internal document reads the pipeline uses through
  the same two.
  For a single workspace, `ListMaterialRefs` and `WorkspaceHolds` in
  `server/internal/store/queries.go` exclude embedded, assigned and trashed
  materials first. Each statement can check the viewer's access to hidden
  items once and reuse it for all hidden rows. The two presence checks
  share that result. Nothing is cached across statements or viewers.
- **A graded quiz's question paper** (Epo 2026-11-20). A graded quiz made from a
  file (`assignments.paper_file`) names the file to everyone it is given to,
  hidden or not; a hidden one's topic, page-1 thumbnail and opening text wait
  for their Start (`fillAssignmentFiles`). Once a member has started it (any
  attempt, running or submitted, while they are still a member) they read that
  one file as a viewer: its row, its links (`FileReadRole`, which `fileRead`
  and `fileReadOrPayer` use) and their own PDF marks (`annotationLock`), never
  before Start, as the frozen copy of a quiz is given only at Start. Never its
  room: the edit session, the collaboration token and the room's join check
  (`sourceActorsAllowed`) keep the hidden rule, so they see the file's bytes,
  not staff's typing. Everything else keeps
  the hidden rule too (`FileEffectiveRole`): chat, the agent's tools, Recent,
  search and the lists, and the file stays hidden in Files. Staff hide the paper themselves to keep
  it unread before the quiz; nothing changes the flag for them.
- **A shown film** (Epo 2026-12-23, "Plays in the note"). A film in a
  workspace's note, flashcard set or quiz has two routes, each with its own
  gate: Files, shut while the film is hidden, and the item. A
  hidden film reads as a viewer's file (`FileReadRole`, `hiddenShownFilms`) for a
  member who can open an item that shows it, who started the graded quiz
  whose questions show it, or whose submitted copy of one shows it, and for no
  one else; everything else keeps the
  hidden rule ([hidden films](films.md#hidden-films)).
- **Owned by a graded quiz** (Epo 2026-11-14). A quiz a marked assignment owns
  (`materials.assignment_id`, migration 0174) is hidden for good: claiming it
  sets `hidden`, and `materialHiddenSQL` and `live_access` read it as hidden
  whatever the column says, so only the class's staff open
  it, before and after the close. It lists nowhere (every list, search, picker,
  Practice, Study, Explore and the pipeline's scope, outline and summary queries
  have `m.assignment_id IS NULL`), hiding it by hand and trashing it answer 404,
  and it goes when its assignment is deleted (`ON DELETE CASCADE`). A graded
  quiz is made with its quiz in one request (the quiz maker's
  `gradedQuiz`, or a copy of a workspace quiz, Epo 2026-11-16), so no quiz
  waits unowned. It is charged to its maker, so
  their account purge deletes it and the assignment keeps its frozen copy. See
  [study progress](study-progress.md#assignments), The owned quiz.
- **Switching it.** `PUT /api/files/{id}/hidden` and `PUT
  /api/materials/{id}/hidden` with `{hidden}`, from the item's ⋮ menu or the
  chip on a hidden one's header. The menu's row is a switch, "Shared with
  members" (mock A, Epo 2026-11-18; "Hide file" / "Unhide file" before): on
  while members see the item, read to screen readers as a checkbox item
  (`MenuItem.switch` in `Menu.tsx`). Switching it off hides the item without
  asking and leaves the menu open on the switch, which moves at once (it shows
  the value being sent until the lists have it, `useToggleHidden`'s
  `hiddenOf`, and falls back with a toast on a refusal; the write stays
  pending until the workspace's lists and the account's Files list,
  `qk.itemsRoot`, are read again, so that page's row does not snap back);
  switching it on, or the chip, closes the menu and asks first
  ("Share this file with members?", everyone in the workspace will see it;
  Epo 2026-11-16). Owners and editors may switch it: the
  write locks the workspace and re-reads the actor's effective role like any
  content write (`lockWorkspaceEditorMutationTx`); a frozen account is refused
  and a standalone or embedded item answers 404. Either way the write raises
  the workspace's tree event (`hidden` is a column the `files` and `materials`
  tree triggers watch, migration 0189), so every open workspace page reads
  its file or material list again: the item leaves a viewer's lists, or joins
  them. Hiding drains the item's live
  collaboration rooms through the eviction outbox, so a viewer with the
  document open is disconnected and cannot reconnect. Their page stays as it
  was until a read of it is refused (below).
- **Uploading hidden.** The Add file dialog's Upload and Import tabs end with
  "Who can see it" under the files (Epo 2026-11-04, V1): "Everyone in the
  workspace" (the default, reset each time the dialog opens) or "Hidden from
  members", with the chip's eye-off icon. Only owners and editors upload, so
  viewers never see it, and a standalone upload has no members, so it does
  not show there. The upload's metadata and the import request carry
  `hidden` (`CreateSourceUploadReq`, `ImportSourcesReq`; a standalone file
  sent with it is refused, 400); the upload session keeps it and
  `finalizeUploadSessionTx` inserts the file row with it, a browser upload's
  and a Drive import's alike, so the file is never visible for a moment the
  way hiding it after the upload would leave it. Nothing else names a new
  file to members: workspace tree events carry no names, ingest events carry
  only the file id (the list refetch filters it out), and uploads send no
  notification. The Dashboard's Activity query filters with
  `workspace_item_visible`, so a viewer never gets the row; owners and editors
  get it with `hidden` and the eye after its name (board U1). A link or public
  visitor, with no membership, gets its rows without who did them.
- **Retrieval.** The pipeline binds the workspaces whose hidden items a turn
  may read (`bind_hidden_readers`): a workspace chat turn its workspace when
  the caller is an owner or editor, an account chat turn the scope's
  workspaces the caller can edit, generation and extraction their workspace
  (both need edit). Search, summary search, the outline, page and range reads
  and history passages filter on it; the knowledge library has no flag.
- **Clone.** A viewer's workspace clone leaves hidden items out, but for the
  films a quiz they can open plays them, and a viewer
  cannot clone one alone (`cloneFileOnce`, `materialEffectiveAccess`), except a
  file they pay for (D3). An owner's or editor's clone, of the
  workspace or of one item, copies each item's flag as it is: hidden stays
  hidden and visible stays visible (Epo 2026-11-04). A copy with no workspace
  has no members, so it is not hidden.
- **Every quiz an editor makes starts hidden** (Epo 2026-11-16): an owner or
  editor shows it to members from its Hidden chip or ⋮ menu when it is ready
  (the first hidden quiz opened on a browser points at the chip in a callout,
  [appearance](frontend/appearance.md)).
  Generate (`huma_generate.go`, an editor's quiz), Create quiz (`createQuiz`
  and `createMaterial` with kind quiz), From question bank (`CreateQuizFromBank`,
  `bankCopyToNewQuiz`) and the chat agent's quiz (`internal_materials.go`, in a
  workspace) insert it with `hidden`; a viewer's own practice quiz is a
  standalone material nobody else reaches, and a quiz embedded in a note
  follows its note (the new workspace's starter quiz is one).
- **Make a quiz.** A converted quiz starts hidden unless its maker turns off
  the files step's switch, Hide the quiz (Epo 2026-11-11; on by default
  wherever the dialog opens, Practice's Add practice too since 2026-11-16,
  sent as `hidden` with the run and kept on its row). Files uploaded in the
  Make a quiz dialog are uploaded hidden, with the same `hidden` flag, so a
  mark scheme uploaded for the quiz never reaches the students; a file picked
  from the workspace keeps its setting, and the run changes no file's
  visibility (Epo 2026-11-04). See
  [agentic-retrieval.md](agentic-retrieval.md#make-a-quiz-questions-from-uploaded-files).

An open hidden item's header shows a "Hidden" chip (the state alone, Epo
2026-11-16; the upload dialog's choice keeps "Hidden from members") after its
name (X2; the icon alone on phones). For owners and editors who may change the
item the chip is a button ("Share with members" in its tooltip and to screen
readers) that shares it with members, as the ⋮ menu's switch does
(`useToggleHidden`, same request, error toast and confirm dialog); a visible
item's header shows nothing (Epo 2026-11-16) and hiding stays in the menu,
and a read-only editor's chip is a plain label. A hidden item's Files row
carries the eye at its end (`HiddenMark`, board T3), centred in the hover ⋮'s
28px column as a topic's count is.

Sources: [migration](../server/migrations/0140_hidden_from_members.sql),
[routes](../server/internal/httpapi/huma_hidden.go),
[switch and eviction](../server/internal/store/hidden.go),
[single-item checks](../server/internal/store/share.go),
[collaboration check](../collaboration-rs/crates/server/src/access.rs), and
[retrieval filter](../pipeline/pipeline/retrieval/store.py).

## Feature permissions

### Workspace settings and membership

- **Any explicit member** can list the workspace members: user id, display
  name, avatar, and role. A reader who is not a member gets `403`; a caller
  with no read access gets the non-disclosing `404`. No API response carries
  member emails. Anyone who
  may edit, share-role editors included, can read the collaborator directory
  behind mention autocomplete, which carries only user id, display name, and
  avatar. A user whose display name is empty is shown by user id.
- **People with access** on the workspace's Members page (Epo 2026-11-11; a
  class's owner and teaching assistants find the same page, and
  Workspace settings has no Sharing tab): link sharing first, for the owner
  and editors. The owner's row reads Owner; for the owner each other row has
  its role dropdown, applied at once, and a Remove button that asks first
  ("Remove {name}?", staying open if the removal fails), under an invite row
  of address, role dropdown and Invite. An editor member sees the list with
  each role as text, no invite and no pending invitations; they leave from
  Danger. Viewer members see names and roles only. The workspace card's Share
  dialog keeps its own list (Epo 2026-11-04: a role switch above the invite's
  field, a trash per row).
- **Members, and share-role visitors who may clone**, open Workspace
  settings (`hasWorkspaceSettings`); with Hide study progress gone (Q727 A)
  there is no Study tab, so a visitor who may not clone has no entry to it.
  General, Indexing and Statistics are for owners and editors;
  Others shows with Clone, so not for a class's viewer member; Danger holds
  Delete for the owner and Leave for any other member.
- **The dialog's layout** (Epo 2026-11-04): the tabs sit in a left column under
  the file tree's search (`PanelSearch`). On phones the search and tabs fill
  the page, and a tab opens as its own page with an arrow back to them. The
  search narrows the tabs to those holding a match in the tab's name or a
  setting's name, shown under the tab; the tab open stays open. The workspace
  URL holds both: `settings=<tab>`, `settings=menu` (no tab picked: phones show
  the list, wider screens the first tab) and `settingsQuery=<text>`. Moving
  between them replaces the URL entry, so the browser's Back leaves settings.
  Opened from a workspace card the dialog keeps both to itself.
- **Account Settings** (`/settings`, Epo 2026-12-17) shares the workspace
  settings dialog. In-app links mask the current route so the page stays
  mounted behind it. A direct link opens the dialog in the app shell and
  closing it leads to Workspaces. The searchable list sits on the left
  from `sm`. Phones show the list first and push a tab onto history so Back
  returns to the list. The URL keeps `q` and `tab`. Chat & editor
  (`tab=editor`, also reached by older `tab=llm` links) holds chat steps,
  send key, co-editor cursors and the opt-in Note AI suggestions switch.
- **A setting row** (`SettingRow`, Epo 2026-11-04) on a phone keeps its label and
  control on one line with the hint on its own line under both, in both settings
  surfaces; wider screens keep the hint under the label. A phone's tab page titles
  itself like a dialog.
- **Owner and editor members** can rename/recolor/describe/tag the workspace,
  change private/link/public visibility or `shareRole`, and view workspace
  statistics. The kind (Used for, in General) is the owner's alone. Tags land in the owner's tag namespace whoever edits them.
  Widening sharing is an edit, refused when the actor or the owner is
  frozen; narrowing (privacy toward private, share role toward viewer) stays
  open to both.
- **Any editor or viewer member** may leave the workspace (Epo 2026-10-28):
  the settings Danger tab shows it Leave, which is the remove call on its own
  row (`DELETE /api/workspaces/{id}/members/{memberId}` with its own id) and
  sends no removal notification. The owner's Danger tab shows Transfer and
  Delete; an owner hands the workspace over with a transfer instead.
- **Owner only** can invite a member, change a member's role, remove a member,
  delete the workspace, and switch Auto reindex (Epo 2026-10-21): a
  workspace update carrying `autoProcess` from anyone else is refused whole
  with the non-disclosing `404` (`ErrForbidden`), and the Indexing tab shows
  editors the switch disabled. Editors keep every other field of that update.
- Frozen owners cannot create invitations or promote an existing member,
  because either action widens exposure. They may demote or remove members as
  recovery-safe mutations. Grace owners invite and promote normally.
- Ownership is not assigned through a normal role change. The owner uses
  **Transfer ownership** in Workspace settings → Danger and picks an existing
  live member (Epo 2026-11-04). There is no accept step and no notification.
- On transfer, the recipient becomes owner and the old owner remains as an
  editor. No storage charge moves: each file stays charged to its uploader. A
  transfer is refused past the recipient's plan file count for a workspace.
- The workspace cap counts owned and joined workspaces together (Epo
  2026-10-28): Free 10, Pro 50 (migration `0070_owned_workspace_cap.sql`), one
  count of the user's `workspace_members` rows, since every owner holds one with
  role `owner` (link or public visits are not members). Creating or cloning a
  workspace and accepting an invitation are refused at the limit with
  `workspace_limit_exceeded` (`gateWorkspacesTx`, which writes the user's row
  so a repeatable-read clone retries instead of counting past a concurrent
  create or accept); the browser toasts "Workspace limit reached", and the
  invitation page keeps the invite open, across Back and a refresh too, to
  accept after leaving or deleting one. A transfer is not gated: the recipient
  is already a member and the old owner stays one. After a downgrade nothing
  is removed; creating, cloning and accepting stay refused until the count is
  under the new cap. A suspended or deletion-pending owner's workspaces still
  use their members' slots.
- An over-quota owner (grace or frozen) may still transfer because giving away
  bytes is a recovery action; the recipient must be able to edit. A transfer
  cancels every pending invite (`revoked_at`), so the new owner starts with
  none.
- Invites are by exact email or user ID, and every typed address gets a
  pending row (one per workspace and lowercased address; typing it again
  refreshes the role, sent date and expiry). The owner's pending list
  (`GET /api/workspaces/{id}/invites`, owner only) shows each address exactly as
  typed, with its sent date, its 7-day expiry and a Cancel button
  (`DELETE /api/workspaces/{id}/invites/{inviteId}`, 404 once it is no longer
  pending), always as sent until that invite is accepted, cancelled or expires,
  so the inviter never learns whether an address has an account (Epo
  2026-10-21). The create response and its toast are the same for every
  address. Only a row that resolves to one eligible account (live, not the
  owner, not already a member) sets `invited_user_id` and gets the notification
  and the email; any other row is inert: nothing is sent and it can never be
  accepted. When an account accepts through one address, its other pending rows
  in that workspace stay listed but go inert, since a vanishing row would tell
  the inviter both addresses are one account. Purging an invitee's account
  detaches its pending rows the same way: they stay listed, inert, until their
  own expiry or Cancel. Migration 0101 cleared the pending invites stored
  before it, since they held the resolved account email rather than the typed
  address.
- An owner sends at most 50 invites per UTC day, new rows and resends alike
  (429 `invite_limit`), and typing an address again within 10 minutes of its
  last send, cancelled since or not, is refused with 429
  `invite_recently_sent` (no new token, no email). An account invited under
  another address in those 10 minutes gets no second notification or email:
  the new row is listed as sent but stays inert until a resend after the
  wait. All of this applies the same way to every address, with or without
  an account, so it tells the inviter nothing (Epo 2026-10-24, rate-limit audit
  M8; `server/internal/store/collaboration.go`). Inviting someone the owner
  already sees in the roster (a current member's user id, the owner's own id
  or email) sends nothing, so it skips both and answers as before; a member
  typed by email is counted like any address.
- The emailed invite link's token is minted when the email is sent
  (`MintInviteLink`), so no raw token is ever stored: the outbox payload holds
  only the invite id and the current token hash, and each send rotates the
  invite's hash. A queued email whose invite was accepted, cancelled, expired,
  re-sent, went inert or was deleted with its workspace is cancelled at send instead of
  carrying a dead link; acceptance stays the authority.
  A live account without a nonblank email still receives the in-app invite
  notification, but no email-outbox row is created. Role changes and removals
  are in-app notifications only; they never email. An acceptance tells the
  owner who sent the invite in-app only (a `system` notification coded
  `workspace_invite_accepted`, no email); after an ownership transfer the old
  owner is not told.
  Invite acceptance joins the workspace owner lifecycle, so a missing,
  frozen, suspended, deletion-pending, deleted, expired, revoked, or
  otherwise invalid invite uses the same non-disclosing unavailable-workspace
  response as a missing shared workspace. A frozen recipient is refused with
  `account_over_quota`, since joining is an edit. Accept answers an invite that
  belongs to another account with the same 404 as a missing one, by invite id
  or by token. The invite page's read is the one exception (Epo 2026-12-06): a
  live invite's token (pending, unexpired, sent to an account, its owner
  available) read by another account answers 403 `invite_other_account`, and
  the page says "Account mismatch" with Log in, which signs this account out
  and returns to the invite after sign-in, its token held in the tab's stash
  (`holdStashedToken`), never in the address bar. Only the invited account is
  ever sent the link, so this tells the inviter nothing; it tells the link's
  holder only that the link is live. An invite id read by another account
  still answers 404, so no id is an existence oracle. Before Accept the invite page reads
  the invite (`GET /api/workspace-invites/{token}`: its role, the workspace's
  kind and name and its owner's name and avatar, so the invitee sees what they
  join and a class's viewer can agree to what they share) under the same rules, the
  same 404 wherever Accept would answer one; the in-app notification already
  names the workspace to that invitee, so this tells them nothing new.
- Role changes and removals refuse an empty actor rather than reading it as the
  owner.
- Acceptance locks the workspace first, then locks the owner and recipient
  accounts in canonical ID order. Reciprocal invitations therefore cannot take
  the same two account rows in opposite order.

Sources: [membership handlers](../server/internal/httpapi/huma_membership.go#L39),
[settings mutations](../server/internal/store/queries.go#L505), and
[transfer transaction](../server/internal/store/workspace_transfer.go#L36).

### Topics, files, and uploads

- Owner and effective editors (member or share role) can create, rename,
  reorder, move, and delete topics.
- Topics (chapters before 2026-11-03, Epo) are one flat list per workspace:
  each has a name and an optional one-line description (`topics.description`,
  200 runes; set through the API and chat's `create_topic`, no field in the UI
  yet), and a file or material has at most one (`topic_id`). The Files panel
  groups by topic in order, then Other files (no topic), as plain group rows
  that only open and close (board T3: 32px rows, a 16px chevron, the name in
  bold, the count muted at the end, 1px between rows); there is no topic page.
  Item rows are 30px with a 16px icon and one truncated line starting under
  the group's name, the open item shown by the row's background, a quiz read
  as "<title> · quiz", and no progress mark (the Study page's Contents keeps
  those). Dragging an item onto another topic moves it there. The Add file
  dialog's Upload tab asks one Topic for the whole upload (board T4, starting
  on the open item's topic, else Other files) and, while the dialog is open,
  Files highlights that topic's row in place of the open item's; Import and
  Your files keep their own pickers starting there too. Nothing files itself.
  "Other files" names the no-topic group everywhere except the Study page's
  Contents and AI generate's sources, which say Others. The owner's plan caps
  a workspace's topics (10 Free, 20 Pro,
  [backend-storage-quota.md](backend-storage-quota.md)).
- Owner and effective editors can add/upload, rename, move, and trash source
  files and editor assets. Deleting a file moves it to the workspace trash for
  30 days; the current workspace owner and the item's payer list, restore or
  permanently delete trash, whoever trashed it. A payer who left the workspace
  still trashes and purges what it pays for but cannot open or restore it.
  An audio file whose transcription task was submitted cannot be trashed
  until its job ends (409 `audio_transcribing`, Epo 2026-10-24); deletion
  cascades still cancel the job and free its provider slot
  ([agentic-retrieval.md](agentic-retrieval.md#audio-transcription-filetrans)).
- Viewers can read files when workspace visibility permits, but cannot mutate
  workspace structure or files.
- Upload reservations and finalized bytes are charged to the editor who
  uploaded them (uploader pays), and only that editor completes its
  reservation.
- A legacy Office upload (`.doc`, `.xls`, `.ppt`) is converted to `.docx`,
  `.xlsx` or `.pptx` and renamed by the pipeline, with no request of its own:
  an editor's upload or import of such a file is the only thing that starts a
  conversion, and its job runs as that editor
  ([agentic-retrieval.md](agentic-retrieval.md#legacy-office-conversion)).
  The source upload policy lists the three legacy formats under fast parsing
  (`parseModes[fast].extensions`), beside PDF, DOCX, XLSX and PPTX. A failed
  conversion leaves the file `failed` under its uploaded name: the uploaded
  bytes stay stored, charged to their payer and downloadable until the file
  is deleted. The queue never converts it again; Retry processing does, and
  that is the workspace owner's alone (a standalone file's owner). On a
  legacy name Retry reruns the upload's own pipeline, the conversion and then
  the file's stored parse mode, whatever mode the request names
  (`RetryFileProcessing`), so with parsing stored on it takes the credit
  check and charges its owner as the upload would have. It is also the one
  Retry taken on a `ready` file: a legacy file stored unconverted. The open
  file's Convert button is that request, offered to the same people
  ([frontend/office-files.md](frontend/office-files.md#legacy-office-files)).
  A hand-in's file is refused (`409 revision_conflict`) and keeps its bytes.
  Bytes whose conversion hit the parser's hard timeout or an OOM
  kill are refused again on a retry or a new upload, before LibreOffice runs.
  A rename keeps the file's extension, compared under the file's row lock
  (`UpdateFile`, `file_extension_changed`), so it cannot change a legacy
  ending around the conversion's own rename.
- The Create tab's Blank DOCX and Blank XLSX
  (`POST /api/workspaces/{id}/files/blank`) take an upload's gates without a
  reservation: an editor whose account may add bytes, the editor's storage
  (it pays) and the workspace's file cap, checked once before the Office
  engine builds the starter and again at the insert. The file is stored ready
  and not processed (parse mode `none`, no credits); the Indexing tab
  processes it like any store-only upload. It is in the upload rate class.
  `POST /api/files/blank` (Files' Add file on No workspace) makes the same
  file standalone: the caller's own, no topic (refused with one) and, like a
  standalone upload, no file-count cap.
- Direct cloud-source inspection treats DNS and connection failures as
  retryable provider outages. Request cancellation remains cancellation.
- Short-lived read links (a file's `/links`, an editor asset's resolve, the
  Office source session and its refresh) tell the bucket how to answer:
  the type comes from the stored key's extension, never from the type the
  uploader declared. PDF, raster images and audio are `inline`; every other
  file is an `attachment` typed `application/octet-stream`, except SVG, which
  keeps `image/svg+xml` so `<img>` still draws it but downloads when opened.
  The viewers read bytes through `fetch`, `<img>` or `<audio>`, which ignore
  the disposition, so only opening a link in a tab changes: Download original
  saves the file instead of showing it, while a PDF still opens in the
  browser. Hour-stable thumbnail
  links carry no overrides ([thumbnails.md](thumbnails.md)). The e2e stack's
  blob server answers its links the same way. The bank's public figures are
  not presigned and keep their server-detected type.
- Editor assets are checked per file and kept on the device (Epo 2026-12-10,
  `todo-asset-loader.md`). `POST /api/editor-assets/check` answers up to 200
  ids at once, each `readable` with a fresh read link or not, by the rules of
  `GET /api/editor-assets/{id}/resolve` (one function for both; resolve stays
  for one id, which the MCP server reads assets through). The browser's
  loader (`assetLoader.ts`) asks for every id a page wants within a few
  milliseconds in one check, and checks first unless the asset was confirmed
  readable in the last 5 minutes, so a trashed or refused file never shows;
  files on screen are checked again every 5 minutes. An image or board it
  may read shows from the device copy (`assetStore.ts`: 100 MB of the
  account's own, least recently used out first, deleted at sign-out or when
  another account signs in) or downloads once and is kept; a clip streams
  from its link and is never kept. A refused or gone answer deletes the copy;
  no answer (offline, a 5xx, a 429, a 401) shows the copy until the next
  check. A film's file is kept by its SHA-256 beside Office bytes
  (`sourceCache.ts`), its `/links` call being its check.
  Saving a board starts a checked read using its uploaded JSON. Once the
  check and device write complete it can reopen offline. A failed check
  leaves the save intact. Shared pages coalesce concurrent reads of the
  same public board URL and release the result when the request finishes.
  They never populate the account's cache.
- The ingest worker signs one other read link: a GET for the one audio source
  object it is transcribing, valid for the ten minutes Alibaba has to fetch
  it, handed only to that Alibaba Filetrans task. It is never stored, logged
  or shown; only a new submit signs a new one
  ([agentic-retrieval.md](agentic-retrieval.md)).

### Standalone files

An upload or drive import may have no workspace (Epo 2026-10-27): the Files
page's Add file asks for the destination first (No workspace, or a workspace
the caller can edit) and then opens the same Add file dialog for it.

- The file is its uploader's alone: `files.workspace_id` is NULL and
  `files.user_id`, the payer set at insert, is its only reader and editor
  (`FileEffectiveRole` in `store/share.go`, owner while the account is not
  deleted or deletion-pending). There is no file share link, no public file
  and no Explore entry; every link, anonymous and member path stays refused.
- Routes mirror the workspace ones without the workspace segment:
  `/api/sources/uploads[/{uploadId}[/complete]]`, `/api/sources/batches/{batchId}/removed`,
  `/api/sources/import`, `/api/sources/import-inspect`,
  `/api/sources/import-content`, `/api/sources/imports/{jobId}`. A topic is
  refused (400). The reservation runs the owner's account and storage gates
  (`lockFileEditorMutationTx` in `store/storage.go`) with no file-count cap
  for now; a folder import expands to at most one request's files
  (`FilesPerUpload`).
- Rename, Retry processing, trash, restore and purge are the owner's, as for a
  standalone material. Clone takes it into a workspace the owner edits or
  standalone again; a workspace file may also be cloned standalone. A copy
  into or out of standalone is ingested in its own scope rather than copying
  the index.
- The Files page (`location=standalone`), dashboard Recent and search list it
  for its owner; it opens at `/files/{id}`.
- Account deletion cancels its pending upload (0125 made
  `cancel_user_async_work` find uploads without a workspace), and an owner
  lock evicts its source rooms.
- Its Office and text files view and edit like a workspace file's, through
  the same source room (Epo 2026-10-27). The room is owner-only: the source
  session, room admission (`CheckSourceAccess`) and every save
  (`sourceLockTx`) admit the payer alone (`sourceActorsAllowed`'s no-workspace
  branch), never through a share link or anonymously; a deletion-pending or
  deleted owner reads not found and a suspended one is refused as a locked
  account. A save names the workspace its room opened the file in (Q459), ""
  for none, so a Move's drain stores only the payer's edits. The browser opens
  Edit for the owner unless the account is frozen; the edit session still
  narrows to view at the storage limit. PDF marks are the owner's too.
- Its saved edits always auto-publish (the Auto process schedule, Epo
  2026-10-27): the refresh scheduler lists it as its payer's
  (`REFRESH_CANDIDATES_SQL`), admission reads no workspace as auto process,
  the payer pays, and the publication re-ingests in the owner's scope (no
  workspace on the job, the content row the payer's, an alias with no
  workspace). The maintenance window publishes it as any other Office file.
- A standalone import's status (`/api/sources/imports/{jobId}`) answers its
  owner alone.

Move puts files into a workspace, never out (Epo 2026-10-27):
`POST /api/files/move` `{fileIds (1-20), workspaceId, topicId?,
topicName?}` (`MoveFiles` in `store/file_move.go`).

- A standalone file is moved by its owner; a workspace file by that
  workspace's owner or the file's payer (`File.isPayer` tells the caller).
  The mover edits the target, whose file cap applies. The payer stays
  (uploader pays). Who may move is answered first (404); then a file still
  processing, or with a parse, ingest or source refresh job pending or
  running (409 `file_processing`), or already in the target (409) is refused.
  A topic move inside one workspace stays `PATCH /api/files/{id}`. Locks
  follow every workspace write: workspace rows by id, accounts, then files.
- A moved file leaves its old workspace's assignments.
- Thumbnail keys stay inside their workspace: a moved file drops a key
  borrowed from another file, and files that borrowed the moved file's key
  drop theirs (the next capture redraws them).
- Its served index follows when the target embeds in the same space: content
  only this file holds is re-tagged in place (its content row and alias name
  the target, about 1 ms whatever its size, migration 0126); otherwise it
  joins the target's copy of the same content, or content another file or
  note shares is copied into the target. Across spaces the file is ingested
  there, paid by the mover as a cross-space clone is; so is a target still
  building the same content.
  Each open source room drains (Q447): it stores what it admitted, people's
  typing and agent edits, before it closes, and its tabs reconnect through
  the access check of the new place. Every source save names the workspace
  its room opened the file in (`workspaceId`, kept across the room's saves),
  and Go checks each actor there (Q459), so the drain's final save stores
  the edits of people who are not in the target; a role lost in that workspace
  since does not refuse them either (Q634). A save that meets a moved
  checkpoint reads the file's session again as its owner's (`current`'s
  read: the checkpoint is what checks the writers), so its retry stores in
  the drain too. Right before the drain the room tells
  every tab of the move (Q454): the outbox row is
  `enqueue_source_collaboration_eviction`'s shape with type `file-moved`,
  mode `drain` and the target `workspaceId` (written directly in
  `MoveFiles`, no migration), which the room sends as a stateless message
  before Closed. The tab (`useSourceSession`, Office and text files alike;
  `fileMoved.ts`) acts on the message at once (Q467): it refetches the file
  and the lists that show it, reads the target workspace, toasts once per
  message (`file_moved_to_workspace` naming it when readable, else
  `file_moved_elsewhere`), and the open workspace page (`followMoves`)
  follows the file there, or closes it where it is (`?file` dropped) when
  that workspace cannot be read; nothing remembers the move afterwards, and
  `/files/{id}` stays put. Without the message (an old bookmark, a PDF with
  no room, a tab that was closed) the workspace page follows by the general
  rule (Q455, `useFollowOpenFile` in `routes/WorkspaceOpen.tsx`): a fresh
  settled file read naming another workspace opens the file there once that
  workspace reads, latched by the read so a slow workspace read still
  follows (Q462 L4), a standalone file goes to `/files/{id}`, and an
  unreadable file shows the usual file error with no toast. Every follow
  replaces history (the Move dialog's own navigation too) and is a normal
  open: `/workspaces/<its workspace>?file=<id>` with the mode and panels
  from this device, no page or full screen (Q462). An opened PDF never
  refetches its file, so it follows on its next open. Both workspaces'
  trees hear of it (0125 `notify_workspace_tree`).
- Entry points: Move to… in the Files page and workspace file menus (it
  replaces the topic-only move for files), the dashboard's Recent menus,
  the header of a file opened at `/files/{id}` (its payer only: that page
  reads no workspace) and the workspace Add file dialog's Your files tab
  (`GET /api/files?q=`). Clone to… opens the same
  dialog with its name field and No workspace.

Download (Epo 2026-10-27/28, `src/features/files/downloadItem.ts`). Every
item menu that has Clone to… (the Files page's file and block rows, the
workspace file tree, the open item's header) offers Download after it, to
anyone who can read the item. A file downloads its stored bytes under its own
name, as its view shows them, from its read link (Epo 2026-11-30: no saved
edits are merged in); an Office or text file reads its own link (never the one
an open started; Q818 A) and this device's copy of the bytes when it has one
(`readSourceBytes`). A note downloads as Markdown or Word
from its stored document with the editor's export (`exportNoteValue`), no
editor open; quizzes and flashcard sets offer none. Each download shows as a
Preparing row in the transfer panel until it saves, or says it failed. A
file's payer who lost access to its workspace still gets Clone to…, Download
and Delete on its Files page row (Epo 2026-10-27, D3): the read link admits the
payer (`fileReadOrPayer`), so it downloads the file's bytes, and `CloneFile`
admits it as a source; opening or restoring it in place stays refused. A lost-access
note offers neither yet: reading it for export would reach it in place.

Sources: [read link headers](../server/internal/blob/s3.go#L165),
[topic and file handlers](../server/internal/httpapi/huma_content.go#L54),
[source upload guard](../server/internal/httpapi/uploads.go#L40),
[editor asset guard](../server/internal/httpapi/editor_assets.go#L142), and
[owner storage gate](../server/internal/httpapi/server.go#L234).

### Notes and other material documents

- Owner and effective editors can create materials in a workspace. Their
  visibility is inherited from the workspace and cannot be changed separately.
- Owner and effective editors can edit the live document body and change
  material metadata through `PATCH /api/materials/{id}/metadata`. Publishing a
  material additionally requires a fully writable actor account.
- Owner and effective editors can trash a workspace material (30-day trash,
  owner-only restore and purge). For a standalone material, only its owner can
  edit, trash, restore or purge it.
- The chat agent edits materials and sources with the actor's own edit access;
  Undo of such an edit belongs to that actor alone and requires current edit
  access at Undo time.
- Materials keep no snapshot history. `materials.revision` counts content
  versions (collaboration projections and content patches); a title rename
  is last write wins, like a file rename, and carries no precondition.
- Quiz and flashcard authored-content requests require the revision loaded with
  the draft. Stale saves return 409 for standalone, workspace and embedded
  materials, including two tabs belonging to the same owner. Study progress
  and review ratings are separate per-user rows and carry no authored-content
  revision.

Sources: [material handlers](../server/internal/httpapi/huma_materials.go#L41)
and [material editor checks](../server/internal/store/share.go#L209).

### Comments and live collaboration

- Owner and effective editors can list discussions, create a discussion and
  reply in the editor, which is what they always open (Epo 2026-11-04). A thread
  is a flat list of comments with no nesting and no resolved state; threads are
  only deleted.
  A viewer has no comment controls. There is no commenter role or separate Comment mode.
- A user can edit only their own comment.
- A user can delete their own comment or discussion. Only the workspace owner
  can delete another user's comment or discussion.
- A note holds at most 500 comments in its open discussions: each
  discussion's opening comment and every reply, deleted ones included (a
  deleted comment keeps its row in the thread, so deleting frees no place;
  deleting a whole discussion does) (409 `comment_limit`; rate-limit audit
  M9, `server/internal/store/row_caps.go`). A comment is plain text of at most
  3,000 characters and carries no rich content, so there is no byte cap
  beyond the routes' 64 KiB body limit
  ([plate-editor.md](frontend/plate-editor.md#relational-comments-with-yjs-anchors)).
- Signed-in viewers get read-only collaboration tokens for content documents
  (never quiz keys): the collaboration server joins them read-only, relays no
  awareness to or from them and sends them no comment relays (Epo 2026-10-10)
  and no room presence; the presence lists only people who can edit, by
  name and avatar with nothing about their device, and an Office file draws
  no cursor for a client it does not list (Epo 2026-10-20,
  [plate-editor](frontend/plate-editor.md#room-presence)).
  The app uses them for note View, flashcard sets and quizzes. Any user may ask
  for a read token (`{access: 'read'}`), and every reader room does (View, a
  study or attempt page), so an owner's or editor's reading tab writes nothing
  the server would take (live-items REVIEW5 N2). A
  quiz's keys document (`{document: 'keys'}`) goes only to editors who can
  write: Go refuses the token otherwise (403), and the collaboration server
  refuses a read token for a keys room. An
  embedded item's room is reachable exactly as its note is (the server resolves
  `parent_material_id` first), and a note's access event also evicts its
  embedded items' rooms. Anonymous visitors must sign in to read materials.
- Discussions and comments carry their author's display name and avatar. The
  client does not resolve authorship against the current member list, so a
  contributor who has since left the workspace stays attributed and a reader
  without a roster still sees who wrote what.
- Collaboration tokens encode `write` or `read` access; a `read` token exists
  only as the downgrade an editor receives when the material's payer is frozen,
  locked or at its storage limit (`full`, grace included), or the editor's own
  account is frozen. A deleted, deletion-pending or suspended owner's material
  gets no token (`404`), and the collaboration server refuses its room as not
  found to everyone but the owner. The collaboration
  server rechecks actor lifecycle,
  current membership/share role, owner lifecycle, and current quota state when
  admitting a connection and synchronizing a refreshed token. Server-owned
  provenance travels in the same Yjs transaction as each edit, and the durable
  store rechecks every contributor's account lock in its exact debounced
  snapshot, not their role: what the room admitted saves (Q634, below). A save
  refused for a lock is never committed; the room is evicted so its in-memory
  state cannot be retried later. Workspace saves
  lock workspace, ordered accounts, then material; standalone saves lock
  ordered accounts before material, matching the Go mutation order. The server
  treats Free-only subscription history as ordinary active Free access. It
  mirrors Go's frozen state (an expired or closed Pro boundary at least 14 days
  old, including when a live Free row also exists, and usage over the Free
  limit) for both the owner and the actor, and Go's storage limit
  (`StorageUsage.Full`) for the owner. Frozen and the limit are enforced at
  admission only: authentication and the room token give `read`, and a
  writer's access is rechecked on its updates at most every 30 s (`RECHECK`
  and `recheck` in `collaboration-rs/crates/server/src/socket.rs`; Epo
  2026-11-24, kept over pushing a lock when a payer reaches its limit). No
  event announces frozen or the limit (saves, uploads, deletes and the clock
  move them), so only this recheck catches them, and such a writer keeps
  writing for up to 30 s, bounded by the per-user update allowance
  (`rate.rs`: 2 MiB and 200 updates a second, a burst of 8 MiB and 10,000
  updates, a timeout past it), the 8 MiB update cap (`ydoc::MAX_UPDATE_BYTES`)
  and the per-file caps (a note's 2 MiB of JSON, 10,000 nodes and depth 16; a
  source room's state cap). A refused update
  sends that writer a `room-read-only` stateless message and closes only its
  connection; a reconnect is refused with reason `collaboration-read-only`. A
  role lost by then is no read-only state: it closes as a revoke does (below).
  Co-editors whose access still holds stay connected, while an owner at its
  limit refuses every writer in its rooms, since they share it. The open
  editor drops to view mode under a grey read-only strip and discards its
  unsaved edits (notes and sources alike; network and other failures keep the
  source recovery path). The store (and a source checkpoint, which takes
  `sourceLockTx` without the content admission that `CheckSourceAccess` adds
  for new edits) saves updates already admitted, so up to about 30 s of edits
  may persist; neither refuses or evicts a room because a contributor froze,
  lost their role or the owner reached its limit. Locked accounts still evict
  the whole room. The server also closes the connection
  when the short-lived token expires and checks expiry on every inbound update
  or stateless event.
- **What a refusal shows** (Epo 2026-11-05). A room refusing someone on rejoining
  leaves their page: a reader's as it was, an editor's read-only under a grey "You
  no longer have access" strip with no save status (`access_lost` for notes,
  quizzes, flashcards and diagrams; `access-lost` for Office and text files). The
  editor stays mounted, showing what it holds, and the page asks for its read
  again, as a discard's notice does (`isDiscardNotice`): the item may be gone
  (someone trashed it while this person typed or was away), or no longer
  theirs, a refusal after a 4403 included (Epo 2026-11-20, "the page should
  itself refetch and show the 404 error", narrowing Q644's 4403 exception). A
  read that still answers keeps the strip. A refused read ends what shows, a
  material's, a file's and a canvas's alike (`isRefusedRead` in
  `accessLostNotice.ts`), for "This item is unavailable": it never says blocked
  rather than gone. So nobody keeps
  viewing a deleted item past their next read, and someone removed while offline
  sees that page too. A deleted item is told apart (`item_deleted`, 410, see
  Trash): an editor holding unsent edits to it keeps them on screen read-only
  under "This item was deleted. Your unsaved edits are shown here to copy
  until you discard them." until its Discard drops them; with none the page says
  it is unavailable (Q39, Epo 2026-11-19). Its trash readers, read the trashed
  item, see the same on a page that showed it live; nothing that writes stays
  on that page (the View/Edit toggles, item actions, Practice) but Properties
  and downloads made from what it shows (Epo 2026-11-20). Kicked (Epo
  2026-11-20): a read refusing access (403 or 404) after the item worked on
  the page (a room of it synced, or the page's read answered a fetch showing
  it live there or in the 10 s before), whether the room's refusal or a list
  dropping the item asked for it, adds an error toast "You no longer have access", once per
  item, and the page reads the lists showing the item again. A member's shared
  canvas its maker trashed answers its read (`GET /api/canvases/{id}`) 410
  `item_deleted` to whoever held it, as a trashed material does (review
  2026-11-20), so they see it deleted, never kicked; one hard-deleted when its
  maker leaves the workspace answers 404 and is a kick.
  A member removed from the workspace gets a notification event, and their
  workspace stream ends at its next 25 s access check with reconnects to it
  refused (404). Either one makes their page read the workspace again:
  refused, it shows the workspace unavailable, with the same toast, once, when
  the workspace worked on that page (a read of it answered a fetch since it
  opened or in the 10 s before, or the stream connected with it),
  and the stream goes on without the workspace;
  still readable (a public or redeemed link workspace), and for a member whose
  role changed, the workspace, its lists and its open items read again (Epo
  2026-11-20, see [error handling](frontend/error-handling.md)). Hiding an item and unsharing
  a canvas raise the workspace's `tree` event (migration 0189), which
  refetches the open workspace's file, material, topic and canvas lists. A close
  for one person's access change (4403, no notice) joins again in every room kind,
  so the token says what they have now: a read token gives an editor the read-only
  strip and keeps a reader live, a refused one gives the above. A lowered role's
  notice reads the workspace and its items again before that close: an item
  editor open then (a note, a quiz, a set, a diagram) drops to view on that
  read under the same read-only strip, once a live answer had said this person
  may edit (not a trashed read: restored, the item edits again); someone
  lowered while away opens with no strip (D1), and someone lowered between the
  item's read and its rooms' first token gets the strip from the read that
  token asks for. A quiz's keys
  token refused as read-only (403 `collaboration-read-only`, at their first
  token or a rejoin) counts as read-only, not as lost access, and joins nothing
  more. A quiz or set lowered while open edits again once a read says this
  person may (raised again, Q642 C; a full payer's storage freed, which takes
  no right), its editor opening anew; a note or a diagram stays read-only until
  a reload.
- ACL and lifecycle mutations enqueue room/user evictions transactionally in a
  database outbox. Redis delivery is retried with one stable eviction ID and is
  complete only after every active collaboration instance returns a positive
  acknowledgement. A negative or lost acknowledgement keeps the item retryable
  and replays a deduplicated eviction. An access change closes nothing for
  people who did nothing wrong (Epo 2026-11-05, Q634, migration 0152):
  - **Access widened: nothing queued.** Adding a member, raising a role and
    widening sharing (privacy or the share role; a share role is dormant while
    the workspace is private, so changing it, or widening from private, takes
    nothing from anyone) close no room and no connection, not even for the
    person who gained. They pick up edit at their next reload, with no hint;
    a quiz or flashcard room already open turns editable at its next token
    refresh (Q642), since a refreshed token decides that connection's access.
  - **Access narrowed: `revoke`, one row per room.** Removing a member, lowering
    a role, narrowing sharing, a link going (`link` to `private`, which clears
    its grants) and a transfer of ownership. Each instance holding the room
    checks the people connected to it against the database, which the change
    has committed to (`revoke_local` in `collaboration-rs/crates/server/src/pubsub.rs`:
    `live_role` for a material room, the gateway's access check for a source
    room), and closes those whose role no longer covers what they hold, every
    channel of theirs, with `RoomCmd::CloseUser`, code 4403 and no notice. A
    read channel needs any role; a write channel, a keys channel and a material
    room's reading tab of an editor (which is in the presence) need an editing
    role. Everyone else and the room carry on, so a
    transfer closes nobody: the old owner stays an editor. A trigger names no
    one, because a link or public visitor has no row to name; signed-out pages
    are static and join no room, so every connection has a user id and is found
    alike. A note's embedded items and a quiz's keys room go with the event as
    in every room event (`evict_children`, `evict_material_epochs`). Frozen and
    the storage limit are not revoked: the writer's recheck answers both with
    the read-only strip. Delivery is idempotent: a repeat closes
    nobody new, so a revoke is not deduplicated; a check that fails answers
    negatively and the outbox retries it; a room on no instance acknowledges,
    having no one to close, and every tab on every instance closes.
  - **After a revoke.** A token held from before is refused at the join's live
    check: a removed person as forbidden (`collaboration-forbidden`, or not found
    in a source room), a lowered editor's write token as read-only
    (`collaboration-read-only`, not found in a source room); Go then mints a
    lowered editor a read token, a removed one nothing. An open channel stops at
    the close, or, if the outbox has not delivered, at the 30 s recheck of a
    writer's next update, which closes it the same way, whichever comes first:
    4403, no notice, no `room-read-only`, no `DiscardUnsaved` incident
    (`AccessError::Revoked`). A source room's access check names a lost role with
    the code `role_lost` (`ErrSourceRoleLost`, a kind of not found), which only
    the recheck reads: a join still hears not found, so it never tells blocked
    from gone, and a file gone keeps its plain close. Frozen and the storage limit
    keep the strip. The person's last edits until the close can survive (the
    outbox's worker polls every second; at most the recheck's 30 s when it has
    not delivered), which Epo accepted (2026-11-05, the 30 s on 2026-11-24);
    the store does not refuse them, since that would discard the room under
    everyone else (Q635). What the room has not admitted gets no such
    allowance: a draft send checks its token and role again once its body has
    arrived (`checked_and_stored` in `collaboration-rs/crates/server/src/drafts.rs`),
    and holds a body no longer than its token lives; an agent edit checks its
    actor's role again after its compute, just before the room admits it
    (`edit_in_room` and `source_in_room` in `edits.rs`), with the refusal its first
    check gives.
  - **A lowered plan or a lapsed subscription: nothing queued.** A writer it puts
    over the limit hears `room-read-only` at its next update and closes alone,
    as at the storage limit (above).
  Deletion, trash, placement changes and account locks use discard, and an
  account lock closes that user everywhere; a discard that throws unsaved room
  state away also moves the room
  (a material's `room_schema`, a source's epoch) so a disconnected client
  cannot resync it (see
  [plate-editor.md](frontend/plate-editor.md#document-limits-and-rejection)).
  A moved file and a hidden item use drain: they block new room
  traffic, persist accepted pending edits, and refuse acknowledgement when that
  final store fails. Account and plan restoration flushes pending stores but
  leaves the room loaded and every connection open. Restoration user events do
  not close connections. Material outbox
  delivery resolves the current Yjs room epoch and rechecks it after eviction,
  so an event enqueued beside a discard cannot acknowledge only an obsolete
  room. A failed discard keeps the room blocked until a later retry verifies
  that unload succeeded. Within one eviction the room closes every channel
  and refuses joins and messages until it has unloaded (its task runs the
  eviction in order with its stores), and a discard whose lineage move fails is
  retried every 5 s, so a blocked room always has a retry pending. Message
  handling, authentication, token sync and room loads recheck that the room is
  available after each await, so nothing admitted before a reset lands after
  it.
- Comment creation, replies, edits, and deletion also lock the
  workspace and re-evaluate actor lifecycle and effective role in the database
  transaction that writes the row. Comments count as editing: creating,
  replying and editing are refused when the actor or the material's payer is
  frozen (`account_over_quota`) or the payer is at its storage limit
  (`storage_quota_exceeded`); deleting is not.

Sources: [collaboration token access](../server/internal/httpapi/huma_collaboration.go#L109),
[discussion/comment authorization](../server/internal/httpapi/huma_collaboration.go#L195),
and [material mode end-to-end coverage](../e2e/sharing/material-modes.spec.ts#L29).

### Quizzes and flashcards

- Readable shared quizzes can be attempted in the app by any signed-in user.
  Attempts, study progress and review state belong to the user taking the quiz
  (see Study progress below). On a shared quiz or flashcard page nothing counts,
  signed in or out (Epo 2026-11-06, Q663 A): every visitor's check takes the public
  route, and tries and ratings stay in the browser (see Anonymous quizzes,
  flashcards and notes).
- Answer keys follow one rule (Epo, 2026-10-06; details in
  [question-bank.md](question-bank.md#answer-keys-and-server-grading)):
  reading to view or study never sends them, owners and editors included
  (`GET /api/quizzes/{id}`, a quiz through `GET /api/materials/{id}`, Explore,
  signed-out pages, review sessions, the bank's View mode, and the chat agent
  for a user who cannot edit the quiz or the bank). Editing sends them to
  whoever may edit: `GET /api/quizzes/{id}/edit` uses the content-edit check,
  `GET /api/bank/questions/{id}/edit` the bank editor grant, and a clone's or
  copy's new owner edits its keys. Checking or submitting returns the key for
  what was graded; grading is server-side only and retakes are unlimited.
- Quiz/flashcard responses distinguish `isOwner` from `canEdit`. Effective
  workspace editors receive content controls without receiving owner-only
  sharing/privacy controls; viewers do not receive mutation controls.
- Owner and effective workspace editors can modify workspace quizzes,
  flashcards, and cards. The dedicated quiz and flashcard routes apply the same
  account lifecycle and storage-owner gates as the unified material API.
  Standalone quizzes and flashcards remain owner-controlled.
- Mutation contracts keep authorities separate. Material title/filing/scope use
  `/metadata`. Quiz name/scope use `/metadata` and standalone visibility uses
  `/sharing`; flashcard-set metadata uses `/metadata` and standalone sharing
  uses `/sharing`. Quiz questions and a set's cards have no REST write: live
  item rooms are their only writers (Epo 2026-10-16), under the collaboration
  server's writer checks. Ratings go to `POST /api/review/ratings` with read
  access only. Metadata paths do not accept privacy, and sharing rejects
  workspace-contained materials before writing anything.
- Signed-in viewers can read a shared quiz or flashcards, but cannot change
  its questions or cards.
- An embedded quiz or flashcard set (`parent_material_id` set) has no lifecycle
  or sharing of its own: `materialEffectiveAccess` evaluates the parent note,
  the sharing endpoint rejects it, it is hidden from the workspace tree, the
  trash listing and the agent's source list, and it cannot be trashed
  directly. Trashing, restoring, purging and cloning the note carry its rows
  along (clones rewrite the reference ids). Like the note's images, every
  content save of the note trashes the rows it does not reference once they
  were created over 60 seconds ago (`reconcileEmbeddedTx`), hidden and purged
  after one day (`unreferencedRetention`; rows trashed with their note keep the
  note's 30 days), and a save that references a trashed row again restores it.
  The minute lets a new row's block reach the note; a row whose block never
  lands (the tab closed, an undo before the save) goes at a later save, or
  with the note's purge if the note is never saved again. A refused agent edit
  trashes the rows it created at once (`DiscardEmbeddedDrafts`).
- A quiz or flashcard block an update writes into a note (a paste, undo, cut
  and paste, replayed draft, AI edit or Undo) becomes that note's own through
  the collaboration service's children pass (`collaboration-rs/crates/server/src/children.rs`),
  which calls `POST /internal/collaboration/materials/{id}/children` (service
  secret) naming the writer as `actorUserId`; Go checks that user edits the
  note (`AssertMaterialEditor`) and reads each source as them. Every block has
  its own quiz, so the pass sets `copy` on each block but one when a quiz is in
  several blocks. The note's own row answers its id, restored at once when
  trashed, unless the block asks for a copy. A copy of the note's own row, or
  another note's embedded quiz or set, live or trashed (a cut's save may have
  trashed it), whose note the writer can read, is copied under this note, a
  separate row per block in its own savepoint: questions or cards (fresh card
  ids), title as a new embedded row gets, its images as new editor assets
  sharing the stored objects, all charged to the note's payer; attempts,
  progress and review state stay with the original. A film block's file goes the
  same way (`filmIds`, `AdoptFilms`): the note's place keeps its own, another
  the writer reads becomes a file there. Anything else (unreadable,
  purged, unknown, past the writer's per-file cap) answers "" and the pass
  drops the block; `droppedAssets` lists films, pictures and clips left out,
  and only that writer is told. A copy over the
  payer's quota answers "" with `storageRefused`, and only that writer is told.
  A copy is a created row, so one whose block never lands goes at the note's
  next save after its first minute.
- Cloning a readable standalone quiz, flashcards, or material is open to every
  signed-in reader. A file or material inside a workspace, and the workspace
  itself, additionally require membership of any role or an effective editor
  grant (`assertCloneSourceTx` in `store/share.go`), or in a class an effective
  editor grant alone ([below](#class-clones)); refusals answer 404.
- One file or material clones through `CloneItemDialog` (file and material row
  menus in the workspace, Files and Blocks lists, quiz and flashcard pages,
  the public page link): a destination workspace the cloner edits
  plus a topic (existing, none, or new by name), or "No workspace"; and the
  copy's name. `POST /api/files/{id}/clone` takes `{workspaceId?, topicId?,
  topicName?, name}`, `POST /api/materials/{id}/clone` takes `{workspaceId?, topicId?,
  topicName?, title}`; an embedded row is never cloned on its own (404). The
  destination is admitted like any workspace write (workspace row, then the
  source owner's, actor's and payer's accounts in ID order): the cloner must
  edit it and neither they nor its owner may be frozen. The source access check
  runs first; the destination's member rows are read `FOR SHARE`, so a removal
  or demotion that committed after the clone's snapshot makes it retry instead
  of landing. The cloner pays for every copy, wherever it lands (its plan's
  per-file cap applies to a file, as for an upload); a standalone copy is the
  cloner's and private.
- Every copy (a clone, a bank's or a quiz's copy, a paste) takes the films it
  links by one rule (Epo 2026-12-23, "One rule everywhere";
  [films](films.md#copies-and-pastes), `store/film_copies.go`): the same film
  already in the destination is linked; one the copier reads is copied as a
  file next to the copy, the copier's to pay.
  That is the read rule, as a pasted picture or molecule is adopted
  (`AdoptEditorAssets`), not the clone rule (Epo 2026-12-22, FC-M1, "Same as
  pictures"): the film's own read, so a film hidden from members is not
  a viewer's unless an item they open shows it, while a class student or a link or public viewer who can play
  another workspace's film gets a copy, though Clone to… still refuses them
  the film file; from a standalone item, cloned or pasted from, any film of
  its owner's, as its readers play them. Any other film (hidden from them, in a workspace they
  can't read, trashed) and one past the copier's per-file cap is left out of
  the copy, which names it. Every cloned file lists the
  files it descends from, the nearest 32 (`files.copied_from`, migration
  0227): `GET /api/files/{id}/films/{linkId}`, refused as the deck's own read
  is, answers the film a slide link plays, its copy in the deck's place where
  there is one, never a copy hidden from members to a reader who can't edit
  the deck's workspace.
- File clones (single and workspace) copy ready files and partial ones
  (`failed` with a served index, a part missing), which stay partial in the
  copy so its owner, who alone may Retry processing, can retry them (parts
  design Q2); pending, processing and other failed files are not copied (a
  single clone answers 404). The file row menu, the open file's header and
  the dashboard's recent items offer Clone on those files only
  (`fileCanClone`).
- The dialog prefills `Name (copy)` (before a file's extension) while the
  destination is the source's own workspace and the plain name elsewhere,
  until the user types one. Names may repeat in a workspace, materials' as
  files' (Epo 2026-11-20, migration 0187); only a name the app makes up (a quiz named after its
  paper, an untitled note, a generated set, an agent's write) takes the next
  number, "Name 2", counted against what Files lists (a note, quiz or set,
  not trashed, embedded or a graded quiz's own; that one keeps its name). Clone spins and the dialog stays open while pending (Escape,
  an outside click and the hidden close button do nothing then); any other
  refusal shows in the dialog (`FormAlert`), not as a toast: a storage refusal
  is the cloner's own (the cloner pays), a file past the cloner's cap the
  upload's size message, an exhausted cloner the credits
  message. The workspace clone dialog behaves the same way.
- A copied note keeps a mention live only for a member (or the owner) of its
  destination; any other mention becomes plain `@Name` text, as does every
  mention in a standalone copy and in a workspace clone (whose only member is
  the cloner). Scope topics and file names are kept only in the source's own
  workspace. References to embedded rows point at their fresh copies; one whose
  row was not copied is dropped.
- Every workspace Clone (card menu, settings, the workspace picker, an
  existing dashboard link) opens `CloneWorkspaceDialog`: the create form prefilled with
  the source's icon, cover, description, tags and name (an owner's copy suffixed
  "(copy)"). `POST /api/workspaces/{id}/clone` takes the create body and the copy
  uses those values; tags travel by value, since their ids are the source
  owner's.
- A material's own tags (`PATCH /api/materials/{id}/metadata` `tags`, at most
  5) are set by whoever may change its metadata, from that editor's own
  `material` tag catalog, and shown under the title, on Explore and public
  pages. Explore matches quiz and set tags as well as workspace tags.
  Study and the separate Search feature ignore material tags. A clone or copy
  does not carry them. Edit details also accepts an optional description of
  up to 500 characters for notes, quizzes and sets. Shared pages and Explore
  cards show the written description. Changing it keeps the content revision.
- A material whose stored content the current rules refuse (a later rule
  tightening, e.g. a void element holding text), or that is over the
  material size caps, is not copied (Epo 2026-10-20): a single material clone
  answers 422 `material_content_unreadable`, like its read, and its dialog
  says the item cannot be copied; a workspace clone leaves it out with the
  rows it embeds and their assets (a note whose embedded quiz or set is
  unreadable goes whole, counted once, never copied with the reference
  dropped), copies everything else, and answers `skippedMaterials` (files
  left out), for which the dialog's toast says some files were not copied.
  The source stays as it is. A file past the cloner's per-file cap is left
  out and counted the same way, while a single file clone refuses it with
  `file_too_large`; a text file's cap is flat (2 MiB on every plan,
  [backend-storage-quota.md](backend-storage-quota.md#product-plan-limits)). The 422 belongs to routes that read stored content
  (`storedContentError` in `huma_register.go`: reads, clones, shared pages,
  their images and grades, quiz attempts and sharing, study): content a
  request sends answers 400 and content we generate that fails our own
  validation a 500, which reaches Sentry. "Refuse" is what the reads check
  (`materialdoc.Parse`, plus the size caps for the clone), not every kind
  rule: a stored mindmap missing its Mermaid block is still copied and loads
  read-only, like its source.
- Clone source content is one repeatable-read SQL snapshot. Clones never lock a
  source workspace/material as a source (a copy into the source's own workspace
  takes its row as the destination, like any write) or wait for Yjs
  persistence/projection; a stale SQL projection is an explicitly accepted
  result.
- Clones queue instead of colliding (Epo 2026-10-16). Before its snapshot a
  clone takes session advisory locks on its connection: the source's fence
  (a workspace exclusively; a file or material exclusively under its
  workspace's shared fence) and its payer's (`clone-payer:<id>`: the actor for
  a workspace or standalone copy, the target workspace's owner otherwise).
  Copies of one source, and copies one account pays for, therefore run one
  after another and never meet on blob reference counts or the payer's
  storage counter. Nothing counts clones (the counters went with Explore's
  clone order, migration 0211). Source-owner and target account locks are
  acquired in canonical ID order.
- Writers outside clones still meet a clone's snapshot. The one that matters
  is the payer's storage counter (`user_storage`): an upload reservation or
  release of the payer committing while the clone runs fails the clone's
  storage gate with a serialization failure (measured: with a busy writer
  every clone spent its attempts). The clone then runs again, 3 attempts in
  all, and once they are spent the user gets 409 `clone_source_changed`
  ("The original changed while it was being copied. Try again.") (`retryClone`
  in `server/internal/store/share.go`). Clones of different sources that share
  a blob (a file and an earlier copy of it, or workspaces sharing an editor
  asset) hold different fences, so with different payers they can still meet
  on that blob's reference row and fall to the same backstop.
- A clone reads the new row only after its fence's connection is back in the
  pool, so clones never hold one connection while waiting for another.
- Referenced ready media of a cloned material is rehomed under fresh asset IDs
  owned by the copy (in its destination workspace, or standalone); it never
  retains authorization-bearing asset IDs from the source workspace.
- A deleted, deletion-pending or suspended owner's workspaces and materials
  are no clone source: material, file and workspace clones answer `404`, and
  so does a copy into that owner's workspace (see "What everyone else sees"
  under Account lifecycle gates). Copies other users made earlier are theirs
  and stay readable.

Sources: [quiz read/attempt rules](../server/internal/httpapi/huma_quizzes.go#L74),
[flashcard guards](../server/internal/httpapi/huma_flashcards.go#L60), and
[clone handlers](../server/internal/httpapi/huma_share.go).

### Study progress

Details live in [study-progress.md](study-progress.md).

- Study progress (started, done), FSRS review state and the
  review log are private to their user. Any signed-in user who can read the
  workspace records their own with read access only: owners, members of every
  role, and link or public visitors, viewers included. Ratings need read
  access to the rated material. Reads and writes never show another user's
  rows, and the chat agent reads none. Progress always shows to its user
  (Hide study progress went on 2026-11-09, Q727 A).
- Frozen accounts record progress, ratings and Reset like anyone else (`requireAccountMutate`), since the rows are their own and
  charge no storage. Suspended, deletion-pending and deleted accounts have no
  API access.
- Rows hold ids, timestamps and FSRS numbers, are never copied by a workspace
  or material clone, and are not charged to storage. They stay when access is
  lost (unreadable until it returns) and when a workspace is transferred.
  Trashed items keep their rows, hidden until restored. Rows cascade with
  their material or workspace, and `PurgeUser` deletes all three tables at
  account purge.
- Question-bank progress (`bank_progress`, see
  [question-bank.md](question-bank.md#learner-progress-and-retraction)) is
  private the same way: any signed-in user with the bank page's read access
  records their own latest scores, frozen accounts included. Rows name bank
  question and topic ids without a foreign key, belong to no workspace (so
  transfer and clone never touch them), are not charged to storage, stay
  unread when their question is retracted or its prompt edited, and are
  deleted by `PurgeUser`. Published bank questions are retracted by the bank
  owner, never deleted. Copying bank questions into a quiz (`POST
  /api/bank/copy`) is a content write: it needs edit access to the workspace,
  and frozen accounts and full payers of the quiz are refused.
- Bank comment notices (`bank_comment_notices`, see
  [question-bank.md](question-bank.md#comments)) hold the author's name and
  address until the digest sends them and for 30 days after (Q302); a
  deletion-pending author's notices are held and `PurgeUser` deletes them.
- MCP feedback (`mcp_feedback`, see [mcp.md](mcp.md)): an outside agent's
  `send_feedback` message, kept with its user and connection until the
  account is deleted. The 4-hourly digest emails it to `SUPPORT_EMAIL` with
  the author's name and email (read at send time); a deletion-pending author's
  messages are held, and `PurgeUser` deletes the rows, while the emailed copy
  stays in the support inbox. Not charged to storage.
- Signed-out visitors keep their study in the browser only (see Anonymous
  quizzes and flashcards); they record nothing on the bank.
- A question's drawn canvas may hold pictures (Epo 2026-12-10, P8;
  [question-bank.md](question-bank.md)): each must be an `image` asset the
  question owns, the quiz's (`material_id`) or the bank question's
  (`bank_question_id`, after its write adopts or copies it in), or the save is
  refused naming it (`ErrCanvasPicture`, 422). An agent's `save_questions`
  checks every image a drawing names, its canvas ops' and each one its
  block's sent `pictures` map names, before collab, the bucket or the
  quiz's assets see anything (`checkPictures`), as a workspace canvas's
  agent writes do: the quiz's own image; for a bank question one the user
  can open, which the write copies in, and which the D33 hold on a live
  graded quiz's images covers as it covers the question's own
  (`heldBackAssets`). A picture whose asset is gone never fails a save (Epo
  2026-12-10): it stays named and shows as missing; one that exists and is
  someone else's is refused. Publishing's redraw of a lost picture
  (`DrawMissing`) reads and writes only ready, untrashed rows of the
  questions' owner (the assignment's quiz, a copied quiz, each picked bank
  question); a graded quiz made with new content draws nothing, since none
  of its rows exist yet.
  A student's drawing points to its question canvas's pictures:
  `GET /api/drawings/{id}` answers their links to whoever may read the
  drawing (its drawer, the assignment's staff), from the attempt's question,
  and only images of the attempt's own quiz, or of its graded quiz and the
  quiz that owns; any other item's reads as missing (`DrawingQuestionPictures`)
  and adds no bytes to the drawing's budget. A new quiz whose canvas names
  another item's picture is refused, as its save is (Epo 2026-12-23, "New quiz
  canvas"; `createWrittenMaterialTx`).

Sources: [study routes](../server/internal/httpapi/huma_study.go) and
[study store](../server/internal/store/study.go).

### Item banks

Details live in [question-bank.md](question-bank.md#item-banks). Banks belong to
people (Epo 2026-12-03, Canvas's model; migration `0209_item_banks.sql`).

- **Roles** (`itemBankRole`, `bankRoleSQL`): `owner` is the bank's `user_id`;
  `editor` or `viewer` comes from a workspace share (`item_bank_shares`) when
  the caller is that workspace's staff (its owner, or an owner or editor
  member by persisted membership, in any workspace kind; never viewer members,
  share-role editors, link or public visitors); `viewer` also comes from a
  link grant while the bank's privacy is `link` or `public`, and from the
  bank being `public` alone. The highest wins. A caller with none gets 404;
  one without the role a route needs gets 403.
- **What each role may do.** Viewers read the bank, answer keys included,
  copy its questions into quizzes and into banks they edit, and duplicate it.
  Editors also add, edit, delete and move out questions. The owner alone
  renames and describes it, sets its cover (Covers, below), changes its
  privacy and shares, and deletes it.
  A question's films are files of its own (`files.bank_question_id`, Epo
  2026-12-22, [films](films.md#question-banks)): `FileReadRole` lets the bank's
  readers open one as a viewer (`bankFilmRole`), and every other file rule
  (`FileEffectiveRole`, lists, search, rename, move, trash, clone, links from
  another item) finds none, for its payer and the bank's owner too. Two
  exceptions (Epo 2026-12-23): its payer sees it on their Files page and
  deletes it there, as a bank's image, and keeps opening it after losing the
  bank; the bank's editors may store its still (`EditsBankFilm`).
  Every account has one default bank (My bank), made by a trigger on `users`,
  which cannot be renamed or deleted (422) but shares like any other.
- **Sharing with a workspace** needs the owner to be that workspace's staff
  when sharing (`workspaceStaff`); the share then stands until the owner
  removes it or the workspace goes. A workspace's Study › Question bank tab
  (`GET /api/workspaces/{id}/item-banks`) is for its staff only.
- **Link.** A bank's signed link is `/open/{ib_id}.{signature}` (`ShareToken`).
  Redeeming it (`POST /api/share/redeem`, kind `bank`) records an
  `item_bank_link_grants` row while the bank is `link` or `public`; going
  back to `private` clears the grants (trigger, as migration 0096).
- **Public** (Epo 2026-12-03, the Explore redesign). A `public` bank admits
  every signed-in account (whose own account may read, as for a link) as a
  viewer with no grant row, under a live owner: it reads the bank, keys
  included, copies its questions into its quizzes and banks, and duplicates
  it, exactly as a link holder. It is listed on Explore, but not in that
  account's `GET /api/item-banks` unless it reaches the bank another way (it
  owns it, staffs a workspace it is shared with, or redeemed its link before);
  `GET /api/item-banks/{bankId}` answers `publicOnly: true` when public is the
  caller's only way in (`bankPublicRole`, `bankListedSQL`). Its link keeps
  working while public, and redeeming it then records a grant as while it is
  `link` (unlike a public workspace's): the bank joins that account's list
  and stays readable to it if the owner narrows it back to `link`. Grants
  stand while it stays link or public. A privacy change is weighed against
  the privacy read under the bank's row lock (`ItemBankPatch.adds`): private
  to link or public, and link to public, add exposure and need an editable
  account, as a new name or description does; public to link and anything to
  private only narrow it, which a frozen account keeps. Making it private
  clears the grants.
- **Owner lifecycle** (`liveBankOwnerSQL`): a deleted or deletion-pending
  owner's banks reach nobody; a suspended owner's reach only the owner, and
  Explore lists none of them.
- **Writes** need an editable account (`requireAccountEdit`; deletes and the
  settings `PATCH` take `requireAccountMutate`, the store refusing what adds),
  take the caller's account lock, then lock the bank row and re-read the role
  under it (`lockItemBankTx`).
- **Images** are charged to whoever added or copied them (Who pays, below),
  listed in their Files page, and resolve for the bank's viewers and up
  (`bankAssetReadable`). Its editors and owner upload a canvas's board,
  picture and the pictures on its board (P8)
  (`POST /api/item-banks/{id}/question-uploads`, `bankQuestionScope`;
  covers stay the owner's); until a question write by the same person adopts
  it, the upload waits in the trash and resolves only for its uploader
  (`SeesTrashedAsset`, migration 0214). Deleting a bank deletes its questions and their image
  rows. `PurgeUser` deletes the account's banks, shares and link grants and
  clears `created_by` on questions it added to other people's banks, whose
  images go with everything else it pays for; a quiz copied from such a
  question afterwards drops the missing image (`CreateQuizFromBank`).

Sources: [item bank routes](../server/internal/httpapi/huma_item_banks.go) and
[item bank store](../server/internal/store/item_banks.go).

### Covers

Workspaces, item banks, notes, quizzes and flashcard sets take cover art, a
style or an uploaded image (Epo 2026-12-05, notes 2026-12-08; thumbnails.md
Cover images; storage in backend-storage-quota.md Cover images). No other
material takes one (422).

- **Who sets it**: whoever edits the item's details, through its details
  patch (`cover` sets it, `clearCover: true` removes it, both at once is 422):
  a workspace's owner and editor members (`PATCH /api/workspaces/{id}`), a
  bank's owner (`PATCH /api/item-banks/{bankId}`), a note's, quiz's or set's
  owners and effective editors (`PATCH /api/materials/{id}/metadata`,
  `PATCH /api/quizzes/{id}/metadata`, `PATCH /api/flashcards/{id}/metadata`). The item's cover-uploads route
  admits the same people, and an image cover must name a finished cover upload
  of the same item (422 otherwise), so no item shows another's image; saving
  the cover it already has passes even once that image is gone. Others get
  the routes' usual 403 or 404.
- **Frozen accounts** may remove a cover, a recovery action, but neither set
  one nor upload an image (`account_over_quota`), on what they or a frozen
  payer own.
- **Reading**: the cover comes with every read of the item, and an image
  cover's link is signed only for items the caller reads, so it follows the
  item's read rule (a stranger gets a public item's).
- **Payer**: the uploader pays for an uploaded image; a clone or duplicate
  keeps it as its own row charged to whoever copies it. The uploader sees each
  on their Files page, named after its item, and deletes it there, also after
  losing access to the item (an editor member removed from the workspace).
  Item editors remove an image by changing or removing the cover.

Sources: [cover store](../server/internal/store/covers.go),
[cover uploads](../server/internal/httpapi/editor_assets.go),
[store test](../server/internal/store/covers_test.go),
[route test](../server/internal/httpapi/covers_test.go).

### Drawing answers

A drawing part's answer is its saved board, board JSON in its row
(`drawings.board`, Epo 2026-12-12), and its picture (the marking image: an
assignment's kept with the attempt, Epo 2026-12-02; a practice check's for
good, Epo 2026-12-10), the picture and pasted pictures stored under
`drawings/<attempt or user>/`, charged to
the person attempting in practice and to no one in an assignment (Epo
2026-11-25; see [study-progress.md](study-progress.md) and
[backend-storage-quota.md](backend-storage-quota.md#drawing-answers)).

- **Writing (assignment Done).** `PUT /api/assignment-attempts/{id}/drawings/{partId}`
  writes nothing to the bucket until `CheckAssignmentDrawing` passes: the
  caller's own running attempt, in a class they still belong to, the attempt's
  time not run out, a drawing part of its frozen copy, and the caller's account
  state; storage never blocks it (Epo 2026-11-08) and it never charges the
  member (Epo 2026-11-25); once the attempt is submitted and the assignment
  billed it goes on the maker's storage (Epo 2026-12-01,
  [backend-storage-quota.md](backend-storage-quota.md#submissions-billed-at-the-close)). A part answering in the canvas above takes
  none unless it is the first part answering there, whose drawing answers
  them all (`drawingPartIn`, `questions.DrawingParts`; Epo 2026-11-23); a
  practice check sending one under another is refused the same way
  (`planGrading`, 422). Another member's attempt, an unknown one or a
  malformed id (the id names the bucket folder: at most 64 of `[A-Za-z0-9_-]`)
  is refused first; the save checks it all again in its transaction. The
  browser makes the picture under every marking, manual included, and the
  server keeps it (Epo 2026-12-02). `DELETE` on the same path (Done on an
  emptied board) takes the same checks.
- **Writing (practice Check).** The boards a check sends are written under the
  learner's own folder after marking, and only once the learner's storage has
  room for them and their images (`AssertStorageRoom`, before any model is paid
  for, Q694). A quick check of a quiz in a note keeps nothing.
- **Reading.** `GET /api/drawings/{id}` (`ReadableDrawing`) opens a drawing for
  whoever drew it, and an assignment's drawing for the class's owners and
  editors while they are staff, as links to its picture and its pasted
  pictures, and `GET /api/drawings/{id}/board` answers its board JSON under
  the same rule; another member, a teacher who left, an
  outsider, and the owner over a member's practice drawing get 404. Files ›
  Canvas's list (`GET /api/drawings`) links each listed drawing's picture for
  its payer alone (Epo 2026-12-10). No shared page reads a drawing.
- **Marking.** A drawing's drawn sample answer image goes to the model only
  when it is a ready, untrashed image of the quiz checked or of the
  assignment's frozen copy; otherwise the part stays Not marked.
- **Deleting.** A payer deletes their marked practice drawings from Files ›
  Canvas (`DELETE /api/drawings/{id}`, `DELETE /api/drawings`); one still
  waiting on marking is not listed and not found. An assignment's drawing is
  listed once the assignment has closed and, under Show grades Manual, its
  grades are released (Epo 2026-11-08), but is never deleted: it stays as
  handed in, as submitted uploads do (Epo 2026-11-25), and goes with its
  assignment. A drawing answering
  several parts in one canvas counts as marked only once every shared canvas
  part of its question is (`sharedUnmarkedSQL`), for this list and for a
  leaver. Drawings go with their assignment, with
  a practice attempt's quiz when it is permanently deleted, and a leaver's
  marked ones go as they leave.

### Workspace canvases

The teacher's drawing picker asks `GET /api/canvases?includeShared=true`
for a page across workspaces. The opt-in applies the canvas role before
pagination (`lostCanvasSQL`). The ordinary account list stays personal.
`GET /api/canvases/{id}/snapshot` checks a live canvas read in Go and
again in collab as that actor, including for viewers. The reply holds
a V1 update and that canvas's own image ids. The browser copies only
eligible images into the destination on its own ordinary write path.
There is no continuing link or change to the source. Unsynced local edits
are absent. A canvas in the Trash is never a source.

A canvas (Epo 2026-11-09; any number per member and workspace since Epo
2026-11-12) is a standalone material of kind `canvas`, owned and paid for by
the person who made it. One drawn in a workspace names it in
`canvas_workspace_id` and sits in no workspace (`workspace_id` is null), so
no workspace read lists it; one made on the account's Canvas page names none.
Its board is drawn in the canvas's collaboration room (Epo 2026-11-18, one
room per canvas whether it is shared or not;
[plate-editor](frontend/plate-editor.md#the-boards-tools), The canvas's room).

- **Private or shared (Epo 2026-11-18).** A new canvas is private: its creator
  alone holds it. `materials.canvas_shared` (migration 0182; only a canvas
  with a `canvas_workspace_id` may carry it) shares it with the workspace it
  was drawn in, and its members then hold it by their workspace role. There is
  no per-canvas invite, grant, link or public state
  (`UpdateStandaloneMaterialPrivacy` refuses a canvas), and a canvas of one's
  own, in no workspace, is never shared (`PATCH` answers 422).
- **The role** is one rule in Go (`materialAccessRow.canvasRole`, read by
  `materialEffectiveAccess` and `ReadableMaterialIDs`) and in the
  collaboration server (`access::canvas_role`, read by `live_role`):
  - in no workspace: its creator is `owner`, anyone else has none;
  - drawn in a workspace: someone with no role there has none, their own
    canvas included, so a leaver and a link or public visitor hold nothing
    (Epo 2026-11-09). A workspace whose owner's account is deleted, being
    deleted or suspended gives no role;
  - its creator, while they have a role there, is `owner` whatever that role
    is, so a creator who is a workspace viewer still draws on their own;
  - once shared, every other member holds their workspace role: owners and
    editors draw, viewers watch;
  - the `hidden` flag, link grants and share roles never apply to a canvas.
- **The room token** (`POST /api/materials/{id}/collaboration-token`, the
  route every material uses; the refusal a canvas had before is gone) carries
  `write` for `owner` and `editor` and `read` for `viewer`, and answers 404 to
  anyone with no role. It is `read` for everyone while the canvas's payer (its
  creator) is frozen or at its storage limit, and for an actor whose own
  account is frozen; a `keys` document is refused for a canvas as for any
  material that is no quiz. The collaboration server rechecks the role on
  its own schedule (`LiveAccess::access`).
- **Revoking.** Taking a shared canvas back queues a `revoke` for its room
  (`materials_canvas_unshared_eviction`, migration 0182): the room stays
  loaded, its creator stays joined and only the channels whose role no longer
  covers them close. Sharing widens access and queues nothing. A membership,
  role or lifecycle change in the workspace rechecks the channels of that
  workspace's canvases too (`enqueue_workspace_collaboration_evictions` also
  selects `kind='canvas' AND canvas_workspace_id`). A share or an unshare,
  like any list-visible write of a canvas (made, renamed, trashed or
  restored, deleted with a leaver), raises the `materials` tree event of the
  workspace it names (`materials_canvas_tree_notify_after`, migration 0189;
  the row's `workspace_id` is null, so the materials tree trigger skips it).
  An open workspace page reads its canvas list again on that event, as the
  picker does each time it opens.
- **The routes.** `GET /api/canvases` lists every canvas the caller made
  (their own first, then the ones they drew in workspaces); with
  `workspaceId` (members only) the ones they drew there and the other members'
  shared ones, each row carrying `shared`, `own` and, on another member's,
  `creatorName`. A canvas whose creator's account is not live is left out, as
  `GET /api/canvases/{id}` would not open it. `POST /api/canvases` makes a
  private one (an editing account needed, a member when a workspace is named).
  `GET /api/canvases/{id}` answers anyone with a role (404 otherwise) with
  `shared`, `own` and what a note's read says of the caller's editing, in its
  field names (`editingOf`, shared with `materialResponse`): `role` (owner for
  the creator, else the workspace role), `capabilities` (`canEdit` off while a
  frozen account, the caller's or the creator's, makes it read-only;
  `canEditContent` off also while the creator is at its storage limit) and,
  for an editor no frozen account stops, `storageFull` (`self` or `payer`), so
  the page shows the note's read-only or storage strip and tells a narrowed
  editor from a viewer. `PATCH /api/canvases/{id}` with `{shared}` shares or
  takes back. `PUT /api/canvases/{id}` (the saved board) is gone, and a
  board asset for a canvas is refused with 400 (`createMaterialBoard`): a
  board asset is a quiz's or bank question's alone, a drawn sample answer's
  or a canvas block's board, board JSON in its row (Epo 2026-12-12).
  `UpdateMaterial` refuses a content patch for a canvas (its document is
  written by its room's projection alone).
- **Who shares, renames and deletes (PROVISIONAL, open question 3 of the
  canvas build, with Epo: who administers a shared canvas, and may a
  workspace viewer share their own).** As built, the creator alone
  (`canvasAdmin`): `SetCanvasShared` answers 403 to another member who holds
  the canvas and 404 to anyone who does not; sharing also needs the creator to
  be an owner or editor of the workspace at that moment (`canShareCanvas`,
  read under the workspace's mutation lock, so a role change landing at the
  same time is seen), while taking back needs no role; a frozen creator does
  neither (`requireAccountEdit`, `assertEditableTx`), so a frozen creator
  cannot unshare. Rename (`UpdateMaterial`) is refused for anyone but the
  creator, though a shared canvas's editors pass the route's
  `AssertMaterialEditor`. Delete follows the standalone rule: only the owner
  of a material in no workspace trashes it. A workspace owner who did not make
  the canvas can do none of the three.
- **Leaving (PROVISIONAL, open question 2: a shared canvas whose creator
  leaves or is removed).** As built, every canvas a member drew in the
  workspace is deleted when they leave or are removed, shared ones included
  with what the other members drew on them (`dropLeaverCanvasTx`, decided for
  private canvases, Epo 2026-11-09). It also goes with the workspace.
- **Images.** An image on a canvas is an `image` editor asset of the canvas
  material, charged to whoever uploaded it (`lockEditorAssetScopeTx`): the
  creator, or on a shared canvas a member whose role there is owner or editor,
  read under the material's row lock so an unshare has landed or waits. A
  viewer is refused, and nobody adds to a canvas whose creator is frozen.
- **An editor's images on a canvas they lost.** An editor who put images on a
  shared canvas keeps paying for them after the canvas is taken back or they
  leave the workspace. The Files page and its Embeds rows mark such an image
  `lostAccess` as they mark an item of a lost workspace
  (`lostCanvasSQL` through `embedHomeLostSQL`: the caller holds no role on the
  canvas under its creator's lifecycle): the row keeps the canvas's title and
  drops its material and workspace ids, so it can be deleted and never opened;
  the title is blank too once the workspace's owner, or for another member's
  canvas its creator, is no longer live (`embedHomeTitleSQL`). When the leaver
  is the creator the canvas itself is deleted, and its images with it.
- It is never cloned (`CloneMaterial` refuses it), hidden or filed, and no
  agent tool, command or detailed read reaches it: the collaboration server
  answers 409 `unsupported_operation` to an agent inspect or edit, a
  replace-block command and the live read of a loaded board. It takes no
  comments: creating a discussion or adding a comment on a canvas answers 400
  (`assertCommentableTx`, as `UpdateMaterial` refuses its content patch), so
  no row is written that nothing shows. The global search lists every canvas
  the caller holds a role on (`NOT lostCanvasSQL`): their own and the other
  members' shared ones, each linking to its Canvas panel or page at that
  canvas (`?view=canvas&c=` or `/canvas?c=`).
- **From the Trash** (Epo 2026-11-12, as a note or file). A trashed canvas is
  in its creator's Trash alone (it sits in no workspace), and its creator alone
  opens it from there (`trashReaderSQL`, `TrashedCanvas`): `GET
  /api/canvases/{id}` answers with `trash` (`episodeId`, `purgeAfter`,
  `canRestore`), no `role` and every capability off but `canView`, and `GET
  /api/canvases/{id}/board` with the stored board, `{updates}`: the room's base
  state then each stored update in order, Yjs V1 and base64, empty for a canvas
  never opened (`TrashedCanvasBoard`, one statement so a fold drops nothing).
  It joins no room, as a trashed note reads its stored content: the room token,
  every room and every other write still refuse a trashed canvas, and the board
  route answers 404 for a live canvas (its board is its room's) and for anyone
  else. Its images resolve for the creator as a trashed note's
  (`MaterialInTrashFor`). Restore makes it live at a new room schema.
- Known and left as built (the Go review, 2026-11-18): a creator
  lowered to workspace viewer stays `owner` of their canvases, so one they
  shared stays shared and they keep drawing and uploading there, though they
  can share no other; and the suspension or deletion request of a workspace
  owner closes the rooms of that owner's own materials only, so members'
  canvas rooms there last until their 5 minute tokens end, the same gap
  member-paid workspace materials have.

Sources: [canvas store](../server/internal/store/canvas.go),
[access](../server/internal/store/share.go),
[routes](../server/internal/httpapi/huma_canvas.go),
[lost rows](../server/internal/store/listing.go),
[migration 0182](../server/migrations/0182_canvas_shared.sql),
[collaboration access](../collaboration-rs/crates/server/src/access.rs).

A paper (an assignment answered on paper, migration 0161) is the member's own
standalone uploads, linked to the attempt by `files.attempt_id`, so a viewer
member hands one in and no other member sees it. Its member adds, removes and
orders files while the attempt runs; `GET /api/assignment-attempts/{id}/paper/{fileId}/links`
signs a file for its member and, once submitted, for the class's owners and
editors (`PaperFileBlob`); nothing else reads it. A member hands in one paper
per assignment whatever the attempts, which count answers in the app only, and
the first start picks the way for good (Epo 2026-11-25): after a paper nothing
starts (`409 paper_handed_in`), and after an online answer no paper does
(`409 answered_online`). The files go with the attempt
and its assignment (cascade), never list in search, Recent, account chat
(`AccountDocuments`, `AccountDocumentAccess` and the pipeline's standalone
legs skip `submission_position`) or the trash path, and open read only for their
member (no editing session: `SourceSession` reads, and `sourceActorsAllowed`
refuses an edit with 403; Q714, finding 4). Once submitted their member keeps
them as handed in (Epo 2026-11-25, as Google Classroom and Canvas keep a
turned-in file), and only staff delete them, from the Submission files tab
(below, Epo 2026-12-02), not the Files page (Epo 2026-11-26): their member has no
Delete, their member's PDF marks are refused (`annotationLock`, 403), and a rename or move
answers 404 (`UpdateFile`, `readMovingFilesTx`), since staff may grade at any
time after the due date. An upload session remembers it was a submission
(`upload_sessions.submission`), so one whose attempt or assignment was deleted
mid-upload never lands as an ordinary file. A leaver's papers go once read with nothing waiting
(`dropLeaverSubmissionsTx`). A frozen account still attempts
and submits, drawings and papers included (Epo 2026-11-08, O4): an answer is no
material it edits.

A hand-in (an unmarked assignment that takes files, migration 0162, mocks S3
and T2) is the same kind of file, linked by `files.hand_in_assignment_id` to
the assignment and owned by its member. The member adds and removes files
(`DELETE /api/assignments/{id}/hand-in/{fileId}`) while the hand-in is open:
not handed in and the assignment not closed (by hand, or at its due date under
No late submissions); without No late a due date that passed still takes work,
which the Members tab shows Late. Hand in (`PUT /api/assignments/{id}/done`)
needs a file, asks first and is final (Epo 2026-11-25): there is no Undo, and
`done: false` on a hand-in is `409 hand_in_final`, also once the owner turns
uploads off while the member has hand-in files.
`GET /api/assignments/{id}/hand-in/{fileId}/links` signs a file for its member
and, once handed in, for the class's owners and editors (`HandInFileBlob`).
The files go with the assignment (cascade) and with the member as they leave the
class. Handed-in files list on the Assignments page's Submission files tab
(below), not on the Files page; files a member added but never handed in list
on the Files page once the assignment closes, and only those can be deleted
(`DELETE /api/papers/{id}`, `DeleteLeftHandIn`). Like a paper's they are out of
account chat. They
are stored as uploaded and never parsed, so a legacy Office file handed in is
not converted and stays a `.doc`, `.xls` or `.ppt`: Retry processing refuses
a hand-in's file (`409 revision_conflict`), which the file viewer's Convert
button cannot know
([frontend/office-files.md](frontend/office-files.md#legacy-office-files)).

The Assignments page's Submission files tab (Epo 2026-12-02,
`GET /api/workspaces/{id}/submission-files`, `ListSubmissions`) lists a
class's submissions with uploaded files, a submitted paper's and a handed-in
hand-in's: every member's for the class's owner and editors, the caller's own
for any other member, nothing for a link or public visitor. Only owners and
editors delete, a whole submission's files at once
(`DELETE /api/workspaces/{id}/submission-files/{assignmentId}/{memberId}`,
`TrashSubmission`, Epo "staff only"), only submitted work, and not while its
paper is not read yet, a failed read included (409 `paper_reading`; the member's attempts are held
`FOR SHARE` from that check to the trash, so none is submitted in between); a
member still never takes back what they submitted. The files go to the trash (`trashed_at`,
`purge_after` 30 days on, one `trash_episode_id`, purged by `SweepDueTrash`)
but no page lists them: `ListTrash`, restore and purge by id, and the trash
readers (`TrashedFile`, `fileWorkspace`, a trashed file's marks) skip
submission rows, while Grading, the member's page, the AI's paper read and the
file links (`paperFiles`, `handInFiles`, `paperTextGap`, `PaperFileBlob`,
`HandInFileBlob`) skip trashed ones. Support restores a submission within the
30 days by clearing its files' trash fields (`UPDATE files SET
trashed_at=NULL, trashed_by=NULL, trash_episode_id=NULL, purge_after=NULL
WHERE trash_episode_id=…`); they then show again and count on their maker's
bill again
([backend-storage-quota.md](backend-storage-quota.md#submissions-billed-at-the-close)),
though an ingest job the delete cancelled does not restart.

Sources: [drawing routes](../server/internal/httpapi/drawings.go) and
[drawing store](../server/internal/store/drawings.go).

### Workspace chat, AI completion, and generation

- Persisted streaming chat and chat history are open to any signed-in actor
  with an effective workspace role (`WorkspaceEffectiveRole`: membership raised
  by link/public privacy and share role), so link-shared and public workspaces
  let viewers and editors chat. Conversations are private to the user who
  created them, even inside the same workspace, and are never cloned.
  Revoking privacy leaves old threads in place but unreadable. The owner of a
  thread pins, renames or archives it (`PATCH /api/conversations/{id}`;
  archiving drops the pin), lists archived threads with `?archived=true`, reads
  one of their own by id (`GET /api/conversations/{id}`, 404 to anyone else), and
  unarchives or deletes all of them per workspace
  (`POST …/conversations/unarchive`, `DELETE …/conversations/archived`); none
  of these count as activity, so `updated_at` keeps the list order. Chat and Generate
  use the chat slot's default model and thinking level for each request. Note ghost
  text runs on the editor slot's default pin while the user's note AI switch
  is on (`users.note_ai_enabled`; off answers 403 `note_ai_disabled` before
  any spend) and needs workspace editor access.
- Generation, the chat `generate_material` tool, and the internal material
  callback follow the effective role: owner, member editor, or share-role
  editor. The gateway sends `canGenerate` to the pipeline, which omits the tool
  from the prompt and refuses calls otherwise.
- Pending-source context: the gateway forwards the `pending_sources` chat event
  only to actors whose effective role can edit, so viewers never see the
  notice. Manual and automatic reprocessing (`RequestSourceRefresh`) are
  owner-only; editors see the label without the process-now button.
- Generated material storage is charged to the actor, who is its author and
  payer (uploader pays).
- Inference credits are billed to the actor (`BeginProviderSession` /
  `llm_credits_exhausted`). Ingest claim-time checks owner lifecycle/storage
  and actor lifecycle/credits separately. Ordinary ingest also requires the
  actor to remain the workspace owner or an effective editor at claim,
  heartbeat, provider admission, and every final write. A demotion or removal
  cancels the exact job attempt and reservation. These boundaries use the same
  lock order as workspace mutations: workspace, ordered accounts, membership,
  file, then job, followed by the exact attempt when provider admission needs
  both. Suspended, deletion-pending, deleted, and access-revoked actors cannot
  start or continue billed work.
- Workspace chat stays open to frozen accounts. A frozen actor or owner leaves
  the agent its read and trash tools (no edit, create or restore tools), and
  generation refuses before spending credits. The chat's Library switch grants
  `library.read` per turn to any role that can chat; it adds no write tools.
- An owner at or over its storage limit (full or grace) leaves the agent
  without its create and edit tools (restoring from trash stays, since it
  grows nothing), and generation is refused with `storage_quota_exceeded`
  before any credits are reserved or spent.

Sources: [chat effective-role guard](../server/internal/store/chat.go#L191),
[chat stream admission](../server/internal/httpapi/server.go#L487), and
[generation credit policy](../server/internal/httpapi/generation_credits.go#L3).

### Account chat

- Account chat (`/chat`, `POST /api/chat/stream`) is a conversation with no
  workspace, readable and writable by its user alone (`GetConversation` on
  owner); it is never shared or cloned. Its reach is the user's owned
  workspaces, member workspaces under a live owner (not suspended,
  deletion-pending or deleted) and their own items with no workspace (D2,
  `accountScopeSQL`); link- and visit-only workspaces are out.
- Every account-scope tool call checks its target through
  `AccountDocumentAccess`: a file or top-level material (an embedded one as its
  note) is readable with any role in a scope workspace and editable with the
  workspace's effective editor role; an item with no workspace only by its
  owner. Trashed items, items under a trashed note and missing items answer one
  generic not found, except `moved_out` for a file this user's account chat
  edited that now lies out of reach (Q489). The internal routes
  (`/api/internal/documents/access`, `/changes`, `/changes/resolve`,
  `/workspaces`, and the account scope of documents, materials, files and
  receipts) need the pipeline secret and refuse a suspended, deletion-pending
  or deleted actor.
- A thread stays its owner's to open after they lose a workspace it drew on
  (removed, left, or its owner no longer live; Q522): every message with its
  citations' stored snippets and names, and its kept results. The thread opens
  no files: a citation click reads the item again (`routes/AccountChat.tsx`),
  and one now out of reach answers 404 and opens on its own page with the
  usual file error. Workspace chat threads keep their own rule (above).
- Writes are bound to the actor's own account conversation, and a workspace
  conversation cannot stand in for one (or the reverse). A create lands in No
  workspace, or in a scope workspace the actor can edit when the call names
  it. Trash and restore stay workspace chat tools.
- Operations: read, create, edit and `workspace.create`. A frozen actor keeps
  read only; a full one (storage) loses create and edit. `create_workspace`
  goes through `createWorkspaceTx`, which refuses a frozen account and counts
  against the combined owned and joined workspace cap (`gateWorkspacesTx`).
- Inference is billed to the actor. Voice input in account chat takes the
  voice rate class and names only the caller's files with no workspace or in a
  workspace they still reach.
- A text or Office file with no workspace is inspected and edited like any
  other: Go checks the actor per call, and its source session admits only the
  file's payer.

Sources: [account scope](../server/internal/store/account_scope.go),
[account routes](../server/internal/httpapi/internal_account.go) and
[changes routes](../server/internal/httpapi/internal_changes.go).

### Personal account features

Events, tasks, labels, notifications, integrations, billing, search, quiz
attempt history, and study progress and review state are scoped to the
authenticated user's own rows, not to a workspace role. Frozen users delete events, tasks and labels but
neither create nor edit them (the Schedule page hides event and label Edit);
account settings (profile, locale, model preferences, LLM keys, notification
preferences, account deletion), notification read markers, quiz attempts,
study progress and review ratings stay open. A frozen account edits nothing
else: deleting a single flashcard and saving or deleting a PDF private
annotation are edits and refused, while trashing whole files, materials and
sets stays allowed.
Planner, preference, credential and attempt writes recheck account
lifecycle under the user-row lock in the mutation transaction rather than
relying only on middleware admission.
These rows sit outside storage, so their count is capped (rate-limit audit
M9, `server/internal/store/row_caps.go`): 5,000 schedule events per user
(409 `event_limit`); and a class holds at most 500 assignments in all, drafts
and closed ones included (409 `assignment_limit`), 100 of them open (409
`assignment_open_limit`: making one published, publishing a draft and reopening
a closed one each need a place; closing or deleting one makes room; Epo
2026-11-10). The thinking canvas was removed whole (Epo 2026-10-24,
Q242; migration `0110` drops its table).

Source: [schedule lifecycle gates](../server/internal/httpapi/huma_schedule.go#L47).

## Account lifecycle gates

Account lifecycle is evaluated after identity authentication and before or
during a write. Severity is ordered as deleted, deletion pending, suspended,
then storage state. The same boundary is enforced for Clerk, development, and
E2E identities.

| Account state       | Hold/use a session | Read, download, chat | Create/upload/clone                                                    | Edits, comments, widening exposure, deleting a card or PDF mark                     | Trash whole items, narrow exposure | Material document editing                          |
| ------------------- | ------------------ | -------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ---------------------------------- | -------------------------------------------------- |
| `active`            | Yes                | Yes                  | Yes, subject to role and hard quota                                    | Yes                                                                                  | Yes                                | Full write                                         |
| `active` at `full`  | Yes                | Yes                  | Storage growth fails the hard quota                                    | Organizing and sharing yes; content, comments, cards and PDF marks view-only where this account pays | Yes                                | View only where this account pays                  |
| `over_quota_grace`  | Yes                | Yes                  | Yes, but storage growth fails the hard quota against the Free limit    | Organizing and sharing yes; content, comments, cards and PDF marks view-only where this account pays | Yes                                | View only where this account pays                  |
| `over_quota_frozen` | Yes                | Yes                  | No                                                                     | No, nowhere for the actor, and for nobody where this account pays                    | Yes, subject to role               | Read only, as actor or as payer                    |
| `deletion_pending`  | No                 | No API access        | No                                                                     | No                                                                                   | No                                 | No                                                 |
| `suspended`         | No                 | No API access        | No                                                                     | No                                                                                   | No                                 | No                                                 |
| `deleted`           | No                 | No API access        | No                                                                     | No                                                                                   | No                                 | No                                                 |

**What everyone else sees** (Epo 2026-10-16). A deleted, deletion-pending or
suspended owner's workspaces and their content answer the same non-disclosing
`404` to members, other signed-in users and anonymous link or public viewers on
every content path: the workspace itself and the lists (workspace list,
search, member-scope Files, Explore), files (source sessions, links,
downloads, previews, thumbnails), notes and materials (reads, collaboration
tokens and live rooms), editor assets, comments, chat, study pages and clone
sources, and a copy into that owner's workspace. The answer comes before
anything that could reveal the owner's state: the role read
(`workspaceRoles`, `materialEffectiveAccess`, `sourceActorsAllowed`) leaves the
workspace out, and a write that locks accounts before reading roles maps the
owner's locked account to not found (`HideOtherAccountLock`). The same holds
for the other accounts a user-facing write checks (review C2): an item's
payer on material and file writes (`lockWorkspaceMutationTx` with its extra
accounts, `assertContentEditableTx`, `UpdateMaterial`, `UpdateFile`, the
source edit lock, editor assets, the bank's copy into a quiz) and a
transfer's recipient. The caller gets a plain not found, never that
account's lifecycle state or suspension reason; the caller's own lock and a
frozen payer (view-only, no reason) still read as such. The collaboration
server's internal checkpoint keeps the payer's lock, as it reaches no person. Becoming locked evicts
with `discard` the rooms of the materials the owner pays for, of every
material in the workspaces they own (what other members made and pay for
too, and canvases drawn there; migration 0194) and of their source files
(migration 0090) (`user_acl_eviction_trigger`), so open viewers and writers
reconnect through that check. A member's unsynced edits in that owner's notes and files are dropped
on the 404, as for a deleted owner: the browser cannot tell it from a
deletion. The owner keeps the locked-account answer of their own session, so
their own drafts are kept. Copies other users already made belong to them and
stay readable. The 404 applies to new requests: presigned links handed out
before stay valid until they expire (about five minutes for file and asset
links, up to two hours for thumbnail links), and shared pages the edge cached
are served for up to five minutes. An editor asset kept on a member's device
stops showing at its next check: on the next load after 5 minutes, or within
5 minutes while shown; offline it shows until the connection is back.

Grace and frozen accounts may still open a Pro Checkout session: resubscribing
is a recovery action, not content creation. Checkout completion retrieves the
full Stripe subscription when the event carries only its expandable ID before
projecting paid entitlement. Deletion-pending, suspended, and deleted accounts
remain ineligible, and a raced paid Checkout is compensated instead.

One subscription Checkout per user is open at a time (Epo 2026-10-21). A second
Subscribe click while the first is still open at Stripe for the same plan
returns the same Stripe page; an open one for another plan is expired at
Stripe, recorded expired, and a new one starts; one Stripe already expired is
recorded expired and replaced. `subscription_exists` answers only a real
subscription (or a Checkout Stripe already completed, whose webhook records
it); the open session is read again after the expire, so one that completed in
between answers `subscription_exists` instead of opening a second Checkout. A click that meets the first request's Checkout still being created
answers `409 checkout_starting` ("Checkout is still opening").

`over_quota_grace` behaves exactly like an active account at 100%: the lapse
applies Free limits, stored bytes are over them, so every storage-creating
write fails with `storage_quota_exceeded`, while sharing and invites keep
working. An owner at or over its limit (usage level `full`, which grace always
is) also makes everything it pays for view-only, for owner and members alike:
edit mode, comments and annotations are off (refused with
`storage_quota_exceeded`, capability `canEditContent`), while renaming,
reordering, moving between topics and trashing still work (`canEdit`). It is
enforced at admission only, like frozen; see
[backend-storage-quota.md](backend-storage-quota.md). `over_quota_frozen` is read-only apart from reading, downloading,
trashing or deleting whole items, workspace chat, narrowing exposure, transfer,
quiz attempts, the user's own study progress and review ratings, billing and
account settings, in both directions: the frozen user edits nowhere, healthy
owners' workspaces included, and every role is read-only in workspaces the
frozen account pays for. Refusals use `account_over_quota`. Grace lasts 14 days
after a paid period lapses; frozen is the state after that window. Neither
state deletes content. The states exist only when the paid period has lapsed
**and** stored bytes exceed the applicable limit. A concurrent live Free
subscription selects Free limits but does not erase the most recent expired Pro
boundary used to derive grace or frozen.

**Renewals and failed payments.** An `active`, `trialing` or `past_due` row
stays live until `current_period_end` + 48 hours (`renewalTolerance` in
`store/subscriptions.go`, mirrored in `pipeline/store/db.py` and
`collaboration-rs` `access.rs`). Stripe moves the period forward when it
renews, but its webhook can land after the old period end; without the
tolerance an over-Free Pro account would briefly drop into grace, fail ingest
jobs and receive an over-quota notice that cannot be withdrawn. A row still
expired after the tolerance (a missed renewal or cancellation, until the daily
reconciliation repairs it) lapses with grace counted from `current_period_end`.
During Stripe's retries the subscription is `past_due` and keeps Pro, with no
banner or notice; a retry that succeeds turns it `active` with nothing to
revert. After the last failed retry Stripe cancels the subscription (the
configured final action, runbook §12.4) and the 14-day grace starts from its
`ended_at`. A subscription's end time is fixed by its first non-entitling event
(Stripe's `ended_at`, else that event's time, which covers `unpaid`, stored as
`canceled`); later events never move it and returning to an entitling status
clears it, so the grace start and the over-quota notices keyed to it stay put.
A live Pro subscription that ends without cancel-at-period-end, from a webhook
or from reconciliation closing a row Stripe no longer reports, sends the "Pro
ended" email (`subscription-ended`) once per subscription; a cancel-at-period-end
subscription already sent "Pro cancelled" and gets none. Notifications and
emails already sent stay sent when an account recovers.

Store-level enforcement sits in the workspace edit lock
(`lockWorkspaceEditorMutationTx`, which checks the actor; trash and topic
deletion use `lockWorkspaceEditorRecoveryTx` without the check; a frozen owner
narrows only what it pays for), the
settings and sharing writes, standalone material updates (privacy narrowing
excepted), comment writes, source sessions and the storage gate. Content
admission (`assertContentEditableTx`: material content, comments, PDF marks,
source edits) checks the item's payer: frozen, locked or at its storage limit. Handlers use
`requireAccountEdit` for the actor's own create/edit routes and
`requireAccountMutate` for the actions a frozen account keeps.

Suspended, deletion-pending, and deleted identities are rejected by the auth
middleware before resource roles are evaluated. Long-lived notification,
ingest, and collaboration connections re-check expiry or account access and
close after the state changes. Suspension is currently database/operator-only;
the Ops dashboard suspend/unsuspend workflow is a separate roadmap item.
Clerk profile synchronization leaves suspended, deletion-pending, and deleted
rows untouched, so a stale identity token cannot refresh PII before the
middleware rejects the session. `users.email` is Clerk's primary address only
when Clerk has verified it (`primary_email_address_id` whose `verification.status`
is `verified`), in the request-time sync and the `user.created`/`user.updated`
webhook alike; otherwise the account has no email, and a refresh without a
verified primary clears the stored address. An unconfirmed address never becomes
`users.email`, even when Clerk lists it first. Clerk identity events are claimed before
profile provisioning without assigning an unknown user foreign key. A
successful create/update is associated after the local user upsert. A deletion
for an identity that never had a local account is terminally acknowledged with
its payload redacted. The application retains purged local user rows as its
normal tombstone policy; it does not create a negative-identity row for an
identity that was never provisioned.

The stored `name` belongs to the user. The Clerk name (first plus last, else
username, else the email's local part before the `@`, else a localized
fallback, trimmed and cut to 60 runes; a whitespace-only name counts as none)
seeds the row only when the local account is inserted, by the request-time
sync or the `user.created` webhook, whichever runs first; both read it through
`auth.ProfileName`. An unnamed account never shows its whole address (Epo
2026-10-21): every place a name shows (profile, members, mentions, presence
and cursors through the collaboration token's `name` claim) reads
`users.name`, and migration `0104_unnamed_user_names.sql` renamed rows created
earlier whose name was their email (any case, cut to 60). Every later sync,
including `user.updated`, refreshes email and avatar only. `PATCH /api/me`
stores the name the user typed, trimmed, 1 to 60 runes, rejected with `422`
otherwise. Stripe customers are created with that same name because no
separate legal name is stored.

A Clerk session token is accepted only when its `azp` (the origin that minted
it) is one of `COLLABORATION_ALLOWED_ORIGINS` (Epo 2026-10-21); a token without
`azp` (Backend API) is not checked. With Clerk on outside development and e2e
the gateway refuses to boot when that list is empty, since an empty list would
accept every origin. The Ops API checks `azp` the same way against its own
origin (`OPS_ORIGIN`), and refuses to start with Clerk on outside development
without it. Clerk's new-device check stays off, so sign-in has no device-trust
step.

The session path, and the Ops API's Clerk check with it, also refuses any
token that is not session-shaped: one without `sid`, or carrying `aud`,
`scope`, `scp` or `client_id` (todo-mcp.md §2; `auth.SessionToken`), since
clerk-sdk-go checks no audience and Clerk signs its OAuth access tokens for
outside agents with the same instance key. Those tokens are taken only at
`/mcp` on the MCP hosts (`openwiki/mcp.md`), which admits existing accounts
only and provisions nothing.

Every Clerk-authenticated request reads the account once
(`ClerkSession` in `store/account_state.go`): the lifecycle verdict, whether
the starter workspace is pending and whether the profile is due. The API reads
the Clerk profile (`user.Get`, a Backend API round trip of about 180 ms on UAT)
only to provision an identity with no local row, and then at most once an hour
per account as a backstop for missed `user.updated` webhooks (Epo 2026-10-17).
`users.profile_synced_at` (migration 0091) holds the last read; a new row
counts as just read. When it is over an hour old, the request first claims the
read with a conditional update, so one request per account and hour wins it
across gateway processes, a burst of page-load requests reads once, and a
failed read waits for the next hour. A locked account is refused before any
profile read, on every request. Requests that read the profile or create the
starter workspace check the lifecycle state again afterwards, since that work
can race a deletion or suspension.

Clerk profile retrieval and local identity provisioning are separate gates. A
temporary profile-read failure skips synchronization for an existing local
account, preserving its stored name, email, and avatar. If profile retrieval or
upsert fails while the identity is still unknown locally, the request fails
retryably with `503 account_state_unavailable`. An address another live local
account still holds (`users_email_active_uidx`, for example a row that has not
yet seen its owner's address change) is reported to Sentry
(`clerk_email_collision`, with the account as the event's user, so the UAT
cleanup ties it to its run) and the account is written without an email,
instead of failing provisioning on every request. Only a different account
counts: a new account's first page sends several requests at once, and they
and the Clerk webhook may all create its row. The insert does nothing on any
conflict and the normal refresh follows, so a parallel creator's stored email
is kept (Developer Epo, 2026-10-28, Q473). An insert that did nothing while no
row of this id exists, or a refresh that meets the email index, is the
different account's hold. Starter-workspace completion is
stored separately on the user row. A failed workspace insert also returns the
retryable 503, and the next authenticated request retries it, without a
profile read. Once marked complete, deleting every workspace does not recreate
the starter workspace.
Starter provisioning locks the same user row as ordinary creation, then checks
for an existing workspace, inserts if needed, and stores the marker in one
transaction. If ordinary creation commits first, provisioning records only the
marker.

### Sign-in pages and first-run onboarding

The SPA owns the sign-in UI; Clerk's prebuilt pages are not mounted. Routes
outside the app shell: `/sign-in` (landing page with the auth card: Google,
Microsoft, email plus password, forgot-password and create-account links),
`/sign-up` (same page, sign-up mode with an email-code step and the
`clerk-captcha` container), `/forgot-password` (email, then code plus new
password; the verified reset also signs the user in) and `/sso-callback`
(Clerk's redirect callback, which completes the session or transfers a
first-time OAuth account into sign-up). A same-origin `redirect_url` query
carries the post-auth destination through every hop. A visitor without
Clerk's session cookie on a signed-in page (every `__client_uat` cookie
missing or `0`: the root domain's shared one and each Clerk instance's
suffixed one, so a session on UAT counts while production's says signed out) is moved to `/sign-in?redirect_url=<path>` before the router
reads the address (`src/lib/bootSignIn.ts`, imported first in `src/main.tsx`;
the public pages are listed in `src/lib/clerkSession.ts`, kept equal to the
router's by `clerkSession.test.ts`), so no load waits for Clerk to say so.
There the form draws at once while Clerk loads beside it: Clerk's methods
wait for its load, and the page holds the form only when the cookie says a
session exists, so a signed-in visitor never sees it flash. `AuthGate` still
sends visitors Clerk finds signed out to `/sign-in?redirect_url=<path>`,
through the router (no page load); Clerk's `RedirectToSignIn` would put the
URL in the hash, which the auth pages do not read. Clerk's prebuilt UI is never
downloaded (`prefetchUI={false}`); one loader, index.html's, shows until the
first page draws (`BootLoader`) (Q905). A visitor whose `__client_uat`
cookies show a session starts clerk-js with the document: an inline script
first in index.html's head (`vite-clerk-script.ts`) adds Clerk's script at its
exact version (`CLERK_JS_VERSION` in `src/features/auth/clerkVersion.ts`,
bumped by hand), which Clerk's loader adopts, and `ClerkProvider` (the
`InternalClerkProvider` export, whose type takes the version) asks for the same
build, so no visit pays the `@6` tag's no-store redirect (2026-12-03). A
signed-out visitor gets no tag: the sign-in form draws without Clerk. On a
signed-in page with such cookies, the page's route code starts with the entry
(`src/main.tsx`) and the page draws from the last account's stored cache while
Clerk confirms the session (`src/api/bootCache.ts`, 2026-10-18): its requests
wait for Clerk's token (`holdAuthTokens`, `src/api/auth.ts`) and then go with
it; if Clerk answers signed out they never go and `AuthGate` moves to
sign-in; another account clears the client first. Once a session is active, the landing's signed-in effect is the only
redirect to the destination; `finalize` does not navigate. Links between auth
pages use SPA navigation and preserve search parameters. Sign-up and new-password
forms require 12 characters with a digit and a symbol; sign-in only checks
non-empty. OAuth accounts are never asked for a password.

MFA is optional (Epo 2026-10-21). Sign-in asks for a second factor only when
Clerk answers `needs_second_factor`, which happens only for a user who turned
MFA on: after the password, after a breached-password reset, after the
forgot-password reset (which sends the user back to `/sign-in`), and on
`/sign-in` itself, where an SSO callback lands such a sign-in
(`secondFactorUrl`). The step is one code field: the authenticator (TOTP) code,
with a "Use a backup code" switch when backup codes exist; a phone or email
code only when Clerk reports no authenticator for the user, sent as the step
opens. "Back to Log In" clears the local attempt (`signIn.reset()`) and shows the
form, so the user can start over with another factor or account; it does not end
the attempt at Clerk, so a reload may open the code step again. Everyone else signs in exactly as before. Two-step
verification stays off until production launch is planned, since Clerk offers
its factors only on a paid plan (Q373). Clerk's hosted account page stays on but
unlinked from Capy (Q377): Settings → Account has no password or two-step
verification row, a forgotten password is reset from the sign-in page, and
Clerk's page offers no account deletion, so an account is deleted only through
Settings with its 30-day grace (Q375). Capy has no in-app password or
two-step enrolment yet.

The dashboard opens a first-run dialog when the Clerk user has no
`unsafeMetadata.onboardedAt`. The profile chooser uses the fixed catalog in
`src/lib/icon-catalog.json`; SVGs ship at `/icons/<id>.svg`. Confirm saves the
name and optional `avatarIconId` through `PATCH /api/me`. Photos preview locally
and upload directly to Clerk on Confirm, accepting PNG/JPEG/WebP up to
10,000,000 bytes. After upload, an empty `avatarIconId` asks the gateway to
verify the current real Clerk photo before clearing the override. Upload or
verification failure preserves the stored icon. Skip writes only `onboardedAt`.

Clerk `hasImage` distinguishes real photos from provider placeholders. Accounts
without a real photo get a stored Avataaars ID on provisioning/sync. A selected
catalog ID takes precedence over `avatar_url` in profile, member, mention and
comment-author projections; Clerk sync preserves that override. Internally, `avatar_icon_id` is NULL until
first sync and an empty string when Clerk is selected, so delayed no-photo
events cannot reassign a default after a confirmed upload. Purge clears
both fields. Workspace `icon_id` is required and validated against the same
frozen catalog, receives a persisted random Waves default, follows existing
member owner/editor settings permissions and survives cloning. Workspace colors are removed by migration `0018_workspace_appearance.sql`; existing Slice workspace/avatar selections become Waves before the catalog constraints narrow. Help and Legal contains support cards, FAQs and contact links and links to the author,
source, artwork license and generator notices on Credits.

Confirm and Skip also start a Get started list in that browser only
(`capy.gettingStarted` in localStorage: the account, the steps done here,
whether it was closed); the account's other browsers never saw the dialog
and never show it. The sidebar (the rail, the phone nav drawer) shows
"Get started n/3" above Settings until × or all three steps are done. Its
popover lists Upload a file, Chat with Capy and Practise a topic; a row opens
its step in the workspace on screen, or else the latest one, through one-shot
params the workspace page takes and drops: `?add=upload` (the Add file
dialog), `?chat=new` (a new chat), and the `study/practice` route (Practice). A step ticks
when it happens in this browser: an upload finishes, a chat message is sent, a
topic session's first answer is checked. The starter workspace counts as made, so there is no create
step.

Start tour is hidden while the guide is out of date (2026-12-17). When enabled, it runs the guided tour app-wide (`Tour`, mounted by `AppShell` while
one runs): ten steps across the workspace (Files panel, Chats panel with its
view menu open, the editor, editing a question, Study), a review, its
result, Settings → Chat & editor and a closing step on the dashboard. Each step opens its
page, waits for it, lights a panel, a dialog or the whole page and outlines the
buttons it names; the question step's Undo and Redo also get a held
"Undo · Redo" label. The card sits beside the lit part or, without room, in
its bottom-right corner; a part under 96px tall goes above or below it
instead, so the phone mic is not covered. The question step opens the workspace's first quiz,
lighting the centre panel and outlining the header's Undo, Redo and save state
and the open card (the tour opens the first); without a quiz it opens the
welcome note's embedded one, whose first question opens in place, the
block's Undo, Redo, live state and open card lit instead. The last step, centred,
says the tour is done; it lit the sidebar's voice card until that card was
hidden for now (Epo 2026-12-04). A step whose part this width lacks (side
panels on phones) or whose note is missing is passed over.

Where the starter workspace has nothing yet, the tour shows examples
(`guide/tourSamples.ts`, labelled Example) only while it runs for that
workspace and the real data is empty; they are inert, never sent and never
cached. An empty Chats list shows sample rows; a workspace review with nothing
due shows a sample card turned to its ratings; without a past review the
result step opens `/learning/reviews/tour-sample`, which the result page
renders from sample data without fetching while the tour runs (once it stops,
the id reads as unavailable). The workspace page lends its panels through
`registerTourPanels`, and the panel preferences the tour changes (each
panel open or closed, and its view) are put back when it stops, so a panel
kept closed stays closed. The parts are found by `data-save-state`,
`data-undo-buttons` and `data-question-edit`. It is built on
the app's Radix Popover with a virtual anchor, no tour library.

The starter workspace comes with sample content (Epo 2026-10-29, replacing
the template-workspace copy): right after provisioning inserts it,
`starterProvisioner` (`httpapi/starter.go`, the store the middleware and the
Clerk webhook are given) adds a Getting started topic holding the welcome
note, with two quiz questions and two flashcards embedded
(`store.CreateStarterNote`, copy in `store/starter.go`, English or Chinese by
the account's locale), and a blank Word file built like the Create tab's
(`addBlankOfficeFile`). The account pays for both, as for anything it adds.
A failure there is reported to Sentry and never fails the request; the
workspace keeps what was added. Embedded items record no study, so the
welcome note's questions count nowhere.

Sources: [auth landing](../src/features/auth/AuthLanding.tsx),
[password reset](../src/routes/ForgotPassword.tsx),
[onboarding dialog](../src/features/auth/OnboardingDialog.tsx),
[Get started](../src/features/guide/GettingStartedRow.tsx),
[tour](../src/features/guide/Tour.tsx), and
[name endpoint](../server/internal/httpapi/huma_account.go).

`GET /api/me` carries the resolved lifecycle as `account` (state, plan,
storage used and limit for every account, the storage usage level, grace and
purge dates), which the account banner reads; there is no separate status
endpoint. A locked account never sees that body:
the middleware refuses every route, `/me` included, with the lock code, and the
banner reads the code off the error.

If the middleware cannot load account lifecycle state, authenticated requests
fail closed with `503 account_state_unavailable`. Database failure is not
treated as an active account and is distinct from a real `403` account lock.

Sources: [lifecycle states and gate methods](../server/internal/store/account_state.go#L11),
[session rejection](../server/internal/store/account_state.go#L267),
[middleware enforcement](../server/internal/auth/middleware.go#L237), and
[over-quota API behavior test](../server/internal/httpapi/account_gates_test.go), and
[frozen and grace store matrix](../server/internal/store/collaboration_owner_test.go).

## Storage quota and ownership

### Who pays

- Every file, editor asset, upload, and material is charged to the account that
  uploaded, imported, cloned or created it, in any workspace (uploader pays,
  Sam 2026-10-18; see backend-storage-quota.md). That includes the images and
  audio an editor adds inside someone else's note, quiz or set: uploaded,
  pasted or placed by the chat agent for it (Epo 2026-10-24, M16). An embedded
  quiz or set row is the exception: it is charged to its note's payer.
- A member who leaves or is removed keeps paying for those images and audio
  and deletes them from its Files page, where they are listed under a note it
  can no longer open, or under an item bank it no longer edits (Epo
  2026-11-14); deleting its account deletes them. The
  note, and study screens, then show each as removed by its uploader. A cover
  image it uploaded (Covers, above) is listed the same way under its
  workspace, bank, quiz or set; once deleted, the item keeps its cover's
  colour.
- Nobody adds bytes to another user's bill, except the embedded quiz or set
  row itself, charged to its note's payer; the images in it are the account's
  that added them, pasted copies included, and members' submitted work, which
  goes on the maker of its Assignment or graded quiz once that is billed (Epo
  2026-12-01). Charges never move: not on leaving, removal, account deletion or
  an owner's transfer, except that bill, which moves to the class owner when
  its maker leaves or is removed and to nobody when that account is deleted
  ([backend-storage-quota.md](backend-storage-quota.md#submissions-billed-at-the-close)).
- A frozen account edits nowhere, and nobody edits what a frozen account pays
  for. Nobody edits the content of an account at or over its limit either,
  though organizing it still works; the rest of the workspace stays editable.
  A material's view-only state follows only its own payer: an editor at its
  limit just cannot add images or audio to it, and nobody adds them to a
  material whose payer is frozen or at its limit. A cover image is no content:
  a quiz or set whose payer is at its limit still takes an editor's cover,
  charged to that editor.

### What the gate checks

Every storage-**creating** transaction checks both conditions:

1. the payer's (the actor's) lifecycle permits editing (active or grace); and
2. `used bytes + reserved bytes + requested bytes <= plan limit`, where a
   lapsed Pro account's limit is the Free one.

The current limits are 100 MB for free accounts and 1 GB for Pro accounts.
Upload reservations count immediately so concurrent uploads cannot both spend
the same remaining quota. Quota errors use `storage_quota_exceeded`, with the
used, reserved, requested and limit bytes and the owner's user id only when the
requester is the charged account (members get the code alone); lifecycle
over-quota errors use `account_over_quota`.

No save-time gate exists for existing materials or source checkpoints; growth
only appends size deltas. Instead an owner at or over its limit (active at
100% or grace) makes its content view-only at admission (collaboration tokens,
edit sessions, the 30 s writer recheck and REST content writes), and a frozen
owner's content is read-only (see account lifecycle gates above).
Byte measurement, counters, and material shape bounds are documented in
[storage accounting](backend-storage-quota.md).

Trashing or deleting whole items and transferring a workspace away remain
available to a frozen owner so the account has a path back under the limit,
as does narrowing exposure; deleting one flashcard or PDF mark does not.
Renaming, re-filing, reordering and publishing are organizing edits, open in
grace and at the limit and closed when frozen.

Sources: [transactional storage gate](../server/internal/store/storage.go#L173),
[storage-owner collaboration test](../server/internal/store/collaboration_owner_test.go#L33),
and [storage accounting details](backend-storage-quota.md).

## File and object lifecycle

The database file or editor-asset row and the physical bucket object have
separate lifecycles. User-facing deletion removes the logical row first; durable
database triggers and background workers remove physical objects only after no
live row references them.

### Lifecycle summary

| Stage                                | Database/storage effect                                                                                                                                                                                            | Bucket effect                                                                        | Background cleanup                                                                   |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| Upload reserved                      | Creates a pending `upload_sessions` row and reserves the declared bytes against the uploader (a drive import's row too)                                                                                            | The browser PUTs its upload's `incoming/` key through a presigned link; the import worker writes `incoming/` | Pending session is eligible for expiry after its deadline                            |
| Upload finalized                     | Creates the source file or editor asset, converts reserved bytes into used bytes, and marks the session completed                                                                                                  | The incoming object is promoted to its stable key (`sources/`, `editor-assets/`)       | Completed session remains temporarily as an idempotency record                       |
| Upload failed/abandoned/expired      | Marks the session expired and releases its storage reservation (a refused complete or a cancel at once)                                                                                                            | Both paths are queued, with a 24-hour grace; the reaper deletes once nothing references them | Upload sweeper runs at startup and every minute, up to 100 expired sessions per pass |
| File/asset deleted                   | Logical row is deleted; workspace deletion and account purge do this through foreign-key cascades too. Pending/running parse, ingest, import, and provider reservations are cancelled at the same boundary.        | The path is queued only when its last database reference disappears                  | Blob reaper runs at startup and every minute                                         |
| Shared blob still referenced         | One row/reference is removed, but the remaining clone/reference keeps the blob live                                                                                                                                | Object is not deleted                                                                | Reaper re-checks references before every claim                                       |
| Stable object has no database record | No row exists to enqueue it, for example after a request dies between PUT and row creation                                                                                                                         | Object remains in the bucket                                                         | Monthly orphan sweep reports it after 48 hours; it currently **does not delete it**  |

Sources: [upload reservation and finalization](../server/internal/store/uploads.go#L50),
[expired-upload sweep](../server/internal/store/uploads.go#L202),
[worker schedules](../server/cmd/api/main.go#L259), and
[blob worker design](../server/cmd/api/blob_workers.go#L11).

### File status and previews

List rows carry a file's thumbnail as `thumbnailUrl`, an hour-stable presigned
link that follows the file's read access: handlers sign only rows their
access-scoped queries returned, so members, link and public readers get links
for the files they can open. The signed-out summary uses a separate cached
thumbnail route ([thumbnails.md](thumbnails.md)).

Workspace file status describes processing after upload finalization:
`pending` is queued, `processing` is parsing or indexing, `ready` is finished
(including store-only files with `indexed=false`), and `failed` means processing
failed. A legacy Office file is `pending` or `processing` through its
conversion and again through the parse of the converted file; one that is
`failed` and still named `.doc`, `.xls` or `.ppt` failed in its conversion.
These are separate from the upload session's own status. Once
`hasBytes=true`, the workspace file list allows opening the original source
while processing continues; the viewer shows progress above the preview.

### Temporary upload cleanup

Source uploads and editor assets share the `upload_sessions` table but use
different targets. Reserving an upload immediately reserves its declared bytes
against the uploader. Editor assets upload through their material, so
only that material's editors can reserve them, and every asset names it. A
browser upload goes straight to the bucket (Epo 2026-12-02,
[backend-storage-quota](backend-storage-quota.md#reservations-and-clones)):
its create, which only those editors can make, reserves storage and answers a
presigned PUT of the upload's own `incoming/{uploadId}/…` key, signed for its
declared type and size and lasting 15 minutes. The browser holds no link to
any stable key. Only the upload's own creator can complete or cancel it
(`ClientUpload`, `GetEditorAssetUpload` with the creator and material
checked; anyone else gets the non-disclosing 404). The complete claims the
upload (one complete at a time), promotes the object to the stable key, which
no link can write, then checks it there, reads back what its checks need and
finalizes; a refusal or failure there, a cancel, or the session's expiry
releases the reservation and queues both keys for the reaper.
A drive import completes separately (`internalCompleteSourceImport`):
finalization promotes the object from a temporary `incoming/` key, creates the
durable resource row, and marks the upload session completed. Finalization is
idempotent, so retrying a completed import returns the already-created file.
Concurrent duplicate completions may race before either database commit. If
one request has already moved the incoming object, the other accepts the
stable object only when its recorded size and content type match, then
converges through the same idempotent finalization transaction. For a file
with source sessions the gateway reads the promoted object back once and
records its SHA-256 in that transaction; it never takes a hash from the
browser or the worker, since the collaboration server checks the originals it
loads against it.

A converted legacy Office file is handed over on
`POST /api/internal/files/convert` (`internalConvertLegacyFile`). The route
takes the pipeline secret (`X-Pipeline-Secret`, 401 without it, like every
`/api/internal/*` route) and no user session; it is outside the OpenAPI spec
and not rate limited. The secret alone moves nothing. The handoff must name a
`parse` job on the `legacy_convert` plan, running at the attempt it claims
with a live lease, that job's own file (not trashed, still named as legacy,
at the revision and ETag the job was queued for) and that job's own key,
`incoming/legacy-convert/<jobId>.<format>`. The gateway reads the object's
size, content type and SHA-256 from the bucket itself, hashing the promoted
object, and takes only bytes that open with the ZIP signature. The job's
actor must still be an editor of the workspace (the owner of a standalone
file), and the workspace
owner's, the actor's and the payer's accounts must not be locked; otherwise
the handoff answers `409 convert_claim_lost` and changes nothing. The parse
coordinator writes that object with the ingest host's bucket credentials, and
it is the only object a conversion writes; the gateway does the promotion.
The swap and its storage gate are in
[backend-storage-quota](backend-storage-quota.md#reservations-and-clones).

The upload sweeper runs once on server startup and every minute afterward. It
finds pending sessions whose deadline has passed (a drive import's, or a
browser upload never completed or cancelled: its deadline is an hour after its
create, `uploadSessionTTL`), marks each one expired, releases the owner's reserved
bytes, and queues both the incoming and stable destination paths in the same
transaction. Both paths are included because a late or partially completed
request may have written either one.

Queued upload paths are delayed by a further 24-hour grace, so a late write
(an import worker's, or a browser PUT still landing on a link signed up to 15
minutes earlier) is collected rather than appearing after cleanup has already
run. Independently, a bucket lifecycle rule
expires `incoming/` objects after one day. The
database sweep repairs quota/accounting state; the bucket rule is required,
not a backstop: it takes temporary objects that never obtained a database
session, and a pending key a browser's PUT link (valid 15 minutes) writes
again after its upload completed or was released, which no row queues.

Object keys name their blob with 128 random bits (`store.ObjectKeyID`): the
`final_path` uniqueness lasts only as long as the session row, and a deck's
`Put` has no guard, so the key itself must not collide. A source key keeps the
filename's extension only when it matches `^\.[a-z0-9]{1,11}$`
(`keyExtension`), so no control or space character reaches the bucket. The
import worker, which holds full-bucket credentials, writes only under
`incoming/` and refuses any other path the gateway hands it. Entity and share
ids keep their shorter length.

Upload-session records are later pruned: completed sessions after 30 days and
expired sessions seven days after their expiry deadline. Deleting a session
re-evaluates its object paths through the same reference machinery, so pruning
a completed session cannot remove the stable object still held by its file or
asset row.

Sources: [upload expiry and pruning](../server/internal/store/uploads.go#L202),
[abandoned-upload test](../server/internal/store/blobs_test.go#L230), and
[required bucket lifecycle rules](../server/README.md#bucket-configuration).

### Logical deletion and the blob reaper

Physical deletion is coordinated through `pending_blob_deletions`, a durable
database outbox. Reference-count triggers cover source objects, parsed objects,
editor assets, upload-session paths, source collaboration bases and refresh candidates,
and file thumbnails (`files.thumbnail_key`: a new capture releases the old key;
[thumbnails.md](thumbnails.md)). Image-caption payloads are owned by `image_caption_associations`; audio transcripts (`derived-text/<sha>/…`) use `artifact_cache`. Document parse output stays in the temporary local spool; migration 0038 releases its retired B2 cache copies through the same outbox. `files.caption_blob_path` is identity/debug metadata rather than a second reference. The triggers run for direct row deletion and
foreign-key cascades, so deleting a file, deleting a workspace, or purging an
account all reach the same cleanup path without relying on an HTTP handler to
enumerate bucket keys.

A bucket object can be shared by multiple rows, notably after cloning a
workspace. Removing one holder decrements the reference count; the path is
queued only after its last holder disappears. If a queued path becomes live
again before deletion, the queue/reference triggers remove the stale request,
and the reaper independently checks for a current reference before claiming it.
Reference changes and the reaper share one advisory lock per object path. The
reaper holds its locks from the final reference check through the B2 delete and
queue settlement, so a transaction that already started adding a reference
cannot commit inside that remote-delete window.

The gateway's board asset cache (`assetcache`, the pictures collab draws
question canvases with, on the app host's disk; deployment-runbook.md, Board
asset cache) keeps copies of image objects by path. The reaper runs in the
same process and drops a path's copy once it deletes the object, so a deleted
picture, or a purged account's, leaves the disk with the bucket's copy. A
publish's redraw that outlives its request queues the path it wrote
(`EnqueueBlobDeletion`), so one whose rows went meanwhile is deleted rather
than left for the orphan report.

The reaper runs at startup and every minute. It claims at most one S3 batch at a
time, deletes accepted keys, and leaves rejected or failed keys queued with the
failure reason. Claiming advances a five-minute-per-attempt backoff. After eight
attempts a path is no longer claimed automatically; the monthly report includes
the count of these undeletable queue entries for operational follow-up.

After the cutover the user-file bucket is on Cloudflare R2, which keeps no
object versions, so a successful reaper deletion frees the bytes at once. Until
then UAT's B2 bucket hides deleted objects, and its lifecycle rule deletes them
a day later.

Sources: [deletion outbox and reference re-check](../server/internal/store/blobs.go#L9),
[reaper loop and retry behavior](../server/cmd/api/blob_workers.go#L26),
[reference-count lifecycle test](../server/internal/store/blobs_test.go#L51), and
[bucket configuration](../server/README.md#bucket-configuration).

### Trash

`files` and `materials` carry `trashed_at`, `trashed_by`, `trash_episode_id` and
`purge_after` (30 days). Every active-resource query filters
`trashed_at IS NULL` explicitly; maintenance, quota, refcount and trash paths
read trashed rows on purpose. Trashing cancels the file's pipeline jobs and
evicts its collaboration rooms, which ends their chat Undo steps; the row
keeps its bytes and stays charged to the owner until purge. Restore bumps the
source epoch or the material `room_schema` so stale clients cannot resume.
`GET /api/trash`, `POST /api/trash/{kind}/{id}/restore` and
`DELETE /api/trash/{kind}/{id}` are owner-only; a background sweep purges rows
past `purge_after`, which then reaches the blob outbox like any deletion.

A trashed item opens from the Trash on the file page Files uses
(`/files/{id}`, `/materials/{id}`), read-only, for whoever sees it in a Trash
list: the payer, unless they lost access to its workspace, or the live
workspace's owner (Epo 2026-11-12, `trashReaderSQL`). This is the one
exception to the `trashed_at IS NULL` rule above: when the live read finds
nothing, these reads fall back to the trash reader rule and answer with a
`trash` field (episode, purge date, `canRestore`): `GET /api/files/{id}`,
`GET /api/files/{id}/links` (its bytes, which every file view shows),
`GET /api/materials/{id}`
(no role, so every capability is off; a quiz without its keys; edits a room
still holds are projected first) and the editor-asset resolve for the
material's own images and audio, and `GET /api/files/{id}/annotations` for
a PDF (still only the caller's own marks, shown read-only; Epo 2026-11-12,
"Yes, load them"). Every write (a mark included), room token and record-open
still refuses a trashed row, and the app joins no room for it.

Deleted is not no access (Epo 2026-11-20, Q41 option 3; no new columns): a
trashed material or file this person could read were it not trashed (the
same visibility rules, `materialAccess` and `fileAccess` in `store/share.go`
run on the trashed row) answers its room token request
(`POST /api/materials/{id}/collaboration-token`, a quiz's keys included, and
`POST /api/files/{id}/collaboration-token`, and an edit open's session read
`GET /api/files/{id}/source-session`, which races its token) and its read
(`GET /api/materials/{id}`, `GET /api/files/{id}`, once the trash reader
fallback above finds nothing) `410` with the code `item_deleted` and the item's `name`
(a material's title, a file's name) and `kind` in the error's value
(`deletedError` in `huma_trash.go`). Its name is read only while it is
still trashed, and a deleted check that finds nothing runs the handler's
live check once more: an item restored in between answers 409 to ask again,
never a 404 that would drop the caller's unsent edits to a live item. A
trash that commits after a handler's access check, before its later reads
(the material token's owner, room and quiz reads, the material read, the
source session's file row), answers 410 the same way, never a 404. The
browser asks a 409 again: a room's first token shortly, still connecting, and
a room the service refused as not found rejoins. A
quiz or set embedded in a note and
trashed on its own, its note live, answers 410 too to whoever can read the
note. Anyone else, a hidden item for the
members it is hidden from (its live rooms are drained, so their edits were
never applied: Epo, "it sshould be rare"), and a purged row answer the
non-disclosing 404 as before. The browser offers a deleted item's unsent
edits, and drops those of an item whose access went silently
([plate-editor](frontend/plate-editor.md), the draft sweep). Opening an
item from the Trash drops its reads cached while it was live, so it never
paints live first: the page shows a strip with the purge date and Restore, and restoring
reopens it live. A note's embedded quizzes and sets stay unreadable, because
they are trashed with it. A board stays shut until restored, since it opens
only on its workspace. An item whose workspace the payer left stays shut, as
it does in Files.

A note's or quiz's images follow it (their `editor_assets.material_id` names
it, in a workspace too; an embedded quiz's images name the quiz, not its
note): trashing keeps them, still charged, and restore brings them back with
it; purging deletes them through the cascade. An image a save stops
referencing goes to a hidden trash in that save's transaction once it
completed more than 60 seconds ago (`editor_assets.trashed_at`, migration
0065): still charged and holding its object, hidden from resolve, share and
clone reads, restored by a save that references it again, and deleted by the
trash sweep a day later (`PurgeTrashedEditorAssets`), which releases the charge
and sends the object to the blob outbox. A quiz's editors still resolve its
trashed assets until they are purged (Epo 2026-11-24, `SeesTrashedAsset` in
`resolveEditorAsset`, which also lets a bank question's unsaved upload
resolve for its uploader alone; a board asset resolves with no link, its JSON
read from `GET /api/editor-assets/{id}/board` under the same rule), so a canvas their tab kept (an "Answer in" switch, a
type switch) comes back after a reload; learners, viewers, share pages and
everyone else still get 404, and a note's trashed images stay hidden from all. The minute lets a just-uploaded
image's id reach a shared note before a collaborator's save. The children pass
above handles images too: the note's own image comes out of the trash at once
(undo, cut and paste, chat Undo of an AI edit within the day), another note's
or quiz's readable image (live or trashed) becomes the target's own copy
sharing the stored object, each copy charged (see
[backend-storage-quota.md](backend-storage-quota.md)), and a purged or unknown
one is dropped from the note, as after a chat Undo replayed past the day.

Trash covers `source_file` and `material` only: there is no workspace trash.
Deleting a workspace is `DELETE FROM workspaces`, so its files and materials go
by foreign-key cascade without passing through trash, and any of its rows
already carrying a `trashed_at` are destroyed with it rather than surviving to
`purge_after`. Both workspace delete confirmations say so.

The Files page's Select mode works in grid and list views. Files, Trash and
Create render items through one `ItemCard`/`ItemList` pair; outside Select
mode each card's link covers the whole card and a top-right menu carries the
item actions (Files: the same Rename/Properties/Delete `ContentActions` as the
workspace tree, without Move; Trash: Restore and Delete permanently). Select
mode replaces sort/filter with selection actions, swaps every card's link and
menu for a toggle, and Select all finishes pagination for the
current filters before updating the selection. Active-file Delete confirms
moving the selected files to trash. Trash offers Restore and confirmed permanent
deletion, plus Empty trash, which loads every page and confirms the collected
item count before deleting that snapshot. Items arriving after confirmation are
not included. Trash targets retain their episode IDs. Actions use the existing
per-item endpoints sequentially, stop at the first failure, and remove only
successful items from the selection. Each done item leaves the shown list at
once, and the lists are read once after the run or its failure, not after
every item (`holdListRefetches`, Epo 2026-12-01: one request per item). The
error toast explains the failed operation (a 429 from the per-user allowance,
code `rate_limited`, has no copy of its own and reads as the generic error);
remaining items stay selected for a manual retry.

Listing scopes outside a workspace (Sam 2026-10-19). `GET /api/files`,
`GET /api/materials` and `GET /api/trash` list by default what the caller pays
for, wherever it sits: the Files page is the storage breakdown. Other people's
uploads in a workspace the caller owns show inside the workspace (its trash
with `workspaceId`, owner only), not there. `scope=member` lists instead what
the caller can open: the workspace list's set (`visibleWorkspacesSQL`) and its
standalone materials, never a row it only pays for; the dashboard's Recent uses
it and offers Rename/Properties/Delete only where the workspace's
`capabilities` allow editing. Global search (`Store.Search`) follows the same
set for workspaces, files and every material not embedded in a note (Epo
2026-11-13), and adds the caller's own canvases (a workspace's opens on its
Canvas panel). It matches names and titles only, never content: a
case-folded substring with `%` and `_` literal, or a name in which every query
word is within a few edits of a word or word start (`search_typos`,
fuzzystrmatch `levenshtein_less_equal`, migration 0172). A query word allows
Meilisearch's typo counts: none under five characters, one from five, two from
nine, so "biolgy" finds Biology 101, "adv chemsitry" Advanced chemistry and
"math" not Mats. Typos widen only when hits are few (Typesense's
`typo_tokens_threshold`): a kind shows hits a typo further away only while it
has fewer than three closer ones, so three sets named "Plans" hide "Plants".
Words split on anything not a letter or digit, so an accent counts as one edit
(ecole finds École) and Chinese and Japanese names, written without spaces,
match as substrings only. It ranks the whole name, then names starting with the
query, then ones holding it, then fewer typos, then shorter names, and keeps
five hits of each kind; the dialog shows each kind under its own heading.

The Files page shows one list (Epo 2026-11-09, `GET /api/items`,
`store.ListItems`): to the user a file is any of them, so uploaded files, the
hand-in files it left unhanded once the assignment closed (deletable; handed-in work, papers and assignment drawings show on the assignment's page, Epo 2026-11-26), its blocks (notes, quizzes,
flashcard sets) and the images and audio it added to notes page, sort and
filter together, beside the Canvas and Trash tabs, which share its toolbar
and filters (Epo 2026-11-26: Trash's Kind, Location and Workspace, Canvas's
Location and Workspace, as `kind`, `location` and `workspaces` on `GET
/api/trash` and `GET /api/drawings` through `store.ListFilter`; `workspaces`
narrows the caller's own rows and grants nothing). A narrow `UNION ALL` over
`files`, `materials` and `editor_assets` picks the page by a shared sort value
(added, name, size, kind or workspace) with a `type:id` tie-break, then each
row is read whole by its own listing by ids (`ListOwnedFiles`,
`ListOwnedMaterials`, `ListEditorAssets`, `SubmittedPapers`), so every row
keeps the access rules below. It filters by owner and location (Epo
2026-10-28): My files (the default, the paid-for list above) or All files
(`scope=all`: that plus every file and block in workspaces the caller owns or
is a member of, `memberWorkspacesSQL`, never a link or public workspace it
only opened, nor a quiz a graded quiz owns (2026-11-14); embeds, an item bank
question's images included, and submissions are always its own), and everywhere (the
default) or Workspace only (`location=workspace`; a submission sits in its
assignment's workspace). The Kind filter takes file kinds and note, quiz,
flashcards; image and audio also take embedded images and audio. Every file
row carries `rights` (`FileRights`: rename, trash, move, clone), read with the
page from the rules each action checks, and the row's menu and the selection's
Delete offer only those; a lost-access row has none and may only be deleted. A
block row carries `isOwner`: another member's block (All files) opens, studies,
clones, downloads and shows its properties, and only its owner renames,
shares or deletes it. Files and blocks go to the trash; a selection holding an
embed or a submission says those go for good.

Workspace visits (Epo 2026-10-26, migration `0120_workspace_visits.sql`).
`workspace_visits (user_id, workspace_id, opened_at)` records when each
signed-in user last opened a workspace (`POST /api/workspaces/{id}/visit`,
sent by the workspace page; it needs read access). The workspace list's set is
the caller's own workspaces, those where it is an explicit member under a live
owner, and a link or public workspace it opened while it can still open it as
a nonmember (public, or link with a redeemed grant) under a live owner;
revoking the link or the owner's account ending drops it from the lists, and
making the workspace private also deletes its visitors' visits (a trigger, as
for link grants), so it never comes back without a new open. `sort=accessed` orders by the caller's
own `opened_at`, never-opened workspaces last by creation. A workspace held
only as a visitor (no `role`) has ⋮ Forget on its card
(`DELETE /api/workspaces/{id}/visit`, no access needed), which deletes the row
until the next open; study progress stays. Writes are debounced: the browser
sends at most one visit per workspace per five minutes
(`src/lib/sentOpens.ts`, per account, cleared by Forget or a failed send)
except for a visitor's workspace, which always sends so a Forget on another
device never holds back the next open; the gateway acknowledges a repeat
within five minutes of its own last write without a database call, and the
upsert rewrites only rows older than that. A sent visit refreshes the
workspace lists; To do is read again at once only after a visitor's open,
which can add the workspace to it, and a member's open only marks it stale for
its page (Q910). The old per-workspace
`last_accessed_at`, which only the owner's opens moved, is gone; ops reads
`max(opened_at)` (active workspaces in 7 days, a user's workspaces).

Recent Files (Epo 2026-10-26; the phone quick open that shared it was removed
with the top row's arrow, Epo 2026-11-11) is one list,
`GET /api/recent`: the caller's `item_opens` (same migration), newest open
first, kept to what a Member listing still shows them (untrashed files and
top-level materials in the workspace list's set, their own standalone
materials) and read back through those listings, so each row carries the same
fields. The centre pane records an open (`POST /api/files/{id}/open`,
`POST /api/materials/{id}/open`, read access required) with the same
five-minute debounce on both sides; creating an item counts as opening it
(uploads, source imports, Office blanks, new materials, a single file or
material copy), while copying a whole workspace marks nothing, so a clone
never fills Recent. Each row's hint is its open time, relative ("3 hours
ago"), on the dashboard. A visitor's opens leave Recent with the workspace (Forget,
private, lost link). The gateway's no-database acknowledgement holds only for
a member's visit: a visitor's visit always re-checks access and writes, so a
Forget or privacy change handled elsewhere never swallows the reopen. Opens of
embedded materials or of someone else's standalone material are acknowledged
and not stored, since Recent never lists them. In the browser every
successful mutation marks Recent stale (`src/api/queryClient.ts`), as do chat
agent changes and finished uploads, so it refetches wherever it shows. History's revisions and notifications keep the caller's
history but blank the live workspace (and topic) name once the caller can no
longer reach the workspace (`lostAccessSQL`); a pending invite keeps its name,
and a notice's own snapshot (a removal's `workspaceName`) still shows.
The Files page lists every image and audio clip the caller pays for
(`GET /api/items`, `ListEditorAssets`), under its note's current title and
kind (`materialKind`), marked
`lostAccess` when the caller can no longer reach the note's workspace
(`lostAccessSQL`; title and workspace name blank once that workspace's owner
is no longer live). One in a note the caller can open opens that note; one it
cannot is never opened or restored. Its payer deletes any of them
(`DELETE /api/editor-assets/{assetId}`, Q273), wherever it sits and whatever
it may still do in that note, a frozen payer included: the note keeps the node
and shows it as removed, the delete edits nothing in it. Deleting is final,
since a trashed asset would come back with the note's next save. Nobody else
deletes it (M16).

Sources: [trash lifecycle](../server/internal/store/trash.go#L1),
[trash routes](../server/internal/httpapi/huma_trash.go#L1),
[trash sweep](../server/cmd/api/trash_worker.go#L1),
[Files selection](../src/routes/Files.tsx),
[shared item card](../src/components/app/ItemCard.tsx), and
[selection state](../src/features/files/useFileSelection.ts).

### Unrecorded stable objects

The scheduled job for unrecorded files is `runBlobSweep`. It covers the failure
window where an object reaches stable bucket storage but the request dies before
creating any database row. Because no reference was ever recorded, no trigger
can enqueue that object for the normal reaper.

The sweep:

- runs once at server startup and then every 30 days;
- lists `sources/`, `captions/`, `derived-text/`, `parse-bundles/`, `previews/`,
  `editor-assets/` and `thumbs/`;
- ignores objects newer than 48 hours so in-flight finalization is not reported;
- treats both live blob rows and upload-session source/destination paths as
  known references; and
- logs each unknown key plus a total count.

This sweep is intentionally **report-only** today. It does not enqueue or delete
unrecorded stable objects because a false negative in the database view would
make an automatic bucket deletion unrecoverable. Temporary incoming prefixes
(`incoming/`) are excluded because their one-day bucket lifecycle rule already deletes them.

Sources: [orphan sweep policy and schedule](../server/cmd/api/blob_workers.go#L98)
and [known-path calculation](../server/internal/store/blobs.go#L105).

## Account deletion and ownership

Self-service deletion requires all of the following:

- the user types their account email, or the word `delete` (in every locale)
  when the account has no stored email (Epo 2026-10-21);
- the confirmation presents the `lifecycleGeneration` returned by the deletion
  preflight; and
- no live subscription remains (a subscription set to cancel at period end is
  acceptable).

For an account with a persisted Stripe customer mapping, both preflight and
confirmation must reach Stripe before deletion can proceed. A provider outage
or unavailable Stripe client appears as a retryable unavailable blocker; it is
never treated as proof that the account has no live subscription. An unmapped
account may still be deleted when Stripe is intentionally disabled.

Support cancellation increments `users.lifecycle_generation`. A deletion POST
from an older preflight then receives 409 and leaves the restored account
active. A new preflight reads the new generation, so the user can make a fresh
deletion request immediately after restoration. Duplicate requests from the
same uninterrupted deletion window remain idempotent. Deletion-requested and
deletion-cancelled email keys include that generation: retries within one window
deduplicate, while a restored account's later deletion window receives a fresh
notice with its current purge deadline.

The browser where a deletion is confirmed clears what it keeps of the account
(Q315, Epo 2026-10-24; `clearAccountData` in `src/lib/accountData.ts`): its
editing drafts (`deleteAccountDrafts`), the persisted query cache, the cached
source files and the chat's Undo payloads. The last two go through the same
claim a sign-out or another account's sign-in runs (`claimAccountData`), so
a browser holds those of the signed-in account only. Other browsers keep
theirs until that claim runs there.

Collaborators do not block account deletion. The owner is the lifecycle
authority for every workspace they own, including workspaces with members.

Once requested, the account enters `deletion_pending`, sessions are revoked,
live collaboration rooms are evicted, and queued or running imports, ingest,
parse, and provider reservations are cancelled. The owner's workspaces
and materials immediately disappear from member lists, Explore, direct shared
reads, and clone endpoints. Long-running generate, editor-AI, and ingest
streams recheck both the actor session and workspace access and cancel when
either boundary closes. A chat turn runs no periodic check (Epo 2026-10-21):
each of its tool calls checks the actor, and a write refused for lost
permission tells the agent to stop editing and end the turn. A suspension hides them the same way while it lasts
(see "What everyone else sees" under Account lifecycle gates). Clerk revocation reads explicit pages into a complete sweep before it
revokes them, then repeats until no active session remains. A page or sweep
safety limit is a retryable failure, never success. A confirmed empty active
session listing is success even if an earlier revoke returned an uncertain
error, and revoking an already-missing session is idempotent success. The
deletion transaction
records this work before the first Clerk call. A failed sweep remains visible
on the operator user detail with its attempt count, next retry, and last error.
The account worker retries with backoff, and support restoration returns a
conflict until a complete sweep clears the pending flag. The local
`deletion_pending` gate stays closed throughout.

Cancelling a provider session prevents new external calls. It leaves any call
already sent open until that call's receipt deadline. A response that arrives
inside that window records its measured usage once, even after account deletion
or file/job cancellation closed the session. The provider-call sweeper marks a
call abandoned after the deadline if no receipt arrives. No cancelled job is
resumed to obtain that receipt. The worker heartbeat cancels its current async
task when the exact job-attempt claim is gone, which closes an uncertain active
provider request while preserving settlement if the response already completed.

Workspace deletion applies the same rule transactionally: all open provider
sessions scoped to the workspace are released and their reservations returned
before the workspace foreign key is cleared. Already-open call rows remain
settleable, so deletion cannot erase the receipt for provider work that was
already sent.

Memberships, invitations, workspace privacy, and share configuration remain
dormant during the 30-day window. If support cancels deletion before the
deadline, member and link/public access, listings, editing, invitations, and
cloning become available again with the same structural permissions. No
workspace content is rebuilt or approximated during cancellation.

Purge runs after 30 days, except after Clerk `user.deleted`: the identity is
gone, so `MarkIdentityDeleted` pulls `purge_after` to now and the account worker
(every minute) purges on its next pass. During that grace window the durable content remains
recoverable only by support cancelling the deletion after verifying the request
out of band; there is no self-service cancellation endpoint, and cancellation
is refused once the grace deadline has passed. At purge, all
owned workspaces—including shared workspaces—their share links, files,
standalone materials, planner/history data,
memberships, invitations, notification data, credentials, and other
product-content rows are deleted atomically with the account tombstone, as is
the account's job history (job and attempt rows whose payload names its
workspaces; billing rows keep theirs with the attempt link cleared). What it
pays for in other people's workspaces goes too: its uploads, materials, and
the images and audio it added to their notes, which then read as removed by
their uploader (M16). A job it ran or requested in another owner's workspace
stays with that file, without its id (`actorUserId` and `requestedBy` are
stripped from the payload). Every agent receipt it acted as
(`agent_operations`) goes, those with no conversation in other owners'
workspaces too: only the actor can Undo or read a receipt, and its chats are
already gone (Epo 2026-10-24, Q355).
Remaining cross-account attribution is anonymized. Profile PII is scrubbed;
pseudonymous billing, usage, provider, storage, and audit ledgers may remain
under their own retention requirements. The account's editing incidents
(`edit_incidents`, see
[observability-metering.md](observability-metering.md#editing-incidents)) are
deleted with it; incidents that name no user, or another user, keep the
purged account's file ids until their 90 days pass. Its open Checkout pages
(`credit_checkouts`, a Stripe URL and amount) and its daily grading and invite
counters (`grading_usage`, `invite_usage`) go too (Epo 2026-10-24, Q315).
Questions it last edited or reviewed in the shared question bank stay, with
its id blanked from `updated_by` and `reviewed_by`: the purge worker does that
first, through the bank's editor pool, and leaves the account due while the
bank cannot answer (Q350; `purgeAccount` in `server/cmd/api/account_workers.go`,
`bank.ForgetUser`).
`starter_grants` keeps
the user id and the card's Stripe fingerprint through purge, so the same card
cannot claim the starter credits again on a new account (see
[observability-metering.md](observability-metering.md#purchased-credits-top-ups-and-auto-reload)). A purged account and the 30-day deleted
data cannot be restored.

Deletion requests, support cancellation, purge, Clerk `user.deleted` handling
and Stripe compensation serialize per account on one session advisory lock and
run their queries on the connection holding it, so a burst of lifecycle events
never waits on the pool for a second connection.

For a user with a mapped Stripe customer, Checkout first asks Stripe for the
complete paginated set of active, trialing, and past-due subscriptions. Any
live entitlement returns 409. A failed provider read returns 503, so a stale
local projection cannot create a second paid subscription. Checkout then
commits one per-user local reservation before any Stripe write. That local
reservation remains the concurrent-request guard. Customer/session creation
uses reservation-derived idempotency keys; a
delayed recovery job recreates and expires the same remote session if the
request dies before it can bind the provider id locally. Recovery persists the
recovered customer id on both the checkout reservation and the user under the
same user-row lock, rejecting a conflicting customer mapping. Deletion queues
expiration for every open session. Cancelling deletion suppresses pending or
claimed deletion-only expiration/cancellation work before it can begin; refund
obligations for charges that already occurred remain queued. If support later
restores the account and the user starts a fresh deletion window, currently
open Checkout sessions and live non-period-end subscriptions reopen their
matching suppressed cleanup jobs instead of being skipped by the idempotency
key. Binding the normal Checkout response also suppresses and clears the lease
of a recovery job that was claimed but had not acquired the lifecycle lock, so
the stale worker cannot retry an already-bound reservation. Checkout completion
and local binding use the same account-lifecycle lock. If completion reaches the
server before the request binds the Stripe session id, it upgrades the existing
`creating` reservation to `completed` and suppresses recovery; the later bind is
idempotent instead of creating a second row or returning a false failure. If a
bind has an unknown commit outcome and the request successfully expires the
remote session, a follow-up local write converges either `creating` or `open` to
`expired` and suppresses recovery. That write also persists the new customer id
on the reservation and user before suppression, so daily reconciliation can
still find the customer. Checkout completion rejects any disagreement between
the signed event customer, reservation customer, and user's customer mapping.
Subscription metadata, the existing customer mapping, and any existing local
subscription owner must resolve to the same user. A disagreement leaves the
signed webhook event retryable and makes no association or subscription
mutation. A metadata-attributed subscription binds its Stripe customer, checks
both customer and subscription ownership, writes provider state, reprojects the
plan, and queues any closed-account compensation in one user-row transaction.
This makes the customer visible to daily reconciliation even when Checkout
binding never committed. The store enforces the identity checks again inside
that transaction.

If Stripe completes a checkout after deletion or suspension has closed the
account boundary, the webhook grants no entitlement and durably queues
subscription cancellation plus refund of the paid object on that new
subscription's latest invoice (the checkout's initial invoice).
Refund ids are persisted and polled until terminal; a failed/canceled refund
starts a new idempotency generation. Network failures retry the same generation
with a lease/backoff. Subscription webhooks and daily Stripe reconciliation are
the backstop: neither re-entitles a suspended, deletion-pending, or deleted
user, and they queue compensation for any live provider subscription they
discover unless it was already scheduled to cancel at period end.
Subscription webhooks and reconciliation re-read lifecycle state under the
user-row lock. For a closed lifecycle they preserve Stripe's live subscription
rows as provider truth, force the denormalized user projection to Free/canceled
when provider rows exist, and queue compensation. With no provider rows, the
stored tier remains canonical while the lifecycle gate still denies access. Failed-invoice updates follow the same closed-lifecycle
rule and never move a terminal subscription back to `past_due`, even if the
invoice event has a newer timestamp. Because Stripe does not order
invoice and subscription webhooks, Checkout writes the user id on both the
session and the subscription it creates. A subscription event that arrives
before local customer binding resolves through that provider metadata. A
failed invoice for a known, non-purged customer remains retryable until its
subscription row arrives. A metadata-free checkout completion with no local
customer mapping, a subscription with neither a mapping nor valid application
metadata, and subscription or invoice events for purged tombstones are terminal
orphans and are acknowledged. Their provider bodies are replaced with `{}`
before terminal acknowledgement; associated event identity and processing state
remain for idempotency and diagnostics. Webhook identity uses provider plus
event id, so equal Clerk and Stripe opaque ids are independent. This also
applies when an invoice resolves through a retained subscription row owned by
the purged tombstone. Immediately
before cancellation can touch Stripe,
the worker durably marks the compensation
as provider-started. Support restoration returns a conflict while such a job is
pending or running, because the remote outcome may be newer than local truth.
The worker then re-reads the subscription from Stripe. If provider truth says a
still-live subscription is already scheduled to cancel at period end, the
worker suppresses immediate cancellation without refunding the paid invoice or
writing a terminal local tombstone. A later provider event that removes
period-end cancellation reopens the idempotent cleanup while the account
lifecycle remains closed. Stripe may retain the period-end flag after the
subscription is already canceled; that combination completes the local
terminal tombstone without refunding the consumed period.
A successful remote cancellation marks that local subscription canceled in the
same transaction that completes the compensation job. If its creation webhook
has not arrived yet, completion inserts a minimal canceled ordering row so a
delayed pre-cancellation event cannot grant entitlement after restoration; a
genuinely newer live provider event can still reopen the idempotent cancellation
job. Once no started cancellation is unresolved, cancelling deletion re-derives the
projection in the restoration transaction, so it immediately adopts whichever
provider transition actually completed: a still-live subscription restores
entitlement, while an already-canceled one remains Free. A concurrent closure
therefore removes local entitlement without making support restoration depend
on a later webhook or daily pass. When no subscription row exists, restoration
preserves the stored tier/status; only an active reconciliation with an
explicitly empty Stripe snapshot establishes Free provider truth.

Existing Plate mentions store their rendered label in the document and do not
depend on the current member directory. If a label is absent, the stored
identifier is the fallback; purging a member therefore does not make a document
unrenderable or block the editor.

Sources: [deletion preflight and request](../server/internal/httpapi/huma_account_lifecycle.go#L73)
and [30-day lifecycle implementation](../server/internal/store/account_lifecycle.go#L9).

## Reference index

- [Role enums and share-role mapping](../server/internal/store/enums.go#L62)
- [Canonical workspace/material access decisions](../server/internal/store/share.go#L13)
- [Account lifecycle state machine](../server/internal/store/account_state.go#L11)
- [Workspace membership API](../server/internal/httpapi/huma_membership.go#L39)
- [Workspace and sharing API](../server/internal/httpapi/huma_workspaces.go#L44)
- [Material API](../server/internal/httpapi/huma_materials.go#L37)
- [Comment and collaboration API](../server/internal/httpapi/huma_collaboration.go#L81)
- [Storage quota design](backend-storage-quota.md)
- [Upload session lifecycle](../server/internal/store/uploads.go#L13)
- [Blob deletion outbox](../server/internal/store/blobs.go#L9)
- [Blob reaper and orphan report](../server/cmd/api/blob_workers.go#L11)

## Source editing and private PDF marks

**Files are view-only** (Epo 2026-11-28, Q852 A, Q853 A). While
`sourceupload.FilesEditable`
([editing.go](../server/internal/sourceupload/editing.go)) is false nobody
edits a file (DOCX, XLSX, PPTX, text, CSV): Go issues no edit session or source
room token (`AssertOfficeEditable`), refuses every source-room join and writer
recheck (`CheckSourceAccess`, so a token issued before the switch is refused
too), room saves (`SaveSourceCheckpoint`), edit-driven processing
(`RequestSourceRefresh`, the room service's automatic requests included),
Blank DOCX/XLSX, as forbidden (read as not found); an editor's viewer still
posts a missing or old card (thumbnails.md, Viewer captures, Epo 2026-12-08);
every session it serves reads (`access: read`), and `/api/me` says
`filesEditable: false`, which the browser follows. Chat's file edits are in
[agentic-retrieval](agentic-retrieval.md#tools). Uploads, View, Download, PDF
marks (staff marked copies included, Q862 A), renames, moves, trash and
clones are unchanged, and materials stay editable. View and Download show the
file's own bytes from its link (`GET /api/files/{id}/links`), with no source
session read and no saved edits merged in (Epo 2026-11-30). The starter workspace gets
no blank Word file (Q860 A, `starter.go`). Jobs and maintenance publications
of edits saved before the switch still finish; the switch takes no deploy
step (Q859 B), so other edits saved before it stay unprocessed and a file
room's unsaved edits at deploy are lost, and the browser offers no Process
for a file (`IndexingTab.tsx`, `ChatPanel.tsx`). The rest of this section is
editing while the switch is on.

Source collaboration uses the containing workspace's current owner/editor or
shared editor permission. Tokens bind a file and editing epoch. The gateway
rechecks access, account state and source identity when opening a room, saving
a checkpoint and admitting processing; disconnected old-epoch buffers require
explicit recovery. Source deletion, member/account changes and workspace
transfer use the collaboration eviction/outbox and processing fences.

Private PDF annotations belong to one actor and exact source identity. Reading
and mutation require current file access, and one actor cannot read or modify
another actor's marks: mark IDs come from the viewer, so a save over an ID
another author holds is a conflict and a remove of it touches nothing. A file holds at most 2,000 annotations across all
authors (409 `annotation_limit`), as decided; at the cap, a reader learns
only that the file is full, never whose marks fill it. Clones and downloads do not include them, and
`PurgeUser` deletes the actor's marks at account purge.

A submission's file (a hand-in's or a paper's) holds staff's shared marks
instead (Epo 2026-11-25, mock B6H1Z7o4byVFBVyCRSUK3B; `submissionMarkAccess`):
staff of the class read them once it is handed in or submitted, as they read
the file, and change any staff member's when the assignment is graded; its
member reads them, read only, once they see the grade, and nobody else learns
the file exists (404). Saving is a content edit of the marking staff member's
own account only (`assertContentEditableTx(actor, actor)`): the file is charged
to no one. A Word submission's PDF copy (`files.marked_copy_path`) is stored by
the same staff (`AssertMarkedCopy`, the same account check as a mark), once;
its member's links carry it only once the marks show; it goes with the file
through `blob_unref`.

Image-caption reuse checks current containing files. Private workspace reuse
stays within that workspace; link/public workspaces permit global reuse.
Only image-file ingest attaches captions, so every association names a file
(migration `0057` dropped `editor_asset_id`), and a clone copies its files'
published captions only.
Authorized reuse attaches a new resource reference; visibility changes
affect subsequent lookups without moving payloads. A resource's existing
association remains its own grant after the donor becomes private or is deleted.
Captions a refresh candidate copies from a donor stay unpublished until publication. Clones and whole-source
donors copy published associations only, and Office publication promotes the
exact image hashes consumed by that candidate before dropping retired captions.

Candidate source deletion has a one-day grace for a late presigned upload.
Ordinary reference checks still protect current sources, active candidates and
clones. Successful base replacement retains no original source or deleted
package parts solely for Undo; current source and cache references remain.

## Model-backed pictures

A private image ID beginning with `asset_model_` advertises a viewer. The API signs its model on an authorized resolve with `?model=1`. A shared page's `/models/` request checks the same token and referenced picture as `/assets/`. A drawing read includes a model link for each eligible picture after drawing access checks. Copies that share a blob preserve its marker and reference count. The reaper deletes the companion under the final picture claim and retains the claim if either deletion fails. The listing sweep recognises a companion even on a separate listing page.
