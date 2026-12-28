---
type: Backend
title: "Backend Storage Quota Accounting"
description: "How used/reserved bytes are accounted, gated, and measured for materials, uploads, and clones."
tags: [backend, storage, quota, accounting, uploads, materials]
---

# Backend storage quota

Policy questions (who may create, who pays, over-quota recovery, upload/blob
cleanup) live in
[authorization-permissions-lifecycles.md](authorization-permissions-lifecycles.md).
This page is the accounting contract.

## Product plan limits

`plan_limits` (`server/migrations/0001_init.sql`, image cap added in `0069`, 2 MiB on every plan since `0114`, topics per workspace in `0136`, text file cap in `0154`) is the canonical backend
catalog for every numeric limit that may vary by subscription plan:

| Limit                           |                       Free |                        Pro |
| ------------------------------- | -------------------------: | -------------------------: |
| Storage                         | 100,000,000 bytes (100 MB) | 1,000,000,000 bytes (1 GB) |
| Monthly credits                 |                        200 |                     10,000 |
| Source file                     |                     10 MiB |                     30 MiB |
| Material daily-history entries  |                          3 |                         30 |
| Workspaces (owned + joined)     |                         10 |                         50 |
| Files per workspace             |                        100 |                        100 |
| Files per upload/import request |                         20 |                         20 |
| One uploaded image              |                      2 MiB |                      2 MiB |
| One text file                   |                      2 MiB |                      2 MiB |
| Topics per workspace            |                         10 |                         20 |

A third plan, **Internal**, is for developers' own accounts (Epo 2026-12-28):
20 GB of storage, 500 owned and joined workspaces, 500 files and 100 topics per
workspace, and 500 question banks. Everything else, credits included, is Pro's.
It raises limits only: no access to other people's content or to Ops. Nothing in
the product or Stripe grants it; an operator sets `users.plan_override` with
`scripts/uat/internal-plan.sh` ([runbook §8](deployment-runbook.md#8-database)).
While set, the override is the account's plan in the gateway, the ingest worker
and the collaboration server whatever its subscriptions say, so the account
never lapses or freezes, and Stripe's projection leaves it alone. Clearing it
returns the account to its own plan. The Subscription tab names the plan and
offers neither Upgrade nor Manage.

Files per workspace counts nothing outside a workspace: a standalone file
(no workspace, its uploader's alone) takes no count cap for now, only the
storage, per-file and per-request limits (Epo 2026-10-27, to revisit once the
agent's file listing reaches across workspaces).

Monthly credits are the allowance only: every account also starts with a
one-off 800-credit grant in its never-expiring purchased balance, and top-ups
add to that balance (`observability-metering.md`, purchased credits).

Material history retains at most one snapshot per UTC day. A Pro-to-Free
downgrade permanently deletes snapshots 4 through 30 in the same transaction
that projects the Free tier. Material saves, API startup, and the daily sweep
are backstops for a missed billing webhook. Upgrading again cannot recover those
27 deleted snapshots. A reversible suspension or deletion-pending projection is
not itself a downgrade: while preserved provider rows still grant Pro, webhook,
failed-invoice, reconciliation, and daily-prune paths retain the Pro history.
When an account has no subscription rows, its stored tier is the effective tier
for retention, so a reversible closed-lifecycle projection also preserves
no-row stored-Pro history through support restoration. An active Stripe
reconciliation whose provider snapshot is explicitly empty establishes Free
provider truth and performs the irreversible prune.

The Go gateway and ops process load and validate the whole catalog once during
startup: Free and Pro are required, and Internal's row exists only where
`deploy/internal-plan.sql` ran. The Python ingest worker does the same before it starts its
model registry or claims a job. Request paths read only the immutable process
snapshot; they do not query `plan_limits`, and a missing, unknown, or malformed
plan makes startup fail.

The frontend intentionally has no plan-catalog endpoint. Product copy uses the
explicit snapshot in `src/features/billing/planLimits.ts`; changing a displayed
limit requires updating that file, the affected Paraglide translations and the
`welcome`, `subscription-started` and `subscription-cancelled` email templates
along with the SQL seed. APIs may still return a requester's effective current value,
such as workspace `filesLimit`, upload-policy `maxBytes`, and billing counters.

Subscription projection remains owned by the Stripe lifecycle code. Request
gates do not trust a stale projected Pro tier past the latest paid
`current_period_end`: Go, Python and the collaboration server apply Free limits
48 hours after that boundary (the renewal tolerance, so a late renewal webhook
never lapses a paying account), even before a delayed webhook reconciles
`users.plan_tier`. Accounts without a
dated subscription retain their stored tier for local/operator fixtures.

## What counts

Storage is charged once per logical row owned by a user:

| Resource      | Counted size               | Charged when                  |
| ------------- | -------------------------- | ----------------------------- |
| Source files  | `files.size_bytes`         | row exists                    |
| Editor assets | `editor_assets.size_bytes` | `status = 'ready'` only       |
| Materials     | `materials.size_bytes`     | always; set from content JSON |
| An assignment's frozen questions | `assignments.frozen_bytes` | once published, to `frozen_by` |
| Drawing answers | `drawings.board_bytes + image_bytes + picture_bytes` | a practice drawing, to the person attempting; an assignment's (`drawings.assignment`) to its maker once billed, without its kept picture (`image_bytes`), which is charged to no one |
| Trashed rows  | same as above              | until the 30-day purge        |
| Chat Undo     | none                       | never: the browser keeps its payload, the server stores only the receipt (Epo 2026-10-21) |

**Uploader pays** (Sam 2026-10-18, Google Drive's My Drive model). The payer
of a row is the account that uploaded, imported, cloned or created it, in any
workspace: `files.user_id`, `upload_sessions.user_id`, `editor_assets.user_id`
and `materials.owner_user_id` are set once at insert from the actor (a BEFORE
INSERT trigger fills an omitted one from `created_by`, migration 0095) and
never re-derived. A collaborator's upload, note, quiz, flashcard set, clone or
deck is charged to the collaborator, and so are the images and audio it adds
inside someone else's note, quiz or set, uploaded, pasted or placed by the
chat agent for it (Epo 2026-10-24, M16): `lockEditorAssetScopeTx` returns the
actor, whose plan caps them. An embedded quiz or set row is charged to its
note's payer instead (Sam 2026-10-19): `createMaterialTx` gives an embedded
row its parent's, and a pasted embedded block's copy is the note's payer's
too, while the images it copies are the paster's, under the paster's image
cap (`AdoptEmbeddedMaterials`). A material's view-only state follows only its
own payer: an uploader at its limit just cannot add more, and nobody adds
media to a material whose payer is frozen, or at its limit
(`assertMaterialNotFullTx`, so nobody pays for a node the material could not
save). A workspace
ownership transfer moves no charges (`TransferWorkspace` only swaps roles and
still checks the recipient's file cap; the workspace cap counts members, so a
transfer leaves it unchanged). A member who
leaves or is removed keeps paying for what it added; the items stay in the
workspace, and the Files page (its one list of files, blocks and embeds, and
the trash), which lists what the caller pays for (adding up to its storage
meter, Sam 2026-10-19) and hand-in files it never handed in before the close
(free and deletable, removed a day after the close, Epo 2026-12-01), still
lists them. Handed-in work is on its
assignment's page only (Epo 2026-11-25). One the payer can no longer open is marked `lostAccess`
(`lostAccessSQL`: not the owner and no reach as member, public share or
redeemed link, or the owner's account is no longer live) and shows only its
name, size, workspace and creation time (`lostFile`, `lostMaterialItem`; the
updated and workspace sorts page on those shown values, so no cursor carries
what it hides), the workspace name red behind an error icon, and the payer
may delete it (trash, then purge) but not
open or restore it (`PaysFor`, `lockTrashActorTx`, `lockTrashOwnerTx`). Trash
offers Restore only where the caller may edit the workspace (`canRestore`). A
deleted, deleting or suspended owner's workspace also loses its name there
(`workspaceNameSQL`; the card reads "Unavailable workspace"), as every other
read of it answers 404, yet its payer still trashes and purges what it pays
for there (`lockWorkspacePayerTx`, which needs only the payer live; Sam
2026-10-19). Every image and audio clip it pays for is listed on the Files
page (Epo 2026-10-24, one list since 2026-11-09: `GET /api/items`, whose
embeds rows come from `ListEditorAssets` on `editor_assets_payer_idx`,
migration 0110), named by its note's current title (an embedded quiz's or
set's note), with its kind, size, workspace and added time, and `lostAccess`
once the payer can no longer open that note (`lostAccessSQL` on the note's
workspace); the Kind filter's Image and Audio take them with image and audio
files. Title and workspace name are blank once
that workspace's owner is no longer live. Media in a trashed note or set the
payer can still open are left out; they go with that material's trash and
purge. One it can open opens its note. Every one can be deleted by its payer
(Q273; `DELETE /api/editor-assets/{assetId}`, `DeleteEditorAsset`: the payer
and a ready row, wherever it sits and whatever the payer may still do there;
a frozen payer deletes, a suspended or deleting one cannot). Deleting one is
final, because a trashed asset would come back with the note's next save, and
it does not edit the note: the note keeps the node:
the material response lists the ids its own content references that no
longer exist in `removedAssetIds` (`MissingEditorAssetIDs`), and an embedded
quiz's or set's own response (quiz or material) lists its own, as do the
study reads: the flashcard set (`MaterialRemovedAssetIDs`) and a review
session for the items it has still to answer, while a quiz attempt reads the
quiz's. Graded copies (a past attempt's result, a review result, the answered
items of a continued session) name none and keep the plain empty box, since
their image may have been removed normally (Q270).
The app shows each such block as removed by its uploader instead of loading
it, in the editor, embeds and study screens; when a block fails to load while
the material is open, it fetches the material's list again, so media deleted
meanwhile read as removed too (not in a review session, which a new fetch
would replace).
Deleting an account deletes everything it pays for, in other people's
workspaces too (`PurgeUser`), its images and audio in other people's notes
included, which then read as removed. For a workspace material, `owner_user_id` is only the payer:
access, the owner role and the owner's lifecycle (deleted, suspended) follow
the workspace (`materialEffectiveAccess`, `live_access`).

An item bank question's images and drawn samples (question-bank.md, Item banks)
are `editor_assets` rows with a `bank_question_id` and no workspace or material,
charged to whoever added or copied them in and checked by `gateStorageTx` as a
clone's are. Every copy charges the copier and shares the stored object: a
question copied or moved into another bank, a whole bank duplicated (refused
whole when it would pass the copier's quota), and a pick copied into a quiz;
copying someone else's bank never bills its owner. A canvas drawn in the bank
dialog uploads its board and picture through
`/api/item-banks/{id}/question-uploads` (migration 0214), charged to the
uploader and capped by `DRAWING_BOARD_MAX` (board) or the plan image cap
(picture); the finished upload names the bank, waits in the trash until a
question write adopts it, and goes with the trash sweep a day later if none
does. Deleting the question, its
bank or the payer's account releases them, and the payer deletes one from
their Files page (Epo 2026-11-14, titled Question bank, with nothing to
open, even after they lose access to it). The question JSON itself is not charged: an account owns
at most 5 banks on Free and 50 on Pro, and a bank holds at most 100 questions
on Free and 2,000 on Pro by its owner's plan (`plan_limits.item_banks_per_user`
and `questions_per_item_bank`, Epo 2026-12-03, question-bank.md), each within
the quiz bounds; one copy moves at most 64 MiB of question JSON
(`BankCopyMaxBytes`).

Its films are `files` rows with a `bank_question_id` (migration 0228,
[films](films.md#question-banks)), charged the same way through `files.user_id`:
to whoever added or copied them in, after `gateStorageTx`, at the film's full
size and its thumbnail. An edit of the question, or deleting it, its bank or
the payer's account, releases one, and the payer deletes one from their Files
page as they do an image (Epo 2026-12-23). A film picked again into the same
question, and a quiz that already has the film in its workspace, charge
nothing. A copy leaves out a film past the copier's per-file cap, and a picture
or clip past its own, and names it. A move refuses any of them by name; a save
refuses a film, and a picture or clip only where a part held nothing else
(films.md). A move between banks is gated on what it adds to the mover's account once its
source questions are gone (`gateStorageGrowthTx`, Epo 2026-12-23).

**Workspace icons** (2026-12-13). A saved workspace can reference another
of its own cover uploads via `workspaces.icon_asset_id` (0218). Setting or
clearing one slot keeps the other. Choosing a catalog icon sends an empty
`iconAsset`. If its uploader deletes an icon, the reference clears and
`icon_id` still names the catalog choice. Cloning a selected custom icon
copies its asset and charges the cloner under the same rules as a banner.
The reads a screen draws the workspace icon from carry the custom icon's
signed link beside `icon_id`; thumbnails.md (Workspace icons) lists them and
the reads that carry `icon_id` alone.

**Cover images** (Epo 2026-12-05, thumbnails.md Cover images). An image cover
of a workspace, item bank, quiz or flashcard set is an `editor_assets` row of
purpose `cover` owned by the item: a workspace's names the workspace and no
material, a quiz's or set's names the material (and its workspace), a bank's
names `item_bank_id` (migration 0211) and nothing else. It is uploaded through
the item's cover-uploads route (`/api/workspaces/{id}/cover-uploads`,
`/api/item-banks/{id}/cover-uploads`, `/api/materials/{id}/cover-uploads`),
charged to its uploader and limited to the smaller of 1 MiB and the plan image cap
(`EditorAssetBytes`), checked as an editor image is (imagecheck) and counted
with images in the storage breakdown. Only the uploader's storage gates it: a
note, quiz or set whose payer is at its limit still takes an editor's cover upload,
as its details patch takes the cover. A finished upload waits in the trash
until a cover names it, so one never used goes with the trash sweep a day
later; setting a cover takes it out, and replacing or removing the cover
deletes the image the old cover showed, which releases its bytes at once
(another editor's upload not yet used is left to the sweep). Deleting the item
deletes its cover image. A clone of a workspace, quiz or flashcard set (a
workspace's quizzes and sets too) and a bank's duplicate keep an image cover
as a new row over the same object, charged to whoever copies it past
`gateStorageTx` as a clone's assets are; a workspace clone's image cover must
be its source's. Cover images are left out of everything that follows
content: content saves never trash them, pastes never adopt them, frozen
copies and question copies never take them, MCP places none in a question
(`material_asset_ids`), and no small copy is made. The uploader's Files page
lists each with its embeds (`purpose: "cover"`, `coverOf` the item's kind,
`materialTitle` its name; `materialId`, `workspaceId` or `bankId` to open it),
lost once they no longer read the item, and they delete it there
(`DELETE /api/editor-assets/{id}`) as any image they pay for. The item then
keeps its cover with no image (thumbnails.md Cover images).

A graded quiz's own quiz (study-progress.md, The owned quiz) is charged to
whoever made it, as any material is, and goes with their account purge (Epo
2026-11-14). It is made with its graded quiz (Epo 2026-11-16), so none is
left waiting; an Existing quiz copy charges its images to the caller as From the
bank's copies do.

An assignment's frozen copy (Epo 2026-11-05) is charged to whoever published it,
not whoever drafted it. Its images are new `editor_assets` rows of the workspace
with no material and an `assignment_id`, checked by `gateStorageTx` as a clone's
are. Its question JSON is `assignments.frozen_bytes`, measured as a material's
content is and checked by the same gate, so publishing past the limit is refused
as any creation is, images or not; a trigger moves the charge through the deltas
(migration `0149_assignment_storage.sql`). Only a graded quiz from a file edits a
published copy, its total or its file's name (`rewritePaperTx`): `frozen_bytes`
is measured again for the same `frozen_by`, unchecked, as it moves by a few bytes;
the trigger moves any change to `frozen_bytes` or `frozen_by` anyway. Deleting the
assignment or the workspace releases both, and a workspace clone leaves them out.
Purging the publisher deletes the images, as it deletes everything it pays for, but
keeps the questions, so the class keeps the paper and its members' work, charged to
nobody. The Files page's embeds join through a material and don't list any of
this, so such a payer's meter runs ahead of that list by its size
([study-progress.md](study-progress.md#assignments)). An attempt's snapshot isn't
charged.

A curated material's `provenance` record is **never charged** — `size_bytes` is
the content JSON alone — and its marshalled bytes are counted by `gateStorageTx`
at material creation only, never on an `edit_document` merge and never on a
clone.
A chat deck's PPTX follows the same rule: `files.size_bytes` is the PPTX
alone, and its provenance bytes are counted with it at creation only
([decks.md](decks.md)).

Storage limits are **100 MB** free and **1 GB** Pro. These use decimal bytes:
100,000,000 and 1,000,000,000 respectively.

Per-file **source upload** caps are separate from that quota. Editor assets
take the uploader's plan by purpose (`planlimits.Limits.EditorAssetBytes`): images
the plan image cap, audio this per-file cap (Epo 2026-10-15), on upload and on
a pasted copy (`AdoptEditorAssets`); a note holds no other asset. An image
uploaded as a source takes the source cap, not the image cap, after the browser
shrinks it to 5 megapixels ([Image compression and checks](#image-compression-and-checks)). They follow the
**uploader's** plan, create-only (no retroactive invalidation): **10 MiB**
free, **30 MiB** Pro (from the startup plan snapshot). GPU/LLM cost is metered
elsewhere. `GET /api/source-upload-policy` returns the caller's own cap, which
the dialog enforces before it opens an upload; an Office file or an image
the browser compresses is checked after compression instead, in its transfer
row, and refused in the dialog only past 256 MB (Q345). The material response
carries the reader's own editor caps, since what it adds is charged to it
(M16), as `imageMaxBytes` and `audioMaxBytes`, which
`uploadEditorAsset` checks the same way (Epo 2026-10-22); the server keeps
its own checks. Upload bytes go straight to the bucket through a presigned
PUT signed for the declared size, so no upload body crosses the API host.

**Text files** take a flat cap instead of the per-file cap (Epo 2026-11-05, Q629,
Q630; `plan_limits.text_file_max_bytes`, `planlimits.Limits.FileBytes`): 2 MiB on
every plan for txt, md, json, source code, CSV and TSV
(`sourceupload.IsTextFile`), since 30 MiB of text is too much to send to a model.
Excel files and names Capy does not recognize keep the per-file cap. It holds at:

- uploads: the policy carries it as `textMaxBytes`, and the add-source and Make a
  quiz dialogs refuse a larger pick with "Text files must be 2 MB or smaller"
  (`toastRejectedSources`). The create refuses it again, 400 "text
  files can be at most 2 MB". Make a quiz keeps its own 200,000-character limit.
- imports: `file_too_large` at the inspection and the request, and a provider file
  that names no size stops at the same cap as it downloads (`source_import_jobs`).
- agent-created files: `storeAgentFile` takes the same cap, though no agent tool
  creates a text file today (`create_deck` makes PPTX, `edit_office_document`'s
  create XLSX and DOCX).
- clones: a single file clone answers `file_too_large` with `maxBytes` and `text`
  (the dialog shows the same message), and a workspace clone leaves it out and
  counts it in `skippedMaterials`.
- saved edits: a text room's export cap is this cap, not the largest plan's source
  cap (`Stored.export_cap`, `Catalog.SourceExportCap`), with no margin under it
  (Epo 2026-11-06): the margin covers an Office export's overhead, and a text
  file's export is the text its state already holds. So a room's state cap is its
  seed plus the cap less the base file, and editing runs to about 1.94 MiB of
  state, which counts edit history too (the cap less admission's 64 KiB reserve).
  A 1.5 MiB file opens editable and takes typing. An update past it gets
  the unrecoverable `source-checkpoint-failed` and closes for size; the editor
  shows the unsaved text read-only to copy ("These changes couldn't be saved."),
  and Reload returns to the last saved version. An agent edit past it answers 413.

A text file already over the cap, or within the 64 KiB reserve of it, keeps its
bytes and stays readable: its Edit open stops with the size-limit notice and
leaves it in View with its mode control disabled (`growthBudgetBytes` 0), as
any source at its size limit does.

Office parsing keeps its structured handoff temporarily on the ingest host, with
no durable B2 parse cache or preview PDF. Temporary parse output is a platform
cost and does not increase `files.size_bytes` or user storage usage. Migration
0016 removes the preview columns; migration 0038 releases the B2 parse caches.
Native PDFs reuse `blob_path`.
Thumbnails are charged to their item's payer (Epo 2026-12-08, migration
0212): a file's, an editor image's and a canvas's `thumbnail_bytes` count
beside its `size_bytes` in the storage triggers, the recount and the Storage
breakdown (files under Files, editor images under Images, canvases under
Canvas). No reservation: a browser capture is refused while the payer is at
its limit, and ingest's render lands after the fact (a few to tens of KB).
A thumbnail from before (`thumbnail_bytes` 0) stays uncharged until it is
redrawn. Text-source previews (`files.preview`) and material list previews
(`materials.preview`) stay a platform cost: never charged, and `size_bytes`
stays the source or content alone ([thumbnails.md](thumbnails.md)).
Google-native imports now store editable Office exports; those source bytes and
saved editing state still count toward the owner's quota. Export sizes can differ
substantially from the previous Google PDF export, in either direction.

Per-workspace **file count** is a separate bound from byte quota: it exists so
the chat catalogue (`list_sources`) fits in one tool result. Both plans currently
allow 100. Open unexpired source upload sessions count toward the cap so concurrent
session creates cannot all pass a check against 99; `SweepExpiredUploads` returns
those slots. The per-upload limit is 20 and is enforced server-side per request
(the browser picker is only the first line). Both gates run in
`gateWorkspaceFilesTx` at session creation and on every other file-insert path
(cloud import preflights the whole batch). Clone and ownership transfer also
check the recipient plan's workspace-file cap. The workspace payload reports `fileCount` and
`filesLimit`. Overflow is `files_limit_exceeded`; a too-large batch is
`files_batch_exceeded`.

### Drawing answers

A drawing part's answer (migration 0156) is its saved board, kept as board
JSON in its row (`drawings.board`, migration 0215, Epo 2026-12-12; a gzipped
bucket file before), and its picture, the marking image the browser makes
from the board: an assignment's
is kept with the attempt under any marking, like a paper's files (Epo
2026-12-02, "sure keep then i guess"), a practice check's for good too, as
every thumbnail of a drawing shows its picture (Epo 2026-12-10, P1 b). The
person attempting pays for a practice drawing, its picture included (Epo
2026-11-06, 2026-12-10), through the `drawings_storage_after` deltas. An assignment's drawing is kept as handed in
for good, like a submission's files, so its member could never free its bytes
and never pays for it (Epo 2026-11-25, migration `0197_free_submissions.sql`).
It is free until its attempt is submitted and the assignment billed, then on
the maker's storage ([Submissions billed at the close](#submissions-billed-at-the-close),
Epo 2026-12-01, superseding 2026-11-25's "charged to no one").
Its kept picture is charged to no one, not to the maker (Epo 2026-12-02,
"picture: 420kb seems quite large, i guess not billed for now"; migration
`0207_kept_picture_unbilled.sql`, which also gave back pictures 0202 had
billed). `drawings.assignment`, set from the attempt's kind at insert, makes
`account_drawing_storage` charge its board and pictures to its `billed_to`
(null until billed) through every cascade, a practice one whole to its
`user_id`. The board is charged at its gzipped size (`board_bytes`,
`boardjson.Gzipped`) though nothing is stored gzipped (the board is a `json`
column, its text as sent, which Postgres compresses itself). The image and pictures are counted blob references, so a
dropped image and every cascade queue their objects for the reaper; the board
goes with its row. The two tables holding boards, `drawings` and
`editor_assets`, count theirs with triggers reading the blob columns by name
(`account_drawing_blob_refs`, `account_editor_asset_blob_refs`): the shared
`account_blob_refs` reads them from `to_jsonb` of the whole row, which copied
a board at every insert and delete (about 4.5 ms a row near the cap).

- **Gate before the bucket.** An assignment's Done passes
  `CheckAssignmentDrawing` (the attempt, the part and the account's state)
  before any object is written, and the save checks again. Storage never
  blocks an assignment (Epo 2026-11-08, superseding Q693's refusal): both use
  `admitAccountTx`, the account half of `gateStorageTx` with no quota check
  that admits a frozen account too (O4), so a member at the limit saves the
  drawing, which is free to them.
  Submissions never charge their member (Epo 2026-11-25, migration
  `0197_free_submissions.sql`): a paper's files (an assignment answered on
  paper, `files.attempt_id`) and a hand-in's files
  (`files.hand_in_assignment_id`, an unmarked assignment that takes files) are
  kept as handed in for good, so their member could never free those bytes.
  `account_file_storage` charges a row with `submission_position IS NULL` to
  its uploader and a submission only to its `billed_to` once billed (migration
  `0202_assignment_bill.sql`, below), and their upload sessions reserve
  nothing, so storage never refuses one. Every plan has the same bounds
  (`fieldlimits.SubmissionFiles`, `SubmissionFileBytes`, `SubmissionBytes`: 10
  files, 10 MB each, 30 MB in all per paper or hand-in, `submissionRoom`),
  checked at the create and its upload session; the client checks them again
  after compressing images (`useAddSubmissionFiles`). Hand-in files and the
  papers of a graded quiz from a file are stored with no parse or credits.
  Billing's breakdown counts billed submissions on the maker's Files. Staff's marks on a
  submission's file are rows in `pdf_annotations` and cost no storage; the
  PDF copy a Word submission is marked on (`files.marked_copy_path`, migration
  `0199_submission_marked_copies.sql`, mock B6H1Z7o4byVFBVyCRSUK3B C1) is a
  counted blob reference that no storage trigger charges, at most
  `fieldlimits.SubmissionCopyBytes` (30 MB, the whole submission's bound). A practice Check of a
  drawing asks `AssertStorageRoom` for its boards and images before the model
  is paid for (Q694): over the limit it is refused with
  `storage_quota_exceeded`, no credits spent. Objects written before a refusal
  that raced past the check are left to the report-only sweep, which covers
  `drawings/`.
- **One drawing per shared canvas.** The parts answering in one stem's or
  group's canvas share one drawing (Epo 2026-11-23), one row stored under the
  first of them (`questions.DrawingParts`), so its board, image and pictures
  are counted and charged once; a drawing sent under another of them is
  refused before anything is written. A republish that gives its canvas
  another first part only renames the row's `part_id` (`moveDrawingsTx`, Epo
  2026-11-24), which no storage or blob trigger watches, so the charge is
  unchanged; a drawing whose canvas no part answers in any more is deleted,
  which ends its charge and queues its objects for the reaper.
- **The picture.** An assignment's Done sends it under every marking,
  manual included, and it stays with the attempt as a paper's files do (Epo
  2026-12-02): charged to no one, left off the maker's bill that takes its
  board (Epo 2026-12-02, "not billed for now"; migration 0207), never dropped
  by marking (AI, by hand, or a switch to manual grading), and
  gone only with its drawing (the attempt and its
  assignment through the cascade, a republish that drops its canvas, Done on an
  emptied board, a leaver's marked drawings), which queues its object for the
  reaper. Mark with AI and Regrade with AI read it from the bucket
  (`keptDrawingImages`), as `/paper` reads a paper's files again. Done refuses
  an assignment drawing without its picture. A practice check's picture is
  kept for good with its board (`keepCheckDrawings`, Epo 2026-12-10), charged
  to the person attempting, counted in `AssertStorageRoom`'s ask, and gone
  with its drawing (a Delete on Files › Canvas, its quiz deleted for good).
  Answers, results and Files › Canvas show it through `GET /api/drawings/{id}`
  and `GET /api/drawings` (`imageUrl`, an hour-stable link).
- **Caps.** A board is at most `DrawingBoardBytes` (525 KiB of compact board
  JSON, Epo 2026-12-12; 400 KiB of Yjs from 2026-11-23, 250 KiB before),
  counted by the browser at Done (`drawingBoard.ts` `save()`) and by Go on
  every write (`internal/boardjson` `Check`, which also refuses a board
  nested past `DrawingBoardDepth`, 126 levels, the most collab's question
  route parses; holding text Postgres refuses: invalid UTF-8, a NUL or a lone
  surrogate; or not shaped `{blocks: {id: {…}}}`); an image at
  most `DrawingImageBytes` (300 KiB) and 1,568 px on its longer side. A
  student's canvas answer is a copy of the part's canvas, so the teacher's
  canvas counts in the same 525 KiB; the image is the same size either way. A
  canvas block's board and a drawn sample answer's board are `board` editor
  assets holding their board JSON in `editor_assets.board` with no object
  (`object_path` `''`, `editor_assets_board_check`), charged their gzipped size
  under the board line of `editor_assets_size_check` (537,600, migration
  0215).
- **Pictures on the board (Epo 2026-11-09, migration 0166).** A picture pasted
  on an answer board goes up with the board at Done or Check, at most
  `BoardPictures` (16) of `BoardPictureBytes` (1 MiB) each, 10 MiB in all, WebP, JPEG, PNG or
  GIF within `imagecheck.MaxSide` on either side and, a JPEG, 24 passes (`checkedPictures`), and is
  stored beside the board under the drawing's folder. `drawing_pictures` names each by the id its image block keeps, as a
  counted blob reference; `drawings.picture_bytes` charges them to the person
  attempting inside the drawing's own storage delta, under the drawing's gate
  (an assignment never refused, a practice check refused when storage is full).
  Every Done replaces them, and they go with the drawing. A quiz check's body
  may hold one board's pictures at their most on top of its answers
  (`checkMaxBytes`, about 17 MiB); an assignment's Done about 14 MiB
  (`drawingMaxBody`); both have 60 s to arrive (`drawingBodyDeadline`). The
  review and bank checks keep no drawing and stay at 4 MiB. A request that fails
  after it wrote objects deletes them again (`dropDrawingWrites`), and a Done's
  two attempt checks read one clock, so its bucket writes don't run a time
  limit's grace out. A board copied from a question's canvas points to that
  canvas's pictures (Epo 2026-12-10, "im fine with pointing to teachers
  photos"): they are never sent, stored or charged with the answer, and
  count toward the same 16 placements and 10 MiB. Each source id uses its bytes once.
- **Pictures on a question's canvas (Epo 2026-12-10, P8).** A quiz's or bank
  question's drawn canvas holds at most 16 pictures totaling at most 10 MiB (`BoardPictures`,
  `boardcatalog.PicturesMax`), each an ordinary `image` editor asset of the quiz or bank
  question of at most `BoardPictureBytes` (1 MiB), a PNG, JPEG, GIF or WebP,
  named in the block's `pictures` (question-bank.md). They are charged, copied
  (a new row over the same object, the copier paying), adopted, trashed and
  frozen as the question's other images are (`questions.AssetIDs`); every save
  checks their rows before anything reads a file (`checkCanvasPicturesTx`). A
  copy keeps a reference whose asset it could not copy, charging nothing for
  it, and a save naming a gone asset passes (Epo 2026-12-10). The gateway's
  disk cache of their files (`BOARD_ASSET_CACHE_BYTES`, the pictures collab
  draws canvases with; deployment-runbook.md, Board asset cache) is no one's
  storage and charges nothing. An MCP agent's drawn canvas stores its picture
  as WebP (`canvas.webp`, at most `DrawnPictureBytes`, 1 MiB, where Done's is
  at most 300 KiB; Epo 2026-12-11), charged like the browser's. A publish that
  redraws a canvas's or drawn sample answer's picture whose file is gone
  (openwiki/mcp.md, Question canvases) puts the WebP at the lost file's path
  and charges nothing new: its rows keep the size they were charged at.
- **Seen and deleted.** Billing's breakdown shows practice drawings as
  Canvas; Files › Canvas lists the payer's marked practice drawings after their canvases, and an
  assignment's shows only on its assignment's page and in Grading (Epo
  2026-11-26). Only practice drawings may be deleted; an assignment's stays as
  handed in (Epo 2026-11-25), on its maker's bill once billed (its picture
  excepted), until its assignment goes. The tab's size
  counts the practice drawings alone.


### Submissions billed at the close

What members submit to a class's Assignment or graded quiz goes as a whole onto
its maker's storage once the assignment is billed, at its due date or at a hand
close if earlier (Epo 2026-12-01, migration `0202_assignment_bill.sql`).
Submitted means a paper's files and an attempt's canvas answers (their
boards and pasted pictures; the kept marking picture is charged to no one,
Epo 2026-12-02, migration 0207) once the attempt is submitted, and a hand-in's files once its member handed in
(`assignment_done`). Typed answers, staff's marked copies and work not yet
submitted stay free. Moodle and Canvas charge a course's files to the course
rather than to students; the bill gives the class's work the same payer, its
maker.

- **Payer.** `assignments.bill_to` is the maker from insert (`created_by`;
  a draft's maker, whoever publishes it, Epo 2026-12-01), the class owner once the maker leaves or is
  removed (`RemoveWorkspaceMemberWithResult`), and nobody once that account is
  purged (`PurgeUser` clears it; the tombstone row stays, so the foreign keys'
  `ON DELETE SET NULL` never fires). Assignments made before 0202 have none
  and bill nobody (no backfill).
- **When.** `assignments.billed_at` is when the bill landed, stamped once, by
  `SetAssignmentClosed` on a hand close (`COALESCE(billed_at, closed_at)`) or
  by `SweepAssignmentBills` (the assignment worker's minute sweep) as it sees
  the due date pass (so a due date set in the past bills at that sweep, not
  back then), and never cleared: Reopen or a later due date keeps the bill, and work submitted
  after it is billed as it comes. An Assignment with no due date bills only at
  a hand close; revisit this if makers keep such ones open to dodge the bill
  (Epo 2026-12-01).
- **Rows.** Each billed `files` and `drawings` row names its payer in
  `billed_to` (checked to be a submission, `files_billed_submission`, or an
  assignment drawing, `drawings_billed_assignment`), so every cascade gives
  back exactly what it charged. Three triggers set it: `assignments_bill_after`
  (the bill lands or moves, and every submitted row takes it),
  `attempts_bill_after` (an attempt submitted after the bill) and
  `assignment_done_bill_after` (a hand-in after the bill). The last two read
  the assignment `FOR SHARE`, waiting out a bill in flight; the writers
  (`lockAttemptWorkspaceTx`, `lockHandInTx`) take that share lock before the
  attempt, as staff hold the assignment before its attempts. Billed bytes move
  through `append_user_storage_delta`, which 0202 made wait on nothing: it
  calls `ensure_user_storage_row` only when the counter row is missing, since
  that `INSERT … ON CONFLICT` waits on any open update of the row, and a purge
  or reconcile holding the maker's counter while it reaches the assignment
  would deadlock with a member's late submit
  (`TestLateSubmitWaitsOnNoMakersCounter`).
- **Members are never blocked.** The bill lands whatever the maker's storage
  reads, and late or reopened work is accepted and billed past the limit. The
  maker's storage then refuses the maker's own writes as any full account's
  does.
- **Recount and breakdown.** `storageRecountSQL` adds the files and drawings
  billed to the user, a drawing's board and pictures without its picture (and
  locks them in the reconcile); `storageBreakdown`
  counts billed files under Files and billed drawings under Canvas.
- **Deleted by staff.** Submitted files staff delete from the Submission
  files tab stop counting at the delete (Claude's pick, left to it by Epo
  2026-12-02; migration `0203_submission_file_trash.sql`), as nobody can see or
  empty that trash: `account_file_storage` charges a billed submission only
  while `trashed_at` is null, and the recount and breakdown skip trashed rows.
  It keeps its `billed_to`, so support's restore bills it again
  ([authorization-permissions-lifecycles.md](authorization-permissions-lifecycles.md)).
- **Making new ones.** A maker whose storage is full (used ≥ limit,
  `storageFullErr`) makes no Assignment or graded quiz (`checkNewAssignmentTx`),
  and their draft publishes for nobody (`PublishAssignment` checks the draft's
  `bill_to`, not the publisher): 403 `storage_quota_exceeded`, with the
  numbers only when the maker publishes. The client shows the storage toast
  before sending for the viewer's own drafts (`useStorageBlock`,
  `manage.billedToMe`, [study-progress.md](study-progress.md)); another
  maker's refusal reads "Its maker's storage is full". Edit, Close, Reopen and
  Delete still work.

### Canvases

A canvas of a person's own (Epo 2026-11-10, migration 0167: the account's
Canvas page) is the same kind of material with no `canvas_workspace_id`; a
person may have several, each paid for and capped as below.

A canvas drawn in a workspace (Epo 2026-11-09, migration 0164) is a
standalone material of kind `canvas` (`canvas_workspace_id` names its workspace;
any number per member and workspace since migration 0171, Epo 2026-11-12) paid
for by the member who made it, as any standalone material is, shared with the
workspace or not (who holds it:
[authorization](authorization-permissions-lifecycles.md#workspace-canvases)).

- **The board (Epo 2026-11-18).** The drawing is the Yjs state of the canvas's
  collaboration room (`material_yjs_documents` and `material_yjs_updates`, as
  a note's), no longer a `board` editor asset. A canvas is the one material
  kind charged for its stored Yjs bytes: `prepare_material_storage_fields`
  (migration 0183) sets its `size_bytes` to the length of its content JSON
  plus `octet_length(state) + log_bytes` of its `material_yjs_documents` row,
  charged to its creator through `account_material_storage` like any
  material's size and shown under Canvas on Billing. The trigger runs on
  content writes, so the charge is the board's stored bytes as of its last
  projection Go took (each one changes the content, since the block carries
  the stored version); a fold between projections is not charged again, and a
  rename, a share or a trash charges nothing. The idle projection, the
  cadence and the unload send the board whenever Go's projected version lags,
  so the charge follows the board as often as before; a store alone sends
  only changed images (Epo 2026-11-26,
  [plate-editor](frontend/plate-editor.md#the-boards-tools)). The board's base indexes
  (`base_state_vector` and `base_delete_set`, migration 0193, and
  `base_indexes`, migration 0195: ids and place hashes only, written at the
  seed and each fold, about 0.6 MB beside a 6,000-stroke, 4.7 MiB pen
  board) are not charged, nor is its base's projection (`base_projection`,
  migration 0200: the `canvas_board` block naming its images). The seeded
  board is charged
  once its room first seeds it, at its first open (migration 0184, Epo
  2026-11-20): a canvas is made with no Yjs row, and its room seeds the
  `material_yjs_documents` row on the first open (`load` → `bootstrap` in
  `note_store.rs`) and projects nothing for it (stored and projected version
  1), so an AFTER INSERT trigger on that table rewrites the canvas's content
  unchanged, which reruns `prepare_material_storage_fields` with the row in
  place. A canvas opened and left untouched pays for its content and its
  seeded state; one never opened pays for its content alone. Lock order: that
  first open charges the payer after the seed's `FOR UPDATE` on the material,
  its storage delta row taking a key-share lock on the payer's `users` row,
  while the other charging writes lock the user first and the material after
  (`lock_boundary` in `access.rs`, `ProjectMaterialContent`). This is safe
  because those account locks are `FOR NO KEY UPDATE` or `FOR SHARE`, which
  a key-share lock never waits on, and the paths that lock a user `FOR UPDATE`
  refuse a canvas first; a future path must not lock a user `FOR UPDATE` and
  then a canvas row. The creator pays for every
  editor's strokes. Deleting from the board lowers the charge only as far as
  the room's state shrinks. The charge is released with the row.
- **The cap.** A canvas room's live state is held to `CANVAS_BOARD_MAX`, 4 MiB
  (`fieldlimits.CanvasBoardBytes`; Epo 2026-11-18, "for cap 4MiB sure", after
  the growth bench: about 10.4 hours of its mixed hour, 5,920 pen strokes of
  40 points or 150,000 typed characters,
  [report](../bench/collaboration/reports/2026-11-18-board-live-growth.md);
  2 MiB while it was provisional). It bounds the Yjs state, history included,
  not a saved copy, and the collaboration server enforces it at admission
  ([plate-editor](frontend/plate-editor.md#the-boards-tools), The canvas's
  room). The room never encodes a board whole between folds: it holds a bound
  of the state's bytes (at the load the base's length plus the most each row
  can add, `board_growth`; exact after a fold or a trial; plus the most each
  update since can add), which its receipts carry (`metrics.contentBytes`). An
  update enters on the bound while the bound and the update's growth fit the
  cap; past that, or flagged by the board's read, it is tried on a replica of
  the board under the board work permit, and the state's exact size with it
  decides: the cap is never passed, and an update that does not grow the
  state (a deletion) always enters. Deletions leave the bound high until the
  next trial or fold, so the browser keeps a size of its own (what a
  collected copy of the writing tab's document holds, or its device copy's
  length, plus every update since; `frontend/plate-editor.md`), which its menu shows
  and its removals-only gate and offline stop read. The cap equals the
  largest sync message the collaboration server takes
  (`NOTE_MAX_SYNC_BYTES`, 4 MiB; a compile-time assert keeps the cap from
  passing it). The embed catalog carries the number to the Rust catalog and
  the board catalog to the browser. A store never refuses a board for size.
  What a board at the cap costs to open was measured after the number was
  picked: on the Mac, through the mock room, a board of 3.98 MiB (4,578 pen
  strokes, 262 notes, 262 shapes) added 1.1 s to a blank canvas's first
  paint, 1.3 s until its last long frame, and 125 MB to the tab's JS heap;
  the service and a network were not in the measure
  ([report](../bench/editor/reports/2026-11-18-board-open-at-cap.md)).
- **A full payer.** A creator at its storage limit, or frozen, makes the room
  read-only for everyone (the token carries `read`), as for any material.
- **Images.** Each is an `image` editor asset of the canvas uploaded at once
  as a note's is (the uploader's plan image cap after compression, listed on
  the uploader's Files page) and charged to whoever uploaded it: the creator,
  or an owner or editor of the workspace on a shared canvas (Epo 2026-11-18,
  `lockEditorAssetScopeTx`). The room's projection names the assets the board
  holds in the material's `canvas_board` block, and the pruner trashes an
  image asset no projection names (60 s grace, purged a day later) and
  restores one named again, at each projection Go takes. Between folds the
  projection names what the last fold's base held and every asset id written
  since, kept to the canvas's own editor assets, pending or ready, in the
  hidden trash or not (Epo 2026-11-26, the projection rides on the fold;
  [plate-editor](frontend/plate-editor.md#the-boards-tools)), so an image
  deleted since the last fold stays named, and charged to its uploader, until
  the projection after the next fold (at 256 KiB or 1,000 rows of log, and at
  every unload), which the room makes once that fold committed; Go takes it at
  the version it projected already too. A store's or a fold's projection
  reaches Go only when its images differ from Go's block. A board update that
  writes one of the
  canvas's assets makes the room project after its next store instead of at
  the idle cadence, so an image deleted and brought back by Undo is served to
  the others again within seconds. The canvas routes list every ready image asset of the canvas, a
  trashed one included (`ownImageAssetIds`, `CanvasImageAssets`). A full
  storage refuses the upload as it refuses any editor asset. An editor keeps
  paying for its images on a canvas it can no longer open until it deletes
  them from Files
  ([authorization](authorization-permissions-lifecycles.md#workspace-canvases)).
- **Board assets.** A canvas takes none (`createMaterialBoard` answers 400
  "a canvas takes no board asset"). Migration 0181 put
  `editor_assets_size_check` back to 256,000 bytes for a `board` asset, a
  quiz's drawn sample answer alone again; 0192 raised it to 409,600, a quiz
  canvas block's board being one too; 0215 made it 537,600 on the board
  JSON's gzipped charge (`fieldlimits.DrawingBoardBytes`, 525 KiB of compact
  JSON, Epo 2026-12-12). A board asset is board JSON in its row, posted to
  `POST /api/materials/{id}/boards` or `POST /api/item-banks/{id}/question-boards`
  (`store.CreateBoardAsset`: the scope's lock, a full material refused, the
  storage gate, the poster pays); no upload is a board.
- The canvas goes with the membership (`dropLeaverCanvasTx`; provisional for
  a shared canvas, see authorization) and with the workspace (cascade), its
  assets and Yjs rows with it.

## Counter model

`user_storage` holds folded `used_bytes` and `reserved_bytes`.

- File and ready-asset inserts/updates/deletes adjust `used_bytes` directly.
- Material size changes append rows to `user_storage_deltas` so frequent
  collaboration projections do not serialize on the counter row.
- Effective used bytes for decisions and reporting are
  `used_bytes + sum(pending deltas)`.

`gateStorageTx` (creations, upload reservations, clones) locks the counter, unfolds pending deltas, checks the owner's
lifecycle `CanEdit` (active or grace), then enforces
`used + reserved + requested <= plan limit`. The limit is the effective plan's,
which is Free once a paid period has lapsed, so a grace account (over the Free
limit by definition) fails this check exactly like an active account at 100%.
Deletions and shrinks do not go through that gate; they adjust
counters/triggers for accounting only.

Reconciliation (`reconcileStorageUserTx`) locks the counter row and the
owner's files, editor assets, materials and pending upload sessions, recounts
used bytes from files, `source_documents.storage_bytes`, ready editor assets
and materials and reserved bytes from pending uploads (`storageRecountSQL`),
and deletes the folded delta rows. Two known gaps, fix deferred: it locks no
`source_documents` row, so a
save committing between its delta read and the recount is counted twice until
the next run; and its `storage_counter_drift` report compares the counter
without the pending deltas, so it reports drift whenever deltas are pending.

Billing's storage bar (`storageBreakdown`, Epo 2026-11-13) recounts the same
rows on every read, in three parts adding up to the used bytes: Files
(uploads with their saved documents, notes, quizzes, sets, assignment copies
and the PDF and file attachments inside them), Images and audio (the image and
audio assets of anything but a canvas) and Canvas (drawn answers, every
`board` asset, canvases with their assets).

Accounting helpers no-op when the owner user row is already gone, because
foreign-key cascades can fire resource delete triggers after the user is
removed.

Error codes: hard plan overflow, or a content edit while the owner is at its
limit → `storage_quota_exceeded` (with used /
reserved / requested / limit and the owner's user id only when the requester is
the charged account, attached by `reportHandlerError` and `failFor` in
`server/internal/httpapi`; members get the code alone); frozen account →
`account_over_quota` (see authorization doc).

## Usage levels

`StorageUsageLevelFor` in `server/internal/store/account_state.go` is the one
place the level is decided, from stored plus reserved bytes against the
current plan limit (the numbers the quota check uses): `full` at 100% or more,
`near_limit` from 95%, `ok` otherwise. `WithStorageUsage` fills it for the
reporting paths only; write gates skip those reads, except the content
admission (`StorageUsage.Full`), which makes what an account pays for
view-only at `full` (see view-only at the limit).

- `GET /api/me` → `account.storageUsage`, with `storageUsedBytes` (used plus
  reserved) and `storageLimitBytes` filled for every account.
- Workspace responses carry no storage level: the workspace status (header
  triangle and entry toast) reads the viewer's own `/me`, since what the viewer
  adds is charged to the viewer. Another payer's full storage shows on its
  items instead (`storageFull`, below).

## Material bytes vs plan quota

Material content size is `octet_length(content::text)` in PostgreSQL — the
same expression the BEFORE trigger writes into `materials.size_bytes` and that
Go uses via `octet_length($1::jsonb::text)`. Go's JSON encoder disables HTML
escaping so direct writes and the collaboration projection share one byte
policy. On material delete, the trigger appends `-OLD.size_bytes` to the
delta ledger so pending growth deltas cannot leave stranded positive usage.

Per-material shape bounds:

- 2 MiB normalized JSON
- 10,000 nodes
- depth **16**

These bounds are independent of plan quota, and they gate **writes only**.

A flashcard set also holds at most 500 cards (`fieldlimits.CardCount`,
`CARD_COUNT_MAX` in the embed catalog; Epo 2026-12-11, "1800 is insane,
lower to 500": before it only the bounds above held a set, about 1,800 full
cards). Blank cards count, as the room holds them. A new set stops at 500: Go's
`FlashcardsDocument` refuses a longer one ("a flashcard set holds at most 500
cards"), which every new set passes through (the chat's and MCP's
`create_material` cards, a note's ```` ```flashcards ```` fence from an agent
or from a paste or import, `POST /api/materials/{id}/embedded`); the set
editor's Add card toasts the same words past it (`addCardIssue`); and a server
writer's edit (an agent's `add_card`, MCP `save_flashcards` with `set_id`, the
content save API) is refused past it unless the set already held more
(`notes::material::check_written`, "501 flashcards over 500"). A stored set
holds up to twice it, 1,000, what two people adding at once may leave (Epo
2026-11-22, "Yes, A everywhere"): Go's `validateFlashcards`, the collaboration
store's `validate_flashcards` and the live room's admission (an update adding
cards counts the set, `items::flashcards::admit_shapes`) refuse more, so a
copy, paste copy or clone takes a set of up to 1,000 cards, and a workspace
clone leaves out one past it as it does any content the current rules
refuse.
`materialdoc.Parse` decodes without applying them; write paths pair
`materialdoc.Metrics` with `DocumentMetrics.LimitError` (`Marshal` does both).
A read never refuses an over-limit document, because content can legitimately
exceed a bound — an operator import, an account allowed to bypass, a bound
lowered after the fact — and returning an empty envelope for it is
indistinguishable from data loss. Reads that genuinely cannot decode answer
422 `material_content_unreadable` instead of substituting `Empty()`.

The Yjs projection (`ProjectMaterialContent`) is the one write that does not
re-check the bounds: the collaboration service already refused every update
that grows an over-limit document, so re-rejecting here would strand
`materials.content` behind the Y.Doc for exactly the documents recovering
towards the limit. The internal projection handler uses
`materialdoc.NewProjection`, which still validates and canonicalizes the
Plate envelope but does not apply the product caps.

The browser applies its own, independent render threshold
(`MATERIAL_RENDER_WARNING` in `src/lib/const.ts`) to decide when opening a
document is worth a warning. It is deliberately not derived from these bounds.

**View-only at the limit.** No save-time storage gate exists for materials
or source checkpoints: growing an existing material or a source's editing
state only updates the ledger. Instead, while an account is at or over its
limit (usage level `full`, grace included), every item it pays for is
view-only for everyone, the rest of the workspace staying editable:

- `assertContentEditableTx` (`server/internal/store/account_state.go`) refuses
  REST content writes (quiz and flashcard content, cards), comments and PDF
  marks with `storage_quota_exceeded`;
- `SourceSession` and material collaboration tokens come back `read`, and
  `CheckSourceAccess` refuses a source edit with the same code;
- material capabilities carry `canEditContent` (edit mode, comments,
  annotations) beside `canEdit`, which keeps renaming, moving, reordering and
  trashing; workspace capabilities no longer narrow for storage;
- the material response, the Office/text source session and a file's links
  carry `storageFull` (`self` when the viewer pays, `payer` otherwise) to
  those who could edit the item (a viewer was never editing, so gets none),
  and the item opens view-only under a strip below its header: "Your storage is full."
  or "Owner of the file has insufficient storage." (`StorageFullBanner`); a
  refusal without numbers (another payer's item) toasts the same words;
- workspace chat drops the agent's create and edit tools when the actor (who
  pays for what the agent creates) is full, and generation is refused with
  `storage_quota_exceeded` (`StorageFullErr`) before any credits are reserved
  or spent.

Enforcement is at admission only, like frozen: the collaboration service's
30 s writer recheck (`RECHECK` in `collaboration-rs/crates/server/src/socket.rs`;
`full_sql` in `collaboration-rs/crates/server/src/access.rs`, mirrored
by `StorageUsage.Full`, both on the material's payer) closes every writer in
the payer's rooms with `room-read-only` once it crosses the limit, and up to
about 30 s of edits admitted before that may save. Nothing pushes the limit
to the rooms (Epo 2026-11-24 kept the recheck over pushing a lock): usage
moves with every save, upload and delete, and the plan limit with the clock.
Those 30 s are bounded by each writer's update allowance (2 MiB and 200
updates a second, an 8 MiB burst; `rate.rs`), the 8 MiB update cap and the
file's own caps (above). The open editor drops to view
mode under the read-only strip and discards its unsaved edits. When the payer
or the actor is `over_quota_frozen` (or the payer is suspended or being
deleted), the same admission points refuse with `account_over_quota` (see the
authorization doc). Every write that changes a material's bytes locks the
payer's account row with the owner's and the actors' in one ordered batch:
the collaboration server's saves and agent edits (`lock_boundary`, which
refuses any deleted, deleting or suspended account in that batch, actors
included, before it locks the material, so it never waits on a row `PurgeUser`
holds), and Go's projection
(`ProjectMaterialContent`) and `UpdateMaterial` (`lockWorkspaceMutationTx`'s
extra accounts), and a source edit or checkpoint save locks and checks the
file's payer the same way (`sourceLockTx`, `sourceEditLockTx`). Ingest and source refresh fence the file's payer beside the
workspace owner and the actor (`_pipeline_source_cancellation`,
`_lock_source_candidate`). Creation and upload
reservations (`gateStorageTx`, `reserveStorageTx`) and the Office publication
net-growth check stay.

## Reservations and clones

Source uploads and editor assets go from the browser straight to the bucket
(Epo 2026-12-02; `src/api/directUpload.ts`, helpers in
`server/internal/httpapi/uploads.go`). Three raw chi routes per target,
outside the OpenAPI spec:

| Call | Source (`/api/workspaces/{id}/sources/uploads`, or `/api/sources/uploads` with no workspace) | Editor asset (`/api/materials/{id}/editor-assets/uploads`) |
| --- | --- | --- |
| Create | `POST …/uploads` with the metadata as JSON (`startSourceUpload`) | `POST …/uploads` (`startEditorAssetUpload`) |
| Complete | `POST …/uploads/{uploadId}/complete` (`finishSourceUpload`) | `POST …/uploads/{uploadId}/complete` (`finishEditorAssetUpload`) |
| Cancel | `DELETE …/uploads/{uploadId}[?reason=removed]` | `DELETE …/uploads/{uploadId}` |

**Create.** The body is metadata alone: capped at 64 KiB (413) and given 10 s
to arrive (408). The gateway runs the metadata's checks (editor access,
bounds, size against the payer's per-file cap, type, parse pages, credit
headroom, a new topic's place) and the reservation's gates in a rolled-back
transaction (`AssertSourceUploadRoom`, `AssertEditorAssetRoom`, a paper's or
hand-in's own check), then the open-upload cap (below), so a refused upload
never waits and sends no bytes. It then takes the upload rate class (below),
reserves storage (`reserveStorageTx` on the uploader's counter, for a source
and an editor asset alike, M16; reserved bytes count toward the gate at once,
so concurrent uploads cannot double-spend the remaining quota) and answers
201 with `{uploadId, url, method: "PUT", headers, expiresAt}`: a presigned PUT
of the upload's pending key `incoming/{uploadId}/blob_<128-bit hex><ext>`,
which signs its `Content-Type` and its declared size as `Content-Length`, so
the bucket refuses a body of another type or size. The link lasts 15 minutes
(the bucket's presign TTL) and the upload one hour (`uploadSessionTTL`; Epo
2026-12-02). SigV4 never signs a `Content-Length` of 0, so an empty file gets
no link (its length would be unbounded): the create writes its empty object
itself and answers `{uploadId}` alone, and the browser goes straight to
complete (`openUploadLink`). `PresignPut` refuses a size of 0; the unsigned
form (`PresignOpenPut`) is left only to the collaboration service's source
refresh, a service-only route. A refused source create counts as a failed
file of its batch at once (Q481); one told to wait does not.

**PUT.** The browser sends the bytes to the link with only the headers it
names (never its session's), by XHR for progress (`putToBucket`). A bucket
refusal reads as `upload_incomplete`.

**Complete.** On a context the browser's leaving cannot cancel, the gateway
first claims the upload (`ClaimUploadCompletion`: `complete_claim` and
`complete_claim_until` on the session, a lease of five bucket bounds, so a
crashed complete's claim lapses), so one complete of an upload runs at a
time: another meanwhile is 409 `upload_completing`, which the browser shows
as still finishing (the panel row's "Still finishing"), not failed, and
cancels nothing; a cancel or the sweeper leaves a claimed upload be. It then
moves the object to its final key (`sources/blob_…`,
`editor-assets/{id}/blob_…`; a copy inside the bucket and a delete, skipped
when an earlier complete already moved it) and checks it there, never at the
pending key: the PUT link can be used again until it lapses, so bytes checked
at the pending key could differ from the bytes moved, while no link can write
the final key. No object at either key is 409 `upload_incomplete`; another
size or type at the final key is 400. It reads back from the final key what
its checks need (Epo 2026-12-02, 1A), hashing it as it reads: a source with
picture checks (Office, image, film) or with source sessions (Office and
text), and every editor-asset image; an audio asset's first 512 bytes for its
signature. A source it read gets `files.source_sha256` (2A: the SHA only of
what complete reads; a PDF or a file of no known kind is hashed by ingest, as
for drive imports), and `source_etag` is the final object's. It then
finalizes in the existing transaction: the file row and its first pipeline
job (reservation → used), or the asset's ready row. Each bucket call
(promote, head, read) is bounded at 60 s and logs one `upload bucket <step>`
line with the upload id, `duration_ms` and `outcome` (ok, error, timeout;
never keys or URLs; Epo 2026-10-21). A complete of an upload already
completed answers its file again. Any refusal or failure releases the
reservation (`ReleaseFailedUpload`, `ReleaseFailedEditorAssetUpload`; every
release, like a finalize, locks the payer's storage row before the upload
row; only
while the failed complete still holds the claim, so it never releases an
upload another complete took over) and queues both keys in
`pending_blob_deletions` with a 24 h grace; the reaper deletes them once
nothing references them, so a complete never deletes inline. A bucket call past its bound answers the generic 500; nothing retries
it. Read-back spools live in the temp directory and the API clears them at
startup (`RemoveUploadSpools`). The upload's parse download is its only
bucket egress besides the read-back.

**Cancel.** When the PUT or the complete fails, or the user removes the file,
the browser cancels its upload (its uploader only): the reservation goes and
both keys are queued at once rather than at the deadline. A source counts as
a failed file of its batch, or as removed with `?reason=removed`
(`CancelUpload`). Cancelling a completed upload changes nothing; one a
complete holds is 409 `upload_completing`. A cancel that got no answer
(offline) is sent once more at the browser's next `online` event, so a dropped
connection does not hold an open-upload place for the hour.

**Abandoned uploads.** The sweeper (`SweepExpiredUploads`) releases a session
past its hour and queues its keys, and the reaper deletes them after the
grace. The bucket's one-day `incoming/` lifecycle rule is required, not a
backstop: a PUT link still valid after its upload completed or was released
writes the pending key again, and no row queues that object; the rule takes
it. Nothing stays in the bucket that no row points at (Epo 2026-12-02).

**Open uploads.** One person holds at most 8 uploads open at once, sources and
editor assets together (Epo 2026-12-02, `store.OpenUploadsPerUser`): pending,
unexpired sessions that are not drive imports. The create checks it before the
class and again under the storage row's lock with the reservation; past it is
429 `too_many_open_uploads`. This replaced the gateway's in-memory line (its 1
GB budget, 256 running and 4 per user, the 2,000 waiting and 20 per user,
Q245, Q307, Q318) and the size-scaled body deadline. The browser keeps clear
of it in normal use: sources upload 3 at a time (`SOURCE_UPLOAD_CONCURRENCY`)
and editor assets 3 at a time through one queue the tab shares
(`uploadEditorAsset`), so a paste of many images waits its turn instead of
failing past 8.

**Upload class.** The create takes the upload rate class itself
(`ratelimit.Limiter.TakeUpload`; observability-metering § rate limits). An
upload past it is told when to send (Q282, amended by Epo 2026-12-02: "wait
until T"): 429 `upload_wait` with `{waitMs}` and a `Retry-After` header,
holding nothing, and the browser sends the create again that long after, plus
up to a second of jitter so rows told the same wait do not all send at once;
the wait is relative because the browser's clock need not match the server's
(one running ahead would otherwise resend at once, again and again). The
transfer panel shows the row as "Waiting to upload". A class Redis cannot count refuses (503
`rate_limit_unavailable`). Imports keep their 429. The browser never retries an
upload itself.

**Client id.** A source create carries `clientUploadId`, the SHA-256 of its
destination (a workspace and its topic, a paper attempt or a hand-in) and the
picked file's name, size and last-modified time (Epo 2026-12-02, 6A;
`sourceClientUploadId`; the topic is read as part of the destination, the
"same place"). Adding the same file to the same place again after a lost
answer finds the first upload (`ReuseClientUpload`): one still pending answers
its upload again with a fresh link; one completed within 24 h whose file is
live, untrashed and still in that workspace and topic answers 200 `{file}` and
sends nothing. Either moves to the batch it was added to again, the batch it
leaves counting it as removed, never failed (its row may still be uploading
it, when the same file is dropped twice at once). A create that loses the
race for the id to another create of the same file is answered as that
reuse. The id named for
another destination (topic names compared ignoring case, as a topic is found)
is 409 `upload_client_conflict`; anything else, a file moved elsewhere
included, frees the id for a new upload. One live id per uploader (migration
0208, which also adds the complete's claim columns). The reuse takes the workspace's key before the session, as a create
and a complete take the workspace first, since a batch it settles may notify.
Editor assets carry none.

The transfer panel's rows each have a remove button that cancels the file
(Epo 2026-10-22, `removeSourceTransfer`), labelled "Remove" while the file
waits, uploads or imports and "Hide" once it is finished, failed or in the
background. A removed file counts as removed in its batch. A file not yet
sent, or waiting until it may be, is never sent and counts at once as removed
with `POST /api/workspaces/{id}/sources/batches/{batchId}/removed` (`{source,
total}`, upload rate class, an editor of the workspace only; it opens the
batch when none of its files has reached the server, a batch id held by
another submission is a 409, and a removal that would take the batch past its
total is ignored). A create is never aborted: a file removed while its create
is out is cancelled as removed once it answers, so it is counted once. An
importing file's removal aborts its import request; it counts as removed when
the server holds nothing of it (not yet requested, or waiting to retry after a
408, 429 or 5xx), and is otherwise left to the server, which counts the import
(an import already queued keeps going). So the batch's notification no longer
waits for the idle sweep (`SourceBatchIdle`, 1 h), and it reports removed
files as removed; a batch whose every file was removed closes without one.

A drive import keeps its own completion (`internalCompleteSourceImport`): the
import worker writes an `incoming/` object, and the gateway checks its size and
type by HEAD (a missing type is a mismatch: the worker writes it), promotes it
to its `sources/` key, and, for a file with source sessions (DOCX, XLSX, PPTX
and text), reads it back once and records its SHA-256 in the finalize
transaction. The gateway hashes the stored bytes itself: Backblaze documents no
checksum header on PutObject that the bucket would verify, and the
collaboration server checks every original it loads against this SHA. Bytes
read back at another size than the HEAD reported refuse the completion (409;
the upload stays pending). Ingest still hashes its own download and writes the
same value (its cache key, and the SHA of files uploaded before this); the
first save no longer writes the file's SHA.
Expiry marks the session expired and releases the reservation in the same
transaction before best-effort blob cleanup (cleanup details in the
authorization doc).

A legacy Office conversion replaces a file's bytes without an upload session
(`PrepareLegacyConvert`, `CompleteLegacyConvert`;
[agentic-retrieval.md](agentic-retrieval.md#legacy-office-conversion)). The
upload is reserved and charged at its uploaded size like any upload, and
nothing is reserved for the converted size. At the handoff, under the payer's
storage lock, the payer's per-file cap applies to the converted size under the
new name (`limits.FileBytes`, refused as `file_too_large`) and only growth
takes `gateStorageTx` (the converted size minus the uploaded one, when
positive, refused as `storage_quota_exceeded`; a frozen payer is refused as
full). A converted file that is no larger passes no gate. Both checks run in
the fence before the bucket is touched and again in the swap's transaction.
The swap is one update of the file row, so the existing files triggers book
the size difference on the payer's counter and queue the uploaded blob for
the reaper. The gateway names the fresh `sources/blob_…` key before it
promotes the object and queues that key for the reaper first, with the
24-hour upload grace: the file taking the key as its blob cancels that
deletion, and a handoff that fails after the promotion leaves the object to
the reaper. The gateway hashes the promoted object, the bytes that become the
file, and takes it only with the ZIP signature and the SHA-256 the worker
named; one it refuses stays queued. The coordinator's hand-over object is under
`incoming/legacy-convert/`: promotion removes it, and one the gateway never
took goes with the bucket's one-day `incoming/` rule. A refused handoff
changes nothing, so the file keeps its uploaded bytes and their charge.

A collaborative source is charged its source bytes (`files.size_bytes`) plus
the generated `source_documents.storage_bytes` (migration 0075, which added
the unfolded update rows to 0054's rule): its serialized pending effects (an
empty list costs nothing, so opening a file charges only its source), plus its
stored editing state and unfolded rows (`log_bytes`) beyond what the file's
bytes already hold (migration 0043 dropped the stored baseline; it derives from
the base). Below, "state" means the stored state plus `log_bytes`; a fold
moves bytes from the rows into the state. The effects caches are not charged
(Q415, Q423, migration 0123): `source_documents.effects_cache` (an Office
file's read effects) is outside `storage_bytes`, and `materials.effects_cache`
(a note's changes) outside `size_bytes`. Each holds one read's trimmed effects
for one version and is cleared when that version moves. Text pending effects
stay charged, but are trimmed line runs since Q416, and a run worth more than
a read's cap (16,000 tokens) is a placeholder without text since Q435, so
far-apart edits in a large file, one long line included, no longer charge
twice its size.
Edits a publication captured are charged once, in the file:

- An Office state is charged as stored: the change over seed(base) that the
  service stores for every Office state, including one a publication rebased
  onto seed(export) (a one-edit DOCX or PPTX row is under 1 KB).
- While a deferred publication waits for its rebuild (`rebuild_pending`), the
  file is the published capture, and the state still holds that capture over
  seed(old base) plus the edits saved since. The state is charged only beyond
  the capture (`max(0, state - published_state)`, both changes over the same
  seed); a refused rebuild keeps that charge, and a republication measures it
  against its own capture. The rebuild's state, a change over seed(published),
  is charged as stored again, and the trigger books the difference.
- A text state keeps its lineage across publications and is stored whole, so
  it is charged its growth beyond `seed_bytes` (`max(0, state - seed_bytes)`).
  The first save records the seed's size, and each text publication adds the
  change in the file's size: the published text is in the file's bytes now,
  and Yjs stores text as its UTF-8 bytes. What stays charged is Yjs history
  (deleted structs and item metadata; source states are never compacted, and
  a room's state cap bounds them: its seed plus the 2 MiB text cap less the
  base file) and edits after the capture. Migration
  0054 gave every existing text state the seed size of its file (seed(text) is
  the text plus 15–18 bytes). `seed_bytes` is recorded for text only (a CHECK
  keeps it 0 for Office rows).

A NULL state is the seed and costs nothing: a save with nothing changed stores
nothing, so opening and saving leaves the state NULL, and a publication without
later edits returns the state to NULL. A refresh candidate, its export, the old
base and the published capture's own copy (`published_state`) are uncharged
while transient: admission does not gate on them, and publication gates the net
change of the file's bytes and its source row. Before a parse is paid for,
finalize refuses (except for system jobs) what publication would certainly
refuse: the new bytes minus the old, plus a source row with no state or
effects, minus the current row, all on the file's payer. The plan file limit
does not refuse a publication (Epo 2026-10-19): an export over it publishes,
up to the 100 MiB source ceiling, and the file freezes at its size limit (no
growth budget; [office-files.md](frontend/office-files.md)). Such a file is
still past the cap a clone checks, so a clone refuses it (`file_too_large`).
Reconciliation sums the same columns. A checkpoint is not gated on quota
(edits are admitted by the room, see view-only at the limit); finalize and
publication run under source/workspace/account locks and gate the net growth.
Negative changes remain negative ledger deltas.

Maintenance-window publications (`paid_by='system'`, see the
[deployment runbook](deployment-runbook.md#office-maintenance-window)) skip the
storage gates at finalize and publication, so an over-quota owner's saved edits
still publish; the resulting deltas still land in the owner's ledger. An
export-only publication replaces `files.size_bytes` with the export's size,
returns the state to NULL (seed(export); through the handoff, a later save's
state rebased onto the export instead) and drops the index; the automatic
export of a store-only file is gated at finalize and publication, like a
refresh. A window's reset drops the states of the reset formats and keeps no
copy.

A candidate retains old A and exported B temporarily. Successful Office handoff
rebases the latest saved state onto seed(B), clears Undo/Redo and releases A.
The state keeps no package parts of A: a later edit that needs content B
dropped fails the publication instead. Text retains its existing editing
lineage. Shared caption payloads are platform
artifacts referenced by containing resources; published clones attach their
own references and exclude unpublished captions. A failed candidate cannot remove
the currently published source/index.

Editor assets upload through the material that uses them
(`/api/materials/{id}/editor-assets/uploads`, any editor of the material).
Every asset names that material (`editor_assets.material_id`). A workspace
material's asset also names the workspace. Every asset is charged to its
uploader (Epo 2026-10-24, M16), who alone completes its reservation. Every
editor image (note, quiz, flashcard set, and a pasted copy through the
children pass) is capped by the uploader's plan image cap, checked before any
bytes are reserved; the material response carries the reader's as
`imageMaxBytes`. The browser
compresses every image first (`src/lib/fitImage.ts`, called from
`uploadEditorAsset`; [Image compression and checks](#image-compression-and-checks)),
and the gateway reads its header. An image inserted into a DOCX or PPTX file takes the
same cap from the plan of the file's payer (its uploader): the
Office edit session (`GET /api/files/{id}/source-session`, Office formats)
carries it as `imageMaxBytes`, the edit `load` hands it to the Office runtime,
and the editors' `prepareImage` hook fits the picked file before its bytes
reach the document (`fitImage` with `office`, Epo 2026-10-13). Older Word,
PowerPoint, LibreOffice and Google Docs imports open only PNG, JPEG and GIF
inside DOCX/PPTX, so every other type (WebP, AVIF, BMP, …) is re-encoded
whatever its size. A refused image leaves the document as it was and Capy
shows the "image too large" notice (the runtime's `image-too-large` notice);
one no decoder reads (SVG, or a file the lazy HEIC, TIFF and JPEG 2000
decoders reject) is refused the same way with "This image type can't be
inserted." (`image-type`).
DOCX picture watermarks take the same path. The collaboration server checks
each picture an edit adds (Server checks below).
A note's audio is capped by the uploader's per-file cap (10 MiB Free, 30 MiB
Pro) at the reservation. The browser checks it first against the material's
`audioMaxBytes` (Epo 2026-10-22): a file over it opens no upload and its
placeholder shows "The selected file is larger than N MB."; an image still
over `imageMaxBytes` after shrinking is refused the same way. Notes hold no other
asset: the purposes are `image` and `audio` (Epo 2026-10-15; the table's
`purpose` check still lists the old `pdf` and `file`, unused).
Quizzes and flashcard sets edit live (Epo
2026-10-10, D6): a picked image is shrunk and uploads at once, and the block
or card takes its asset id (`quizImageUpload` in
`src/features/quizzes/QuizForm.tsx`, `src/features/flashcards/CardDialog.tsx`;
a card face's picture is `image` (front) or `backImage` (back) `{assetId}` on its
`flashcard` node, and a face holds a picture or a film, never both (Epo
2026-12-18): a film, `film` or `backFilm` `{fileId}`, only links a film file,
charged as that file is); an image the
user abandons is trashed, hidden, by the next projection, as below. Bank figures have a flat 4 MiB
cap ([question-bank.md](question-bank.md)). Every material content
write (the PATCH and the collaboration projection behind live editing, agent
and bank-copy edits) trashes, in its transaction, the material's `ready`
assets the new content no longer references and that completed more than 60
seconds ago, and restores trashed ones it references again
(`pruneMaterialAssetsTx`). A trashed asset (`editor_assets.trashed_at`) stays
charged and keeps its object; the trash sweep deletes it a day later
(`PurgeTrashedEditorAssets`, from `runTrashSweep`), one row per transaction
under the payer's storage lock, so the row triggers release the bytes then.
The minute covers a shared note: the image node's asset id reaches the server
a moment after the upload completes, and a collaborator's save in that window
must not trash it; an image removed within the minute goes at a later save.
The same save trashes an interrupted flow's leftovers: an upload or paste copy
whose node never landed (the tab closed), including quiz and flashcard
images whose question or card never reached the live room. Embedded quiz and flashcard rows follow
the same rule (trashed for a day, see
[authorization-permissions-lifecycles.md](authorization-permissions-lifecycles.md)).
Pending reservations are left to the upload expiry. Purging the material
deletes the rest through the `material_id` cascade, including leftovers of a
material never saved again. Both reach their stable `editor-assets/{id}/…`
key only by the complete's copy inside the bucket, as above; a presigned PUT
names only its upload's `incoming/` key, so no link exists that could
overwrite a ready object. If creating the durable DB row fails
after a source object was written, handlers delete the orphan object.

A library figure the chat agent places in a note is stored by the gateway as
the same kind of asset (`server/internal/httpapi/agent_figures.go`,
[agentic-retrieval.md](agentic-retrieval.md)): the retrieval service sends the
rendered JPEG with the write, Go checks it against the chatting actor's plan
image cap (the actor pays for it, M16),
writes the object and inserts a `ready` row named for the note in one
transaction that gates its bytes with `gateStorageTx` (the note's creating
transaction, or one before an edit's blocks are sent). The bytes are known
before the transaction, so there is no reservation; an object whose row was
never inserted is deleted by the handler, and a refused edit's unreferenced
figures are trashed at once. From then on the 60-second rule, pruning, trash
and clones treat it like an upload. A Make a quiz run's figures, crops of the
paper's pages, are stored the same way: the done event carries the JPEGs, Go
checks each against the starter's plan image cap, writes it to
`editor-assets/{id}/…` (ids from the run id, `store.ChatAssetID`) and inserts
it with the quiz in the quiz's creating transaction (`CreateMaterialDraft`
with `Assets`), charged to the starter (M16). A quiz whose figures go over the
starter's quota is saved as the quiz alone, its figures named in the
report's `figuresLeftOut` (Epo 2026-11-04); only a quiz that does not fit by
itself fails the run as `storage_full`.

An image another note's or quiz's id brings into a material (a paste, undo,
cut and paste, replayed draft, AI edit) is made the material's own by the
collaboration service's children pass, through
`POST /internal/collaboration/materials/{id}/children` (service secret, the
writer as `actorUserId`, at most 50 asset ids and 20 quiz blocks a call; see
[authorization-permissions-lifecycles.md](authorization-permissions-lifecycles.md)).
Per asset: the same id when it already belongs to the material (restored when
trashed), a new ready row when the source is ready and readable by the writer
(the resolve rule; a trashed source too), and "" otherwise (purged,
unreadable, pending, unknown), which drops the node. A copy shares the stored
object under blob refcounting, is charged to the writer who pasted it, like
an upload (M16), and counts as just completed, so the 60-second rule keeps it
until the repointed node is saved. Copies over the writer's quota are all
left out and
the answer says `storageRefused`; restores still land. One past their plan's
cap for a picture or clip is left out alone and named (`droppedAssets`; Epo
2026-12-23). A pasted film the writer manages stays linked and costs nothing
(Epo 2026-12-24); another becomes a file of the note's place, charged to
the writer in full under the same gate and the workspace's file count
(`AdoptFilms`, at most 50 `filmIds` a call; [films](films.md#copies-and-pastes)). One transaction locks
the target scope, share-locks the source rows, locks their blob paths in order
and gates the quota (`AdoptEditorAssets`).

Workspace clones snapshot the source, gate the total file + saved edit state +
material + ready editor-asset payload against the **cloner's** quota, copy ready asset rows
with new logical IDs (rewriting embedded references; each asset names the
clone of its material, and a trashed material's assets are left out), and reuse physical blob
paths under reference counting. `ready` source files are copied, and partial
ones (`failed` with a served index, parts design Q2) under the same gates;
pending, processing, and other failed files are omitted. A file past the cloner's per-file
cap (`Limits.FileBytes`, the upload cap: the plan's, or a text file's flat cap) is left out of
the copy and counted in the answer's `skippedMaterials`, as is a material
whose stored content the current rules refuse or that is over the material
size caps (Epo 2026-10-20); the clone's other limits still refuse it whole. Material nodes (and quiz image blocks; a card keeps its text and loses only that face's picture) referring to a pending,
failed, missing, or otherwise uncopied editor asset are removed from the cloned
document instead of retaining an unrenderable source id. The material's
current content and cloned logical assets are the storage-accounted payload.
Before writing cloned rows, the transaction locks every copied source and
saved-edit base (`source_documents.base_blob_path`, a counted reference of its
own), and ready editor-asset blob refcount in stable path order. The
last source reference therefore cannot queue and reap a physical object until
the clone commits. A path deleted after the repeatable-read snapshot causes a
transaction retry instead of a clone that points at missing bytes.

A single file or material clone lands in a workspace the cloner edits (a
material also standalone, private). The **payer** is the cloner, wherever the
copy lands (`files.user_id`, `source_documents.user_id`,
`materials.owner_user_id` and `editor_assets.user_id`); the quota gate runs on the payer
with the copy's bytes (a file's size plus its saved edit state; a material's
content, its embedded rows and its copied assets), and a file copy also passes
the destination's file-count gate and the payer's per-file cap, as an
upload into that workspace does (`FileTooLargeError`, 400 `file_too_large`
with `maxBytes` and `text`; the dialog shows the upload's size message). A copy queued
for ingest on an embedding-pin mismatch stays `pending` and charged: file
bytes are charged whatever the file's status. A material clone copies only ready editor
assets referenced by the current SQL projection, gives each asset a fresh
logical ID owned by the copy of the material whose content uses it (a note's
embedded quiz keeps its own images), and rewrites the document. Physical object
paths remain shared through blob refcounting. Source workspace asset IDs never
survive in the copy. A cloned file's saved edits travel as a new
`source_documents` row (epoch 1, same base, state and pending effects) whose
generated `storage_bytes` charges the payer like the source's charged its
own. A note, set or quiz clone also copies each film it links that the cloner
can play, does not manage (theirs stay linked, Epo 2026-12-24) and that is not
in the destination already ([films](films.md#copies-and-pastes)): a file row on the
film's stored object, its blob path locked with the assets', charged to the
cloner in the same gate (its bytes and its thumbnail's), counted toward the
destination workspace's file total only, never an upload's batch cap (Epo
2026-12-22, FC-L1, "Workspace total only"; `gateWorkspaceFileTotalTx`). A film
past the payer's per-file cap is left out and named (Epo 2026-12-23, "One rule
everywhere"), as is a picture or clip past its own, and one left out costs
nothing. The films are gated after the clone's rows and pictures are charged. A
workspace clone goes on without films from elsewhere that do not fit. A file's lineage (`files.copied_from`) keeps its
nearest 32 ancestors, so a chain of clones stores no more per row.
Contended clones poll the per-source advisory hierarchy without retaining a
pool connection while they wait, then take the repeatable-read snapshot once
the locks are held; a clone burst therefore cannot starve unrelated database
work. Workspace operations take the workspace fence before material fences.
Public deletion takes the same source fence before account, workspace, or
storage rows. Until migration 0211 a before-delete trigger also took it for
direct SQL and cascades, only to clean up a clone counter after earlier
clones; Explore stopped ordering by clones and the counters went with it.

## Image compression and checks

Every image Capy stores passes one compressor first (Epo 2026-10-20, Q285,
Q286): a note, quiz, flashcard or bank image, a picture inserted in the Word or
PowerPoint editor, every picture inside an uploaded DOCX, PPTX or XLSX, and an
image file uploaded as a source. The browser runs `src/lib/fitImage.ts` (note,
quiz, flashcard and bank images in a worker of their own,
`src/lib/fitImageOffThread.ts`, Q348); the import worker applies the same
rules to imported files (`pipeline/pipeline/ingest/images.py`, inside the
decoder sandbox). Both are tested against the shared fixtures and expected
results in `e2e/fixtures/files/images/manifest.json`. Servers keep only the
formats they can measure (Q344) and check every image they store by its
header (Server checks below).

- The long side is resized within 2,400 px (`IMAGE_MAX_SIDE`, generated from
  the gateway's `imagecheck.MaxSide`) and encoded at quality 0.85. An editor
  image becomes WebP (JPEG, or PNG when transparent, where the browser has no
  WebP encoder); the stored file takes the new extension while the image keeps
  the name the user picked as its alt text (Q371, `uploadEditorAsset`). A picture for an Office file becomes JPEG when it is a photo
  and PNG when it is transparent or a flat graphic (opaque, at most 256
  colours on a nearest-neighbour sample at the output size), never WebP.
- The original is kept when it needs no resize (both sides compared), fits
  the image cap, is a type its target takes (PNG, JPEG or GIF in an Office
  file; PNG, JPEG, WebP or GIF by its bytes, whatever its name, as an editor
  image or bank figure) and the encode is not smaller.
- No image is stored as AVIF (Epo 2026-11-23): the gateway's Go decoders read
  PNG, JPEG, GIF and WebP only, and question images go to the AI grader, which
  takes PNG, JPEG or WebP. A person may still pick, paste or drop an AVIF
  (`IMAGE_ACCEPT` and `PICKED_IMAGE_EXTENSIONS` in `src/lib/fitImage.ts` offer
  it); every editor image and bank figure path ends in `fitImage` (through
  `uploadEditorAsset`, `uploadBankAsset` or an answer board's `shrink`), which
  re-encodes it as WebP (JPEG or PNG without a WebP encoder) whatever its
  size. That covers notes (picked, dropped, pasted files, pasted or imported
  URL images, `.docx` pictures), quiz and flashcard images, drawn sample
  answers, the workspace canvas and answer boards, and bank figures; an Office
  editor's `prepareImage` re-encodes it as JPEG or PNG. The editor-asset
  reservation and `imagecheck.CheckEditorImage` refuse AVIF, so a path that
  missed the browser step fails instead of storing one.
- A result over the cap is shrunk further: a lossy one at 2,000 px with the
  quality falling from 0.85 to 0.4 (an opaque PNG turns into JPEG), a
  transparent PNG at 2,000, 1,400 then 1,000 px. When nothing fits, the image
  is refused ("image too large").
- An animated GIF is kept within 2,400 px and the cap and refused past either,
  since a canvas keeps one frame (Q331).
- An image file uploaded as a source is limited by area instead (Epo
  2026-10-24): a PNG, JPEG, GIF or WebP within 5 megapixels
  (`SOURCE_IMAGE_MAX_PIXELS`) is kept as it is, judged by its bytes; any other
  format (HEIC/HEIF, TIFF, JPEG 2000, BMP...) is re-saved with the Office
  format rules even when small (Q344), and a larger image is resized to fit 5
  megapixels (rounding down) with the same rules, so a PNG photo is stored as
  `<stem>.jpg`. An animated GIF past 5 megapixels is refused with the
  megapixel message. The per-file source cap applies to the result.
- An image no decoder reads is refused before upload (Q333), after the lazy
  decoders below.
- A picked SVG image (a source, or a note, quiz, flashcard or bank image) is
  drawn as a PNG on the page first (Q364, `src/lib/svgImage.ts`), since a
  worker has no image element and `createImageBitmap` refuses an SVG: an
  `<img>` from a blob URL (where an SVG runs no script and loads nothing
  external) onto a canvas, at its own size within 2,400 px when its root
  names a width and a height, else at 2,400 px on the long side with its
  viewBox's ratio (finite numbers only). Only heads are read on the page: 4
  KiB for the detection, up to 64 KiB for the root tag's size attributes. The name takes `.png` and the compressor keeps it
  PNG (`png`: lossless, shrunk at 2,000, 1,400 and 1,000 px past the cap, a
  source resized within 5 megapixels as PNG), so servers receive no SVG
  image. One that does not load, that nothing sizes, or that cannot be drawn
  or encoded (a tainted canvas) is refused as unreadable. An Office file's
  SVG picture is still dropped with its PNG copy kept, and an SVG imported
  from a provider stays refused.

The image cap counts the compressed bytes.

**Uploaded Office files.** Before a DOCX, PPTX or XLSX upload, a worker
(`src/features/workspace/sourceCompress.worker.ts` running
`src/lib/officeImages.ts`) unzips the package (at most 4,096 entries and
256 MiB expanded), compresses every raster picture with the Office rules and
the uploader's image cap, and zips it again; the transfer row reads
"Preparing images…". A pick over 256 MB is refused in the add dialog before
any of this (Q345). A picture whose format changes is renamed (`image1.png` to
`image1.jpeg`, with a numeric suffix on a clash), and its relationship targets
and `[Content_Types].xml` entries follow. Only the compressed file is sent,
stored, charged and downloaded (Q267), and only when it is within the per-file
cap, else the transfer row refuses it (Q345). PDFs stay as uploaded.

The picture parts are the targets of image and HD Photo relationships and the
`word/`, `ppt/` and `xl/media/` parts no other relationship targets (audio and
video stay). Pictures nothing can show are removed with what shows them (Epo
2026-10-24, Q337): EMF and WMF, SVG, HD Photo (`.wdp`), PICT, EPS and any
other format the compressor does not try (it tries PNG, JPEG, GIF, BMP, TIFF
and WebP), and a picture it cannot decode. What goes is, in DOCX, the
`w:drawing`, `w:pict` or `w:object` (with its OLE part); in PPTX the `p:pic`,
the OLE `p:graphicFrame` or a slide background's `p:bg`; in XLSX the drawing
anchor and the sheet's `oleObject`; in a chart or SmartArt part the
`a:blipFill`; a markup-compatibility wrapper around one goes whole. An SVG or
HD Photo beside a picture's own blip (`asvg:svgBlip`, `a14:imgLayer`) goes
with only its `a:ext`, the PNG or JPEG staying and the removal uncounted. EMF
and WMF parts nothing refers to, and document thumbnails in those formats
(`docProps/thumbnail.emf` with its package relationship, Q348), go too,
uncounted. An SVG part outside the picture parts (found by name or root
element) goes as well, uncounted (what shows one is counted). Then every
relationship nothing refers to any more goes, and the parts nothing targets. The count (a fallback copy is not counted twice)
reaches a warning toast after the upload: "N pictures Capy can't show were
removed".

**Imported files.** An import whose original file is over the per-file cap is
refused before the import host downloads or compresses it (the import request
and the download are bounded by it). The import worker compresses an imported
Office file the same way, one sandboxed call per picture with a 10 s CPU limit
and a 20 s wall-clock deadline (the ingest host's parsers share its cores)
inside the 768 MiB sandbox (Q347, `decode.py` mode `picture`); a picture past
its limit, or one Pillow cannot decode, is removed and counted like any other.
The pictures stop at the import job's time limit (`CAPY_IMPORT_JOB_TIMEOUT`,
10 min, less 30 s for the picture in flight, `IMPORT_PICTURE_MARGIN_S`),
checked before and after each picture, before each part's removals, every
65,536 tokens within them (review r6 N2) and before repacking, since the job timeout cannot stop the thread they run in,
so the upload keeps the margin; an import
past it fails without a retry (`import_too_slow`, "This file took too long
to process.", Q363). The worker refuses to start with a timeout within the
margin. A package whose relationships part declares more than 4 MiB is left
unread by the compressor (before any part is inflated) and refused by the
check (Q367).
The completion carries the count (`source_import_jobs.removed_pictures`, read
back as `removedPictures`), which shows the same toast; a completion that only
resumes an earlier attempt's upload names none and keeps the first count
(S10). An imported image source that is not a PNG, JPEG, GIF or WebP, or is
over 5 megapixels, is re-saved the same way and stored as `<stem>.jpg` or
`<stem>.png`: what Pillow reads directly, and HEIC/HEIF through libheif's
decode-only `heif-dec` from the image's Debian packages (`libheif-examples`
and `libheif-plugin-libde265`, LGPL-3.0, no x265 encoder; Q353), run in the
same sandbox with the same limits, which converts a 12 MP iPhone photo to
JPEG in about 0.4 s. The image build converts the shared HEIC fixture with
`heif-dec`, so a packaging slip fails the build. One that still does not
decode is refused with `image_unreadable`.

**Converted legacy Office files.** The browser sends a `.doc`, `.xls` or
`.ppt` as picked (`sourceCompression` reads OOXML only), so the dialog's
per-file cap applies to the picked size. Once the file is converted
([agentic-retrieval.md](agentic-retrieval.md#legacy-office-conversion)) the
parse coordinator applies the imported-file rule above to the converted bytes
(`import_stage.office_pictures`) with the payer's image cap, which the job
carries as `imageMaxBytes`. The pictures stop at the parse job's time limit
(`CAPY_PARSE_JOB_TIMEOUT`, 1,500 s) less the same 30 s and a further 150 s
kept for the hand-over; running out of time or failing the header check fails
the file for good. The step runs inside the parse coordinator's memory
limit, which stays as it is; the measurement is in the
[report](../bench/parsers/reports/2026-11-11-legacy-office-conversion.md)
and the limit in [deployment-runbook.md](deployment-runbook.md) §7.2.
The count of removed pictures stays on the conversion job's payload
(`removedPictures`) and shows no toast.

**Image files the browser cannot decode.** HEIC/HEIF, TIFF and JPEG 2000 go
through decoders loaded only when such a file is picked (Q294, Q333,
`src/lib/decodeImage.ts`): libheif-js for HEIC/HEIF (LGPL-3.0, loaded at
runtime as its own unmodified module, never bundled; the site serves its
licence texts at `/licenses/libheif-js.txt`), utif2 for TIFF (CCITT and
PackBits included) and pdf.js's OpenJPEG decoder for JPEG 2000. A file they
cannot decode is refused before upload, suggesting JPEG or PNG.

**Server checks.** The gateway reads only image headers, a JPEG's markers and
an Office file's zip directory and part heads
(`server/internal/imagecheck`, wired in
`server/internal/httpapi/image_checks.go`, `editor_assets.go`, the agent's
figures in `agent_figures.go`, chat decks in `internal_files.go` and bank
figures in `server/internal/bank/assets.go`, Q348); the import worker runs the
same check before storing (`pipeline/pipeline/ingest/image_check.py`). A
refusal is final: a 400 whose first error is the code below, shown in the
transfer row, with no retry.

Both checks hold an Office file to one layout on which every zip reader
(Go's for the gateway, CPython's for the worker, the zip crate's for the
collaboration server) picks the same end record and central directory, so
none reads parts the checks did not:

- local entries from byte 0, each followed directly by the next (after its
  data descriptor, if any), the central directory right after the last, and
  the end record (or its ZIP64 record) right after that, with the entry
  count it names;
- the end record is the only end record signature in the file's last 64 KiB
  and 26 bytes (where the zip crate looks, falling back to earlier ones; Go
  and CPython take the last), and its comment ends the file, so no nested or
  trailing archive offers another;
- a ZIP64 locator precedes the end record exactly when one of its fields is
  maxed out (0xffff entries, or a 0xffffffff size or offset), since the zip
  crate follows ZIP64 only then, Go also for a 65,535-byte directory and
  CPython whenever a locator is there; the ZIP64 record sits right before its
  locator with no extensible data, where Go and CPython both read it.

The entry cap is read from the end record before the directory loads. An entry counts as a folder only when its name ends in `/`,
never by its attributes, and every part, `.rels` included, is classified by
its bytes. An SVG root is looked for in a part's first 4 KiB, past an XML
declaration, comments and a doctype (with one internal subset, as Illustrator
writes; a bracket inside a quoted literal counts for nothing, review r6 N1); a comment ends at its first `-->`, so the match takes linear time in
the worker and the browser (Go's RE2 is linear anyway; review r4 B2, S2).
The compressors' XML tokenizers (`images.py`, `officeImages.ts`) end a tag,
relationship or extension list at the next `<` and a comment, CDATA or
declaration at the end of the text, so unclosed markup is scanned once, and
`[Content_Types].xml` is rewritten in one pass, not a search per part
(review r5 X1). The open elements a reference's container is picked from are
kept as a part is read (each kind's indices, searched by bisection), each
relationships part is rewritten once for its removals and renames, and the
parts nothing targets any more are worked out once, not per removed part; a
renamed picture's new name (`<stem>.jpeg`, then `<stem>-1.jpeg`, ...) is
tried from where the last picture sharing that name stopped (review r5
follow-up). A `[Content_Types].xml` with a namespace prefix (ElementTree's
`<ns0:Types>`) is rewritten with that prefix (review r6 N3).

| Upload or import | Refused when                                                                                                                                      | Code                                                                                         |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Editor image     | not PNG, JPEG, WebP or GIF by its bytes (an AVIF too, which the browser re-encodes), its header gives no size, a JPEG of over 24 passes, or over 2,400 px on either side | `image_unreadable`, `image_too_large`                                                        |
| Office file      | not a zip, over 4,096 entries, not one contiguous archive (above), a relationships part over 4 MiB by its declared size (Q367), a part that does not read, or past 256 MiB inflated in all | `office_unreadable`                                                                          |
| Office file      | an EMF or WMF part (by name or signature); an SVG part; a picture part that is not PNG, JPEG or GIF by its bytes, or whose header gives no size   | `office_vector_image`, `office_image_unsupported`                                            |
| Office file      | any part whose bytes are WebP, AVIF, HEIF, BMP, TIFF, ICO or CUR, JPEG XR or JPEG 2000                                                            | `office_image_unsupported`                                                                   |
| Office file      | a PNG, JPEG or GIF part over the image cap (counted as it inflates) or 2,400 px                                                                    | `office_image_too_large`                                                                     |
| Image source     | not PNG, JPEG, GIF or WebP by its bytes, its header gives no size, or a JPEG of over 24 passes; over 5 megapixels                                 | `image_unreadable`, `source_image_too_large`                                                 |

A JPEG holds at most 24 passes (scans; `imagecheck.MaxPasses`, Epo
2026-12-28): a plain one has 1, and Pillow writes 10 for a progressive colour
picture and 18 for CMYK. Both checks count them marker by marker up to the
end marker, skipping each segment by its length, so a thumbnail in the
metadata is not counted. A drawing's picture and the pictures pasted on it
are held to it too (`DecodableSize`), and the gateway checks an image again
before it decodes one (`assetthumb.Open`, at most two at once in the
process). Office pictures are not counted: the gateway decodes none.

A GIF's size is its logical screen widened to its first frame. A JPEG's size
comes from a baseline, extended or progressive frame (SOF0 to SOF2, what Go
reads); any other frame gives no size, in both checks, and before the frame
both read only DHT, DQT, DRI, APPn and COM segments, restart markers and a
stuffed 0x00, refusing any other marker. The editor
image's byte cap stays the reservation's check; a bank figure keeps its flat
4 MiB cap. The collaboration server refuses a Word or PowerPoint edit that
adds a picture that is not a PNG, JPEG or GIF, is over the plan image cap
(the largest `plan_limits.image_max_bytes`, read with the room's load) or
2,400 px, read from the decoded bytes of the picture's data URL or from
`pendingMedia` (`collaboration-rs/crates/sources/src/pictures.rs`, Q287,
Q344, Q348). A string counts as a picture's data URL only when it names an
image type or base64 data, so text such as alt text starting with "Data:"
passes; pictures the room already holds pass.

**File names.** Upload, import and rename refuse a name with control
characters, bidi override or isolate characters (U+202A to U+202E, U+2066 to
U+2069, as Q313 for comments) or a path separator, and one past 120
characters (`fieldlimits.ValidFileName`, Q346); the 120-character bound and
the trimmed empty-name check existed on all three before. A rename that
changes the file's extension is refused (`file_extension_changed`), since the
extension names the file's kind and the checks its upload passed. Upload and
rename answer 422 `invalid_name`; an import is rejected with `invalid_name`.
Both copies name the 120-character limit. A file the agent stores (a chat
deck, `internal_files.go`) takes the same rule and is refused with 400
`invalid_input`.

## Yjs storage growth

`gc: true` does not bound Yjs history: deleted structs and related metadata
remain in `material_yjs_documents.state` and its update log
(`material_yjs_updates`, one row per store, folded into the state when the room
unloads or the log passes `max(256 KiB, state bytes)` or 1,000 rows; the
document row keeps `log_bytes` and `log_rows`). Source documents keep the same
log in `source_document_updates`, charged in `storage_bytes` with the state
(migration 0075). A source save appends its row through the checkpoint
compare-and-swap; a moved checkpoint re-reads the rows saved meanwhile and
appends again, 3 attempts in all (`collaboration-rs/crates/sources/src/store.rs`).

A compaction never moves the room epoch (`room_schema`): history is
collected in place, at the fold, with no new lineage and no reload for anyone
(Epo 2026-10-22 and 2026-10-23). The collection below is built and stays off
in deployments until the rest of its release lands (**Switch**). Note, quiz and flashcard history is not charged: a
material pays for its content JSON alone (`materials.size_bytes`). No cap
bounds a note room's state: a store appends only the update since the durable
state, each client update is at most `ydoc::MAX_UPDATE_BYTES`, and the shape
bounds measure the content, not its history. A heavily edited note costs load
time and memory instead, and a full answer of at least 256 KiB waits behind
its user's spent open budget (`rate.rs`).

### Agent writes while the room is closed

A direct material edit, Undo or Redo can fold its prior log using the
working document it already replayed. Each changed document qualifies
independently at the room's row threshold or when its log reaches the larger
of the byte threshold and its base size. The server encodes only durable
state, before applying the command. The material lock covers rewriting the
base, removing those rows, appending the new delta and storing the receipt.
A room opening before the final check takes the edit instead.

Only the append advances the version. The newest row remains for a room
fold. A quiet document can therefore stay past threshold until its next
write or room close. This pass preserves deletes, holds and sessions.
Collection still runs only with the room's history checks.

### In-place collection at the fold

The fold checks under the material lock for a row in the selected log
through the requested sequence. When none qualifies, Postgres keeps the
base and the server still checks the schema and clears unreadable agent
holds. For a dirty fold the worker borrows the returned base during replay,
then releases the query result before encoding the next base.

The note collection guard compares normalized Plate nodes in document
order, holding a pair of top-level subtrees at a time. It still checks
the whole state vector, valid roots and complete replay. A single large
subtree can still require most of the document's JSON. The collector
releases its traversal lists before encoding the new base.

Each room fold of a note, at unload and at the log threshold, replays
its base and rows into a scratch document and, with the collection on,
writes that document without the deleted units no replica can still name
(`ydoc::gc::collect`). Quizzes, flashcard sets and other item rooms keep
their whole history (Q274, 2026-10-24): their folds take no window. An open
room also collects its own document at each threshold fold (Q401), in its
own task (what arrives meanwhile waits), at that fold's window and held set,
and swaps the result in: its state vector, unstored edits and own marker
chains stay, tabs joining get the collected state, and open tabs keep their
tombstones until they reload. With the same W and H it drops only units the
stored pass drops too (a unit newer than W only ends a run), except a deleted
block's children, which Yjs drops with the block either way. Between the
fold's commit and its pass the room still holds units the stored base
dropped, and a pass that found nothing while the stored pass did leaves its
document whole, so a check of what a payload names reads both documents
(Q419). A pass the guard refuses, or that panics, drain-closes the room
(Q449, `Room::reload`): its channels close as the room is reset (tabs
reconnect and keep their editors), it stores what it holds and unloads, and
the next join loads the collected stored copy, so the room never admits an
update anchored on history its stored copy dropped. Rooms with
agent edits waiting to be stored collect like any other (Q432): those
edits' deletions are newer than any window. Kept list items keep their
origins, and a map value drops its
origin only when nothing behind it stays, so tabs holding the full history
and tabs loading the collected state agree.

- **Sessions.** A note's content room keeps its editing sessions
  (`sessions.rs`; [editing sessions](frontend/plate-editor.md#editing-sessions)):
  each session's last acknowledged stored version, when it was last seen,
  and the deletions its own updates made, each held 25 h after it arrived
  (Undo reaches back 24 h, Q2), as columns of the session's client-id row
  (migration 0117), written with the store that holds them; and the
  deletions of agent edits and their Undo or Redo, each held 25 h from its
  agent edit, an hour past the 24 h offer of that Undo
  (`material_yjs_documents.agent_held`; Q385, Q390), written with the store
  that saves the edit when its room admitted it (Q402), or in the agent
  write's own transaction when no room is loaded (`note_store::hold_agent`).
  A fold reads them from the document row under its lock
  (`note_store::fold`). A session counts while connected and 24 h after it was last
  seen, and ends earlier on a clean Leave naming it. A session row whose
  held deletions cannot be read is dropped alone, written lost (its tab
  returns as late) and reported, and the note loads (Q382, Q385); so are
  agent holds that cannot be read (Q386). The rows are bounded by the
  document: a held deletion is one the room held undeleted, and the record's
  7-day scan clears an unused id's row with its session.
- **Inputs.** The folded document, a window W (a state vector, delete set and
  stored_version an earlier fold stored) and a held set H, both from the
  room's sessions (`Sessions::holds`). A unit is dead when W deleted it and H
  does not hold it.
  - W is the newest stored window that every counted session has reached; with
    no counted session, W is the folded document itself; with no qualifying
    window, the fold collects nothing. A session has reached the last store it
    acknowledged on its socket, never above the version its oldest unsent edit
    was made at: an edit made before W and not yet stored would otherwise sit
    next to a unit the collection dropped.
  - A `/drafts` group counts no session, so W never passes the oldest group
    the room admitted until a store taken after it commits (the draft floor,
    Q400), whichever trigger folds: a store or a service edit. A group must
    name its version (`X-Capy-Version`, 1 or later): one without is refused.
  - A room never folds while a committed row has not reached it (a direct
    write racing its load, or a service edit's row it hears of after a later
    store's; Q419). The service edit's own fold runs once the row arrives
    and folds up to the stored version, so W never holds a row the live
    document lacks, and a store holding an admitted group is folded with
    that group.
  - H holds what counted sessions deleted (their editor Undo may restore it)
    and what agent steps deleted (their Undo and Redo re-create it, naming
    the deleted items).
- **Late tabs.** A fold that collected keeps its window's stored_version as
  the latest (`material_yjs_documents.collected_window`), and a room loads it
  with the document. A JOIN naming an older version, or under a lost
  session's id, is late (`sessions::late`) and refused. A session holds only
  the deletions new to the room, so a tab can still write next to history a
  fold collected (an Undo of a deletion another tab made first, gc_views
  seed 8462): any update naming a unit the room holds collected, live or a
  `/drafts` group (tried clean first, Q436) or an agent edit or Undo, is
  answered late at admission (Q443), and the tab's late merge places it.
  Only a note's content room checks this, the one room collected in place:
  quiz, quiz keys, flashcard, diagram and mindmap rooms admit such an update
  and Yjs drops what lands in a deleted item, as before the release (Q445).
  A collected unit outside the delete set of the latest collection's window
  (`material_yjs_windows`, the earliest kept at or after `collected_window`,
  loaded with the room) was dropped by yrs under a block deleted since, not
  by a collection: a connected tab's typing there is admitted as plain Yjs
  admits it, a draft group's is still late, and an agent edit's is refused
  `stale_target` (Q446). The split is exact for a connected tab: a window
  never covers a deletion a counted session has not acknowledged. Typing a
  tab made offline into a block deleted before that window counts as
  collected history and is answered late (its merge keeps it as hidden
  pieces), where plain Yjs would drop it.
  While a fold runs, its room checks JOINs
  against the most that fold may move the window to (the version every
  counted session reached, or the stored version when none counts). A fold
  collects only while no other life of its room is loaded, asked under the
  material's lock: a room that loaded before it holds the older window, and
  one loading after it waits for the lock and reads the new one. That rule
  sees one process's rooms, so the collection requires one collaboration
  process per database (Q400; no replicas, no start-first rollout, see
  [deployment-runbook.md](deployment-runbook.md)): a fold collects nothing
  while another process's heartbeat is in the instance registry
  (`capy:collaboration:instances`, within a minute), or a heartbeat there or
  the registry cannot be read (each value is read on its own, as the source
  handoff reads them). Each such cause is logged and reported to Sentry once
  per process (Q419), tagged `file_id` with the note whose fold first saw
  it. A process removes its heartbeat when it stops.
- **Lists.** In the document's current order, each run of dead units keeps its
  first and last unit: typing names the last unit of a deleted run, a list
  insert the first. Any other unit ends a run, a unit newer than W included,
  since a session that has seen it can type next to it. The rest goes unless a
  kept item names it as origin or right origin, closed over that. List origins
  are never rewritten, so an item goes only whole: one holding an edge or a
  unit that is not dead stays with all its units (a word typed at once and
  deleted again is one item, its edges inside it). Runs are read by clock
  range, so an item costs its ranges, not the units it claims.
- **Maps.** The value current at W is kept. It drops its origin, so the values
  behind it go, only when nothing behind it stays: a value behind it held,
  newer than W, or named by a value after it keeps the origin.
- **Contributor markers.** A marker chain written by an ended room life goes
  whole; the open room's own chains follow the map rule.
- **Windows.** Each fold of a note with the collection on stores the folded
  document's state vector, delete set and stored_version in
  `material_yjs_windows` as a later window candidate, and keeps the newest of
  each hour for the latest 25 hours that have one (Q400), so a collection
  can reach a session counted up to 24 h back. They hold ids only and are
  not charged.
- **Guard.** A collected state that does not load with nothing pending, keep
  the model's roots and hold the folded document's state vector and value is
  refused: the fold stores the folded document uncollected, as without the
  collection, and reports the refusal to Sentry once per material (tagged
  `file_id`) while the process runs, logging every refusal; a panic in the
  collection or the guard is a refusal too. The next fold collects again (Epo 2026-10-24). The open room's own
  collection has the same guard: a refusal (or a panic) drain-closes the
  room, which reloads the collected stored copy (Q449).
- **Undo.** An item that names a collected unit as origin, right origin or
  parent integrates as collected, so a durable Undo payload whose items name
  one would restore only part of its edit. `ydoc::gc::names_collected` finds
  such a payload, and the durable Undo route refuses it (`undo_unavailable`)
  against the stored state with no room loaded, and with one loaded against
  the stored state, the room's snapshot it computes on and the room's
  document at admission (Q419; agent edits naming one are refused
  `unavailable_target`, or `stale_target` when yrs dropped it under a block
  deleted since, Q446).
- **Switch.** `COLLABORATION_GC_COLLECT=true` turns the collection on, in
  any environment; it is off by default. The startup refusal outside tests
  lifted with the release that brought the late merge and the durable Undo
  holds and checks.

On the most churned note measured (1,000 characters after 100,000 edit
bursts in 605 sessions) one collection takes the stored state from 716 KB to
54 KB (12 KB of it the delete set) in about 60 ms, and the next fold writes
49 KB; a collected state collects again in about 2 ms. Ordinarily edited notes
gain 5-12%. Not charged, as note history is not. The open room's swap of its
own document on the same notes (release build, W the document itself) holds
its task 18-42 ms: the collection 10-27 ms, the load 3-17 ms and the guard's
two values 1-11 ms; the churn note's room document goes from 716 KB to 54 KB.

Source text states grow the same way. Their history grows with the number of
separate edits (and the contributor markers each save writes and clears), not
with the file's size: garbage collection drops deleted content and merges
adjacent deletions, leaving a few bytes per edit, so a paste deleted again
costs a few bytes. Three publications of 1 KB typed into a 2 KB `.md` left
195 bytes charged (bench/parsers/reports/2026-10-05-office-storage-charging.md),
within the room's state cap.

Tokens, Redis events, service commands, and client Y.Docs bind to
`room_schema`, so a stale client cannot merge an earlier lineage's state back
in. A discard that throws unsaved room state away increments `room_schema`,
keeping the state (see
[plate-editor.md](frontend/plate-editor.md#document-limits-and-rejection)).

Ordinary persistence embeds server-owned actor provenance in the same Yjs
transaction as each edit and rechecks the account of every contributor in the
exact debounced snapshot, along with the workspace owner. Claimed markers are
removed from the committed state; newer generations remain for the next save.
A token minted before suspension or deletion cannot bypass that boundary, and
one minted before a role removal or plan expiry is refused at admission (the
join and the 30 s writer recheck; a role removal also closes them at the
outbox's revoke), so up to about 30 s of what such a writer sent saves (Q634).
A save refused for a lock evicts the room so the uncommitted update is not
retained in memory. Before writing authoritative Yjs state, the
collaboration server applies the same structural and material-kind contract as Go. Invalid
Plate content cannot become a durable state that projection will reject. The
server discards that in-memory room and reloads the last durable state instead
of retrying an unsavable snapshot.

A document over a product shape bound must not grow in serialized size, node
count, or depth. Structural validation does not apply those caps, so a valid
document that starts over a limit can still shrink back towards it. The
Rust and Go metric walks count every node through the shared structural
depth ceiling, so growth below an already-over-limit deep branch cannot hide
behind unrelated deletions. A live Free subscription by itself is an ordinary
active account. The collaboration server treats an account as frozen, and its rooms as
read-only, only when it sees an expired or closed Pro boundary at least 14
days old and usage over the Free limit, matching Go's account resolver. It
treats a material as view-only when its owner's stored plus reserved bytes
reach the current plan's limit (`full_sql`, matching `StorageUsage.Full`);
`TestCollaborationFrozenSQLMatchesGo` runs both statements against Go.

Sources: [storage gate and reconciliation](../server/internal/store/storage.go),
[material bounds](../server/internal/materialdoc/document.go),
[collab limits](../collaboration-rs/crates/notes/src/limits.rs),
[collab document validation](../collaboration-rs/crates/notes/src/material.rs),
[note store and folds](../collaboration-rs/crates/server/src/note_store.rs),
[in-place collection](../collaboration-rs/crates/ydoc/src/gc.rs).

## Text field limits

`server/internal/fieldlimits` is the single source of truth for user-visible
text lengths, counted in runes. Request fields carry them through the named
types in `httpapi/apimodel/limits.go` (a `huma.SchemaTransformer` sets
`maxLength`), so `openapi.yaml`, the orval validators in
`src/api/gen/validators.ts`, and `pipeline/pipeline/generated/limits.py`
(rendered by `cmd/openapi -python-limits`) all derive from the constants.
`0001_init.sql` repeats each value as a `char_length` CHECK and
`TestColumnLimits` fails when a CHECK and its constant disagree, in either
direction.

| Field | Runes |
| --- | ---: |
| Workspace name / description | 80 / 500 |
| Material description | 500 |
| Topic name (add, update, upload, import) | 60 |
| Topic description (add, update, chat's `create_topic`) | 200 |
| File name (upload, import, rename, editor asset) | 120 |
| Material, quiz, flashcard set, generate title | 120 |
| Conversation title | 60 |
| Event title / location | 60 / 100 |
| Task title | 80 |
| Label name, tag value | 35 |
| Email (invite identifier, deletion confirm, users.email) | 254 |
| Profile name | 60 |
| Flashcard front / back (card editor, agent tools; the Go document check behind the content API and the collaboration store take twice, 400 / 2,000, what two people's typing at once may leave: Epo 2026-11-22) | 200 / 1,000 |
| Cards in a flashcard set, a count (Material bytes vs plan quota, above) | 500 |

User-typed values are rejected with a 422; the source details dialog refuses
oversized file names before upload. Values the user did not type are clamped
before insert: Clerk profile names on the first insert (the profile sync
provisions the account on its first request, so a rejection would lock the account out; an
oversized Clerk email is dropped and the stored email kept; a name typed later
through `PATCH /api/me` is user input and gets the 422),
LLM-authored material titles and editor asset names (both
extension-preserving), workspace clone names (suffix-preserving), and
auto-derived conversation titles.

A workspace holds at most its owner's plan's topics per workspace (10 on
Free, 20 on Pro; `plan_limits.topics_per_workspace`, Epo 2026-11-03), checked
under the workspace row's lock when a topic is added (the Files panel, chat's
`create_topic`) and when an upload, move, clone into a workspace or bank copy
creates one by name (`nextTopicPositionTx` in `store/upload_topics.go`); one
past it is refused as 409 `too_many_topics`. An upload naming a new topic is refused
at its create, before it waits or sends anything, and a Drive import when it
is requested; both are checked again when the file arrives. A workspace past the cap after a
downgrade keeps its topics and adds no more. A workspace clone copies its
source's topics with their descriptions and is refused with
`too_many_topics` when they are more than the cloner's plan allows, as it is
for files. The chat agent lists every topic on each model call, which the cap
also bounds.

Item banks are capped by their owner's plan the same way (5 banks of 100
questions on Free, 50 of 2,000 on Pro; question-bank.md, Item banks).

## 3D picture storage

[Picture uploads](../server/internal/imagecheck/model.go) reserve the still, model and 12-byte upload footer together. A stored picture owns one raster key and an optional JSON companion at that key plus `.json`. A model adds no document payload or second placement. Existing picture count, single-file and aggregate byte limits apply. The combined upload size is the charge, including transport framing. A reference on a later save uses padding to preserve that charge. The server checks the caller’s read access and the exact companion length before copying. Normal raster reads and drawing jobs receive only the still.
