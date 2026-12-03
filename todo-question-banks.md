# User-managed, shareable question banks: research and proposed mechanism

Branch `claude/question-banks` (cut from `origin/main` 2e89fb4be). Read-only study, 2026-12-03.
Every fact about another app carries a source key (`[C1]` and so on). The URLs are listed at the end of section 1.
"No source found" means the help pages I read did not say.

## Decided (Epo 2026-12-03)

Sections 2–4 below are the research as written. Where they disagree, this list wins.

- **Mechanism as recommended in chat, Canvas-style:** people own banks; there is no class-owned bank. A class reaches banks only through a workspace share, and its Study › Question bank tab lists the banks shared with it. New bank there makes a bank owned by the person who clicked it, shared with that class as Can edit. (This replaces section 2's "each class keeps one bank" and decision 1.)
- **One default "My bank" per account.** It cannot be renamed or deleted. It shares and goes back to Private like any other bank.
- **No folders.** Tags, search and many banks cover it.
- **Own sidebar entry "Question banks"** under Tools.
- **Sharing:** a workspace's owner and editors (Can view / Can edit) and a Shared link (view and copy). Private's hint reads "Only you and the selected workspaces."
- **Copies everywhere:** copy or move picks between banks, duplicate a bank, Add to bank → New bank. Viewers read keys, copy and duplicate.
- **Caps:** 50 banks per account, 20 workspace shares per bank, 2,000 questions per bank.
- **UI reuses the app's components:** `ListToolbar` (sort, filter, view toggle), `ItemList`/`ItemCard` grid and list, `SelectionBar`, `Menu`, `ShareDialog`, `NameFormDialog`, `ConfirmDialog`.
  - A bank's questions show in a grid and a list, as Files does. The list has no Type column.
  - Mock round 2: https://claude.ai/artifact/N3S2cW94gVQ21xvLWqEAJS (version 1796278374-1d69), waiting for Epo's OK.
- **On hold:** the Explore redesign (so Public visibility and the Explore bank tab wait for it), and the /qb move (section 5).
- **Proposed in round 2, not yet confirmed:** banks have no description; the Question banks page is list only; Copy and Move to bank are menus on the selection bar, not dialogs; the class topics on bank questions become tags.

## 0. Where Capy stands today (read from the code)

- **Item banks** live in `item_bank_questions` (migration 0175). Each row carries `user_id` (My bank, one per account) or `workspace_id` (one bank per class workspace).
  - There is no bank row: a bank is just the set of questions with that owner (`bankScope{column,value}` in `server/internal/store/item_banks.go`).
  - Routes name a bank as `me` or a workspace id (`/api/item-banks/{bank}/…`, `huma_item_banks.go`).
  - Access: My bank is its owner's alone. A class bank is its staff's: the owner and editor members, by persisted membership (`assignmentStaff`). Everyone else gets 404.
- **Rows hold keys and all.** Questions use the shared format and the quiz policy, with up to 10 tags of 35 characters each. A bank holds at most 2,000 questions. A class bank's questions may carry that class's `topicIds`.
- **Copied, never linked.** `CreateQuizFromBank` and `CopyBankQuestionsToQuiz` give each copy fresh ids. Each image becomes a new `editor_assets` row that shares the stored object and is charged to the copier after the storage gate. A bank edit never reaches a quiz.
- **Bank images** are `editor_assets.bank_question_id` rows, charged to whoever added them. They are listed on that person's Files page, marked lost access once they are no longer staff (`editor_assets.go` ~L818, `items.go` ~L179). Deleting a question deletes its rows. The question JSON itself is not charged.
- **Sharing idioms that exist today:**
  - Workspace membership (owner, editor, viewer), with emailed invites that never disclose whether an account exists.
  - Workspace privacy (`private`, `link`, `public`) plus `shareRole`.
  - A standalone material's privacy (`private`, `link`, `public`). A link holder becomes a viewer after `POST /api/share/redeem` (`material_link_grants`, migration 0096). Making the item private clears the grants.
  - There is no per-user share of a single item.
- **Explore** (`src/routes/Explore.tsx`, flag `VITE_FEATURE_EXPLORE`, off by default) lists public workspaces, quizzes and flashcard sets.
  - Each list is 50 a page, most cloned first, then newest. Clone is the only action. There is no search.
  - It needs sign-in (`share.go` ListPublic*, `huma_account.go`).
- **/qb** is a separate bank database shared by UAT and production (`server/bankmigrations`, `server/internal/bank`). Its content and features are listed in section 5.

## 1. What other apps do

| App | Many banks? Default? | Folders or tags | How the bank list shows a question | Sharing and roles | Copy and import operations | File formats | What delete or unshare does to quizzes |
|---|---|---|---|---|---|---|---|
| **Canvas New Quizzes** | Many banks, each owned by its creator and usable in any course where they can make quizzes [C2][C14]. No default bank (no source found). The list has filters: This Course (the default), Shared with Me, Institution Banks, Shared with Courses [C1]. | Flat list [C14]. Tags ("Tags and Metadata") and an item-type filter. Search covers titles, stems and answer choices [C1]. | Each bank row shows its name, last updated, question count, last used and created [C1]. An item's Open icon shows its answer choices, update time and tags [C1]. Whether the stem is cut: no source found. | Share with users, with courses, or with sub-accounts if allowed. Admins can share with a whole account [C10][C11]. View is read-only. Edit gives full access: add items, share or unshare, delete the bank [C10]. A course share reaches only its instructors, TAs and admins, never students [C10]. View users can still add items to their own quizzes and duplicate the bank [C12][C13]. | Add to Bank from a quiz, into an existing or a new bank [C3]. Move or copy an item to another bank, with "Keep a copy in this bank" [C8]. Duplicate a bank, which appends "Copy" to the name [C9]. Add single items, or All/Random N to a quiz [C5][C7]. Items are **linked**: edits reach every quiz. "Edit a Copy" applies once students have answered [C6]. Duplicating an item inside a quiz unlinks it [C15]. Copying a course shares the bank with the new course [C10], arriving view-only [C14]. | QTI 1.2 and 2.x import, only into an empty bank [C4]. A quiz exports as QTI [C22]. There is no bank export [C14]. | Deleting a bank: items stay in assessments, lose their statistics link, and random pulls stop working [C11][C1]. The deletion cannot be undone [C14]. What unsharing does: no source found. |
| **Canvas Commons** | Not a bank; it shares courses, modules, quizzes, assignments, pages and other resources [C16]. | Search by author, institution, title and outcome, with filters [C16]. | Not applicable. | Audiences: account, groups, consortium, Public or Only me [C17]. | **Import into course** makes a copy [C18]. The sharer can push updates; importers choose to update, which replaces their copy [C19][C20]. One help page says Commons "does not support sharing/importing question banks associated with a quiz" [C18]; a 2025 beta post says New Quizzes item banks travel with imports [C21]. | Common Cartridge [C18]. | Not applicable. |
| **Moodle ≤4.5** | One category tree per context: system, course category, course and quiz [M1]. Each quiz gets "Default for <quiz>" [M1]. | **Categories and subcategories**, which Moodle compares to folders [M2]. One category per question [M19]. Tags work across categories [M15]. | Columns: actions, status, version, comments, usage, last used and more. Titles edit in place [M8]. "Show question text in question list" is a filter condition [M10]. Whether the text is cut: no source found. | Capabilities come in view, use, edit and move pairs, each as all or mine [M4]. Teachers see only their course and below. Site or category sharing needs a custom "Question sharer" role [M2][M3]. | "With selected → Move to" another category [M15]. Duplicate a question [M15]. Questions are **linked** and versioned: a quiz uses "Always latest" or a fixed version [M9]. Deleting a question still in use only hides it [M8]. | Import: Moodle XML, GIFT, Aiken, Blackboard, Cloze, Missing word [M11]. Export: one category as Moodle XML, GIFT, Aiken or XHTML [M12]. Moodle XML keeps categories and tags [M13]. Exporting selected questions is new in 5.3 [M18]. | Questions in use are hidden, not removed [M8]. |
| **Moodle 5.0+** | Shared banks are `mod_qbank` activity instances [M5]. A course "may have several" [M7]. A quiz has its own private bank [M7]. The upgrade moved system and category banks into courses [M6]. | Categories and subcategories inside each bank [M7]. | As above. 5.0 adds filters for type, status, text and more [M17]. | A course bank is reachable from every course where you teach, through "Switch bank" [M7]. Non-teachers get access through the Non-editing teacher role on that bank [M7]. | Move between banks (fixed in 5.0.2) [M16]. | As above. | As above. |
| **Google Forms** | No bank concept (no source found). | None. | Not applicable. | Not applicable. | **Import questions** from "your existing Google Forms and forms shared with you": pick a form, then Select All or tick single questions [G1][G2]. Whether they are copied or linked: no source found. | None. | No source found. |
| **Schoology** | Many item banks in Personal or Group Resources [S1]. The default "Home" collection is private and cannot be shared [S2]. | Collections and **folders** of resources, with Copy to and Move to [S3]. | No source found. | A personal collection can be shared with educators [S2]. Group Resources have settings for who can create [S3]. Tests cannot be made public, so people share **item banks** in Public Resources, and others download a copy [S4]. | Items added to a test "are copied, not linked", individually or as a random set [S5]. | Imports Moodle, Blackboard, Common Cartridge 1.3 and QTI [S2]. | Copies are unaffected [S5]. |
| **Blackboard Ultra** | Several banks per course: new, imported, AI-generated or copied from other courses [B1]. | Per-question **tags**, which become filters. Banks sort by name, count, tags or last edit, and search by name or description [B1]. | No source found. | Course-scoped [B1]. | "Reuse questions" makes **copies** [B2]. Question pools are **linked** and draw only from the current course [B3]. | Export a file, or a QTI 2.1 package. Imports Original and Ultra packages and pools [B1]. | Deleting a bank is permanent; copies in assessments stay. A bank used by a pool cannot be deleted [B1][B3]. |
| **D2L Brightspace** | One Question Library per course [D1]. | **Sections and subsections** (folders) [D2]. | Sorts by text or title. A preview lists where the question is used [D2]. | Course-scoped. Copying components between courses carries the library [D3]. Items can be published to the Learning Object Repository [D2]. | An edit asks which quizzes to update ("Question in Use"), so links are partial [D4]. | CSV and QTI 2.1 [D1][D3]. | Removing a question from a quiz keeps it in the library [D3]. |
| **Microsoft Forms** | No bank. Copying questions between forms is a long-standing unanswered request [F1]. | None. | Not applicable. | Collaborate with up to 100 co-authors [F4]. **Share as template** gives others a link to make their own copy [F3]. | Copy a whole form [F2]. | Quick Import from Word or PDF (search result) [F5]. | Not applicable. |
| **Quizlet** (search result summaries only; the help centre blocked fetching) | Sets in folders and classes [Q3]. | Folders [Q3]. | Not applicable. | Sets are public by default [Q3]. | **Make a copy** [Q1]. **Combine** makes a new set and keeps the originals [Q2]. | No source found. | No source found. |
| **Kahoot** | Kahoots in folders. Team space is paid [K3]. | Folders [K3]. | Not applicable. | Group members must duplicate a kahoot before editing it [K3]. | The creator's **question bank** searches questions from "public kahoots, as well as your own" [K1]. Duplicate a kahoot [K2]. Combine kahoots [K4]. | No source found. | No source found. |

**What most apps share:**
- Several banks per owner.
- No default bank, except Moodle's per-context categories and Schoology's unshareable Home.
- Tags (Canvas, Blackboard) or folders (Moodle, D2L, Schoology). Canvas, the reference app here, is flat.
- Sharing has view and edit levels and reaches staff, never students.
- Copying a question or a whole bank is the main way to reuse one. Where questions are copied (Schoology, Blackboard reuse), deleting a bank never touches a quiz. Canvas keeps individually added items too.
- Public discovery hands out copies: Commons, Schoology Public Resources, Kahoot's question bank, Quizlet's Make a copy.

**Sources** (C, M, G and S keys I read; the rest come from the research pass)

- C1 https://community.instructure.com/en/kb/articles/661075 (manage item banks; verified)
- C2 https://community.instructure.com/en/kb/articles/661076
- C3 https://community.instructure.com/en/kb/articles/661077
- C4 https://community.instructure.com/en/kb/articles/661079
- C5 https://community.instructure.com/en/kb/articles/661080
- C6 https://community.instructure.com/en/kb/articles/661081
- C7 https://community.instructure.com/en/kb/articles/661082
- C8 https://community.instructure.com/en/kb/articles/661083 (verified)
- C9 https://community.instructure.com/en/kb/articles/661084 (verified)
- C10 https://community.instructure.com/en/kb/articles/661086 (verified)
- C11 https://community.instructure.com/en/kb/articles/661525 (verified)
- C12 https://its.gmu.edu/knowledge-base/item-banks-in-new-quizzes/
- C13 https://ready.msudenver.edu/self-help-tutorials/new-quizzes/share-an-item-bank-in-new-quizzes/
- C14 https://support.lanecc.edu/canvas/new-quizzes-item-banks-guide
- C15 https://community.instructure.com/en/kb/articles/661065
- C16 https://community.instructure.com/en/kb/articles/664537
- C17 https://community.instructure.com/en/kb/articles/664553
- C18 https://community.instructure.com/en/kb/articles/664539 (verified)
- C19 https://community.instructure.com/en/kb/articles/664558
- C20 https://community.instructure.com/en/kb/articles/664549
- C21 https://community.instructure.com/en/discussion/628998/collaborating-to-empower-educators-canvas-new-quizzes-now-supports-canvas-commons
- C22 https://community.instructure.com/en/kb/articles/661098
- M1 https://docs.moodle.org/405/en/Question_contexts
- M2 https://docs.moodle.org/405/en/Question_categories
- M3 https://docs.moodle.org/405/en/Question_sharer
- M4 https://docs.moodle.org/404/en/Question_permissions
- M5 https://tracker.moodle.org/browse/MDL-71378
- M6 https://docs.moodle.org/500/en/Question_banks_in_upgraded_sites
- M7 https://docs.moodle.org/500/en/Question_banks (verified)
- M8 https://docs.moodle.org/404/en/Question_bank
- M9 https://docs.moodle.org/en/Question_bank
- M10 https://tracker.moodle.org/browse/MDL-72321
- M11 https://docs.moodle.org/en/Import_questions
- M12 https://docs.moodle.org/500/en/Export_questions
- M13 https://docs.moodle.org/405/en/Moodle_XML_format
- M15 https://docs.moodle.org/311/en/Question_bank
- M16 https://tracker.moodle.org/browse/MDL-85069
- M17 https://moodledev.io/general/releases/5.0
- M18 https://docs.moodle.org/503/en/Export_questions
- M19 https://raw.githubusercontent.com/moodle/moodle/MOODLE_405_STABLE/lib/db/install.xml (one `questioncategoryid` per bank entry)
- G1 https://support.google.com/docs/answer/2839737?hl=en
- G2 https://workspaceupdates.googleblog.com/2019/07/import-questions-forms.html (verified)
- S1 https://uc.powerschool-docs.com/en/schoology/latest/item-banks-for-course-assessments
- S2 https://uc.powerschool-docs.com/en/schoology/latest/personal-resources
- S3 https://uc.powerschool-docs.com/en/schoology/latest/group-resources
- S4 https://uc.powerschool-docs.com/en/schoology/latest/using-public-resources
- S5 https://uc.powerschool-docs.com/en/schoology/latest/add-questions-to-an-assessment (verified)
- B1 https://help.anthology.com/blackboard/instructor/en/assessments/questions/reuse-questions/question-banks.html (verified)
- B2 https://help.anthology.com/Blackboard/Instructor/en/assessments/questions/reuse-questions.html
- B3 https://help.anthology.com/blackboard/instructor/en/assessments/questions/reuse-questions/question-pools.html
- D1 https://community.d2l.com/brightspace/kb/articles/3411-import-questions-into-the-question-library
- D2 https://community.d2l.com/brightspace/kb/articles/2887-managing-questions-in-question-library
- D3 https://community.d2l.com/brightspace/kb/articles/2801-delete-and-copy-questions-from-question-library-in-a-quiz
- D4 https://community.d2l.com/brightspace/discussion/2948/can-quizzes-reference-a-pool-rather-than-copying-questions-from-a-pool (forum, not a help page)
- F1 https://techcommunity.microsoft.com/discussions/microsoftforms/copy-questions-from-different-forms-quizzes-to-create-a-unitsemester-testexam-/1218486
- F2 https://support.microsoft.com/en-us/Forms/copy-a-form
- F3 https://support.microsoft.com/en-US/Forms/share-a-form-or-quiz-as-a-template
- F4 https://support.microsoft.com/en-us/Forms/share-a-form-or-quiz-to-collaborate
- F5 https://support.microsoft.com/en-us/office/convert-a-word-or-pdf-form-or-quiz-to-microsoft-forms-66b7e9bc-eb0d-4c65-b7e6-f9f92dcd71cb
- Q1 https://help.quizlet.com/hc/articles/360029781232 (search result summary)
- Q2 https://help.quizlet.com/hc/en-us/articles/360029638892-Combining-study-sets (search result summary)
- Q3 https://help.quizlet.com/hc/articles/360030986151 (search result summary)
- K1 https://kahoot.com/blog/2019/10/01/back-to-school-features-inspired-by-community/ (verified)
- K2 https://kahoot.com/help/duplicate-edit-kahoot
- K3 https://kahoot.com/blog/2020/07/09/team-space-and-groups/
- K4 https://kahoot.com/blog/2019/11/05/create-new-kahoots-faster-than-ever/

## 2. Recommended mechanism

### Ownership

- **Each account has many banks, and exactly one is the default, "My bank".**
  - The default is made on first use and cannot be deleted or renamed. It has no stored name, and the UI says "My bank".
  - Anyone can make more banks and delete them.
  - Canvas has no default; Schoology's Home collection is the closest match. Epo asked for the default.
- **Each class keeps one bank, as today.** It is owned by the class workspace, its staff manage it, and it is deleted with the class.
  - This keeps Epo's 2026-11-14 decision and the class topics on questions (2026-11-15). It also matches the course-owned banks of Moodle 5.0, Blackboard and D2L, which outlive the teacher who made them.
  - Further banks for a class are personal banks shared with the class, which is Canvas's model.
  - Pure Canvas (no class bank at all) is decision 1.
- **Every bank becomes a row** (`item_banks`), and routes name banks by id. This removes the `me` and workspace-id naming and `bankScope`.

### Folders: none

- Canvas is flat, with tags and search [C14][C1]. Blackboard uses tags as filters [B1]. The folder apps are Moodle (categories [M2]), D2L (sections [D2]) and Schoology (folders of resources, not folders inside a bank [S3]).
- Capy already has tags, the class topics, typo-tolerant search, and now as many banks as anyone needs.
- **What folders would cost:**
  - Schema: an `item_bank_folders` table (bank, parent, name, position), a `folder_id` on questions, and a rule for deleting a folder (move its questions up, or delete them).
  - API: create, rename, move and delete folders; a folder filter with "include subfolders"; copy, move and duplicate keeping the tree; cursors per folder.
  - UI: a tree in the bank page and in the From question bank picker at every width, including the phone dialog, plus a move dialog.
  - That is roughly the /qb topic tree again, built twice.

### Sharing

All three sharing routes follow models Capy already has. "Staff" below means a workspace's owner and editor members by persisted membership.

| Route | Who gets in | Role | Precedent |
|---|---|---|---|
| **Share with a workspace** | That workspace's staff. Never viewer members or link and public share-role visitors. This is today's rule for class banks. The sharer must be staff there. | `viewer` or `editor`, set per workspace | Canvas course share, which reaches teachers and TAs, never students [C10] |
| **Link** | Any signed-in user who opens the signed link once (`/open/{token}` → `POST /api/share/redeem` → grant). Making the bank private clears the grants. | `viewer` | Capy's standalone material link (Google's resource key). Microsoft Forms share-as-template link [F3] |
| **Public** | Every signed-in user. The bank is listed in Explore's new **Question banks** tab. | `viewer` | Commons Public [C17], Schoology Public Resources [S4], Kahoot's question bank [K1], Quizlet public sets [Q3] |

- **No public share page** for anonymous visitors, as Epo expects. Explore already requires sign-in.
- **Not now: sharing with one person by email.** Canvas has it [C10], but Capy would need the workspace invites' machinery: pending rows that never disclose whether an account exists, rate caps, accept and expiry. Sharing a workspace or a link covers the need (decision 5).

**What each role may do**

| Role | Allowed |
|---|---|
| Viewer | Read the bank (keys included, as Canvas View shows instructors everything). Search and filter. Copy questions into their own quizzes (the existing picker) and into banks they edit. Duplicate the whole bank. |
| Editor | Everything a viewer may do, plus add, edit and delete questions, and move questions out. |
| Manager (personal bank: its owner; class bank: the class's staff) | Everything an editor may do, plus rename, describe, change privacy, add or remove workspace shares, and delete (never the default or a class bank). Canvas also lets Edit share and delete [C10]: decision 8. |

**Owner lifecycle.** A personal bank whose owner is deleted, deletion-pending or suspended reaches nobody else, as Explore and redeem already rule. A class bank follows its workspace's owner lifecycle, as `ItemBanks` does today.

### Copy operations (everything copies; nothing links)

1. **Copy or move selected questions to another bank.** The caller must be a viewer of the source (an editor for a move) and an editor of the target. The target's 2,000 cap applies. This is Canvas's move/copy with "Keep a copy" [C8] and Moodle's Move to [M15].
2. **Duplicate a whole bank** into a new personal bank named "<name> copy". The viewer role is enough. This is Canvas Duplicate [C9][C12], Kahoot duplicate [K2], Quizlet Make a copy [Q1] and the Schoology download [S4].
3. **Add to bank from a quiz** (exists today). The submenu now lists every bank the caller edits, plus **New bank…**, as Canvas's Add to Bank → new bank [C3].
4. **From question bank into a quiz** (exists today). It now also lists shared, link and public banks the caller opened. Its Select all N already covers "whole bank", since Capy has no random draws.
5. **Not now:** importing or exporting files (QTI, Moodle XML, GIFT), and update subscriptions (Commons [C19][C20]). Copies never update.

### Unsharing and deleting

- **Nothing in any quiz changes**, because quizzes hold copies. This matches Schoology [S5] and Blackboard [B1]; Canvas keeps individually added items [C11].
- **Unsharing** removes the bank from those people's lists and pickers. Copies they made stay theirs.
- **An editor who loses access** keeps paying for the images they added until they delete them from Files. This is today's rule; the "lost access" test just reads the new access function.
- **Deleting a bank** removes its questions and their asset rows, which releases their charges. Copies in quizzes and banks hold their own rows on the same stored object (blob refcount), so they survive.
- Deletion is permanent, after a confirm that states the question count (Canvas [C14], Blackboard [B1]; decision 11).

### Quota and cost

The existing uploader-pays rules extend unchanged:

- The question JSON in a bank is free.
- Every copy (into a quiz, a bank, or a duplicate) adds new `editor_assets` rows charged to the **copier** after `gateStorageTx`, and shares the stored object. Copying someone's public bank never bills its owner.
- A duplicate whose images exceed the copier's quota is refused whole, with the storage message, as other clones are refused (decision 12).
- An image the copier cannot read is dropped (`adoptBankAssetsTx`). Image reads (`bankAssetReadable`) admit anyone with at least the viewer role.

## 3. Data model and API sketch

**Migration `0209_item_banks.sql`.** There is no production data, so the existing `item_bank_questions` rows are dropped rather than converted (UAT test rows only; converting would take three statements if wanted).

```sql
CREATE TABLE item_banks (
  id           text PRIMARY KEY,                                   -- ib_…
  user_id      text REFERENCES users(id) ON DELETE CASCADE,        -- a person's bank
  workspace_id text REFERENCES workspaces(id) ON DELETE CASCADE,   -- a class's bank
  name         text NOT NULL DEFAULT '',                           -- '' only for the default
  description  text NOT NULL DEFAULT '',
  is_default   boolean NOT NULL DEFAULT false,
  privacy      text NOT NULL DEFAULT 'private' CHECK (privacy IN ('private','link','public')),
  created_by   text REFERENCES users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CHECK ((user_id IS NULL) <> (workspace_id IS NULL)),
  CHECK (NOT is_default OR user_id IS NOT NULL),
  CHECK (is_default OR char_length(name) BETWEEN 1 AND 100),       -- caps: decision 13
  CHECK (char_length(description) <= 500)
);
CREATE UNIQUE INDEX item_banks_default_idx ON item_banks(user_id) WHERE is_default;
CREATE UNIQUE INDEX item_banks_class_idx   ON item_banks(workspace_id) WHERE workspace_id IS NOT NULL;
CREATE INDEX item_banks_owner_idx  ON item_banks(user_id, name) WHERE user_id IS NOT NULL;
CREATE INDEX item_banks_public_idx ON item_banks(created_at DESC, id DESC) WHERE privacy = 'public';

CREATE TABLE item_bank_shares (            -- share with a workspace's staff
  bank_id      text NOT NULL REFERENCES item_banks(id) ON DELETE CASCADE,
  workspace_id text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  role         text NOT NULL CHECK (role IN ('viewer','editor')),
  created_by   text REFERENCES users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (bank_id, workspace_id)
);
CREATE INDEX item_bank_shares_workspace_idx ON item_bank_shares(workspace_id);

CREATE TABLE item_bank_link_grants (       -- as material_link_grants (0096)
  bank_id text NOT NULL REFERENCES item_banks(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (bank_id, user_id)
);
-- AFTER UPDATE trigger: privacy leaving 'link'/'public' for 'private' deletes the bank's grants (as 0096).

CREATE TABLE item_bank_copy_counts (bank_id text PRIMARY KEY REFERENCES item_banks(id) ON DELETE CASCADE,
  copy_count bigint NOT NULL DEFAULT 0);   -- Explore order, as material_clone_counts

DELETE FROM item_bank_questions;           -- no legacy data; its asset rows cascade
ALTER TABLE item_bank_questions
  DROP CONSTRAINT item_bank_questions_bank_check,
  DROP COLUMN user_id, DROP COLUMN workspace_id,
  ADD COLUMN bank_id text NOT NULL REFERENCES item_banks(id) ON DELETE CASCADE;
CREATE INDEX item_bank_questions_bank_idx ON item_bank_questions(bank_id, created_at DESC, id DESC);
-- Only for the /qb move (section 5, decision 18): ADD COLUMN sources jsonb NOT NULL DEFAULT '[]'.
```

**Access** is one function in the store, `bankRole(actor, bankId)`, which returns `manager`, `editor`, `viewer` or none (none answers 404). It is the highest of:

- the personal owner, or a class bank's staff (`manager`);
- a share role, through any live workspace where the actor is staff;
- `viewer` when the bank is public, or link-shared with a grant;
- each subject to the owner-lifecycle filter.

`lockItemBankTx` keeps today's locks: the account lock for a personal bank, the editor lock for a class bank.

**Endpoints.** `{bankId}` is an `ib_` id everywhere.

| Method and path | Who | Effect |
|---|---|---|
| `GET /api/item-banks?workspaceId=` | signed in | Banks the caller reaches, with `role`, `kind` (`personal`, `class`), `name`, `isDefault`, `privacy`, `count`, `sharePath`, and `shares` for managers. Order: this class's bank, banks shared with this workspace, My bank, own banks A–Z, other classes' banks, banks shared with the caller (the Canvas filters as groups [C1]). |
| `POST /api/item-banks` | editable account | `{name, description?, shareWorkspaceId?, shareRole?}` makes a personal bank; the share option is Canvas's "share with this course" box [C2]. A bank-count cap applies. |
| `GET /api/item-banks/{bankId}` | viewer+ | One bank, for the bank page and an opened link. |
| `PATCH /api/item-banks/{bankId}` | manager | `{name?, description?, privacy?}`. The default bank takes privacy only. |
| `DELETE /api/item-banks/{bankId}` | manager | Not the default bank or a class bank. |
| `PUT` / `DELETE /api/item-banks/{bankId}/shares/{workspaceId}` | manager, who must also be staff of the target to add it | `{role}`. |
| `POST /api/item-banks/{bankId}/duplicate` | viewer+ | `{name?}` → a new personal bank. Images are copied and charged to the caller, all or nothing. The copy counter goes up. |
| `POST /api/item-banks/{bankId}/questions/copy` | viewer+ of the source (editor+ to move), editor+ of the target | `{questionIds ≤150, toBankId, move}`. Uses `adoptBankAssetsTx`. |
| existing `GET …/questions`, `GET …/tags` | viewer+ | Unchanged apart from the bank id. |
| existing `POST`, `PUT`, `DELETE …/questions[/{id}]` | editor+ | Unchanged apart from the bank id. |
| existing `POST …/quizzes`, `POST /api/quizzes/{id}/bank-questions` | viewer+ | Unchanged apart from the bank id. |
| `GET /api/explore/banks?cursor=&q=` | signed in | Public banks: name, description, owner name, count, copies. Most copied, then newest, as the other tabs. `q` matches the name (decision 16). |
| `POST /api/share/redeem` | signed in | Also takes an `ib_` token (a third branch in `RedeemShareToken`). |

**Files that would change**

- Server:
  - `server/migrations/0209_item_banks.sql` (new)
  - `server/internal/store/item_banks.go` (bank rows, `bankRole`, create, rename, delete, share, duplicate, copy and move, list) and `item_banks_test.go`
  - `server/internal/store/editor_assets.go` (`bankAssetReadable`, the Files lost-access SQL near L818)
  - `server/internal/store/items.go` (bank join near L179)
  - `server/internal/store/account_purge.go` (delete `item_banks` rows rather than questions)
  - `server/internal/store/share.go` (`ListPublicBanks`)
  - `server/internal/store/share_link.go` (redeem for `ib_`)
  - `server/internal/store/row_caps.go` (bank count and share caps)
  - `server/internal/httpapi/huma_item_banks.go`, `huma_account.go` (Explore route), `item_banks_test.go`, `share_access_test.go`, `explore_paging_test.go`
  - `server/internal/store/share.go` `CloneWorkspace` (L1443), only if decision 15 shares the class bank on clone
- Generated: `src/api/gen/*`
- Frontend:
  - `src/api/itemBanks.ts`, `src/api/hooks.ts`, `src/api/types.ts`
  - `src/features/itemBanks/ItemBankList.tsx` (read-only rows for viewers; select → Copy to bank, Move)
  - `src/features/itemBanks/BankPicker.tsx` (groups, ids)
  - `src/features/itemBanks/AddToBankItem.tsx` (editable banks + New bank)
  - `src/features/itemBanks/WorkspaceBankPage.tsx`
  - new `BanksList`, `BankSettingsDialog` (name, description), `ShareBankDialog` (privacy as the material Share, plus a workspace list with role selects) and `CopyToBankDialog`
  - `src/routes/Learning.tsx` (the Question bank tab becomes the list of banks)
  - `src/features/study/practice/StudyTabsPage.tsx`
  - `src/router.ts` (a `/banks/$bankId` page)
  - `src/routes/Explore.tsx` (Question banks tab)
  - `src/mocks/itemBanks.ts`, `src/mocks/handlers.ts`
  - `messages/en.json`
- Docs:
  - `openwiki/question-bank.md` (Item banks)
  - `openwiki/authorization-permissions-lifecycles.md` (Item banks, Link and public)
  - `openwiki/backend-storage-quota.md`
  - `openwiki/test-catalog.md`
  - `human/question-bank.md`

## 4. Decisions for Epo

1. **Who owns banks.**
   - Canvas: only people; a course reaches a bank through a share [C2][C10].
   - Moodle 5.0: banks are course activities, several per course [M7].
   - Blackboard: several per course [B1]. D2L: one library per course [D1].
   - **Recommendation:** people own banks, plus each class keeps its one class-owned bank (section 2). The alternative, pure Canvas, drops class topics on bank questions. A class would also lose its bank when the teacher who made it deletes their account.
2. **Default bank.**
   - Canvas: none (no source found). Moodle: "Default for <quiz>" per context [M1]. Schoology: Home, which cannot be shared [S2].
   - **Recommendation:** one "My bank" per account. It cannot be deleted or renamed, but can be shared like any other bank.
3. **More than one bank per class.**
   - Moodle 5.0 allows several [M7], as does Blackboard [B1]. D2L has one [D1].
   - **Recommendation:** one. Extra banks are personal banks shared with the class (Canvas).
4. **Folders inside a bank.**
   - Canvas: none [C14]. Blackboard: tags [B1]. Moodle and D2L: folders [M2][D2].
   - **Recommendation:** none (cost in section 2).
5. **Who a bank can be shared with.**
   - Canvas: users, courses, sub-accounts, the whole account [C10][C11]. Commons: Public and groups [C17]. Google Forms imports from forms shared with you [G2].
   - **Recommendation:** a workspace's staff (viewer or editor), a link (viewer), Public in Explore (viewer). Sharing with a person by email waits until there is a need, and then reuses the invite machinery.
6. **Who a workspace share reaches.**
   - Canvas: instructors and TAs, never students [C10].
   - **Recommendation:** owner and editor members, by persisted membership, in both class and personal workspaces. Never viewer members or link/public editors (today's class-bank rule).
7. **What View may do.**
   - Canvas View: read, add to own quizzes, duplicate [C10][C12][C13].
   - **Recommendation:** the same, plus copying questions into banks the viewer edits. The bank shows answer keys to viewers too: public quizzes in Explore already hand out keys through Clone.
8. **Who renames, shares and deletes.**
   - Canvas: anyone with Edit [C10]. Capy workspaces: settings belong to owner and editor members, deletion to the owner.
   - **Recommendation:** the manager only. That is the personal bank's owner, or for a class bank its staff (shares and privacy only; it goes with the class).
9. **Copy operations.**
   - Canvas: move or copy items [C8], duplicate a bank [C9], Add to bank → new bank [C3]. Moodle: Move to [M15]. Kahoot and Quizlet: duplicate [K2][Q1].
   - **Recommendation:** all four in section 2.
10. **File import and export.**
    - Canvas: QTI into an empty bank only, no bank export [C4][C14]. Moodle: XML, GIFT, Aiken [M11][M12]. Blackboard: QTI 2.1 [B1]. D2L: CSV and QTI [D1]. Schoology: QTI and Common Cartridge [S2].
    - **Recommendation:** not now. If wanted later, QTI 2.1 import into a new bank.
11. **Deleting a bank.**
    - Canvas: permanent, assessments keep their items [C11][C14]. Blackboard: permanent [B1].
    - **Recommendation:** permanent after a confirm that states the question count, with no trash. Copies are unaffected.
12. **A duplicate over the caller's quota.**
    - Capy's clone limits refuse the whole copy. Image copies into a quiz drop only unreadable images.
    - **Recommendation:** refuse the whole duplicate with the storage message.
13. **Caps (numbers needed).**
    - Canvas publishes no bank-count limit (no source found). Google Forms caps a form at 300 items [G1].
    - **Proposal:** 50 banks per account (as the combined workspace cap), 20 workspace shares per bank, names of 100 characters, descriptions of 500 (as the workspace description). Keep 2,000 questions per bank.
14. **Topics on bank questions.**
    - Canvas aligns outcomes per item rather than by bank (todo-graded-quizzes.md).
    - **Recommendation:** keep today's rule. Only the class bank's questions carry that class's topics. Elsewhere topics become tags when a question goes in, and are dropped when it goes out to another workspace.
15. **Class clone.**
    - Canvas: copying a course shares its banks with the new course [C10], arriving view-only [C14]. Capy today leaves the bank out.
    - **Recommendation:** share the source class's bank with the new class as viewer, which is Canvas and costs one row.
16. **Explore's bank tab.**
    - Commons: search plus filters [C16]. Capy's Explore has no search.
    - **Recommendation:** the same order as the other tabs, plus a name search box. Turning Explore on (`VITE_FEATURE_EXPLORE`) is its own sign-off.
17. **Copy counter.**
    - **Recommendation:** count duplicates and copy-into-quiz calls per bank, for Explore's order, as `material_clone_counts` does for clones.
18. **/qb move (section 5):** which account owns the two banks; whether figures stay public bank URLs; whether a `sources` column is added for IELTS credits; and accepting what is lost.

## 5. Moving the /qb pilot into two shared banks

**What /qb is today**

- A separate bank database shared by UAT and production, which the production bank page depends on through the ingest host.
- Exams → subjects → topics, ordered by position. The exams have covers and descriptions.
  - HKDSE: one subject, 18 learning units.
  - IELTS: one subject, 7 passage areas (`lab/questions/syllabi`).
- The wiki last recorded the live bank holding 32 questions (round 2).
- Figures are immutable public-bucket URLs paid by the platform, with a flat 4 MiB cap.
- Each question carries `sources` credits (IELTS library excerpts with licences; HKDSE has none). Copying into a quiz merges them into the quiz's provenance (`POST /api/bank/copy`).
- A review workflow: Mark reviewed, global `bank_editors` grants, and comments mailed in a digest.
- Retraction instead of deletion.
- Learner mode: answer-free reads, Check with server grading, `bank_progress`, topic marks, summaries, the landing's progress map, Continue and Finished.
- MCP tools `browse_bank` and `copy_bank_questions`.

**Kept by the move**

- The question content: same format, and it passes the quiz policy.
- The figures, if they stay as public bank URLs. The quiz policy already accepts a copied bank question's URL (`questions.go` L826, `QuizBankAssetsURL`), `RewriteAssetIDs` leaves URL images alone, and nobody's quota is charged.
- Exam name and description become the bank's name and description. Topics become tags.
- Copying into quizzes, now through From question bank.
- Gained: full-text search with typos, Explore discovery, duplicating the bank.

**Lost by the move**

- The exam tree: covers, subject and topic levels, position order (the list becomes newest-first with tag filters), the topic squares and syllabus search.
- All of learner mode, including progress and the map. A learner instead copies questions into a practice quiz, which keeps quiz grading and Study progress.
- The review status, editor grants and comment digest. Editors become a shared `editor` role.
- Retraction semantics.
- One copy for all environments: item banks live in each app database, so the move runs once per environment.
- The credits, unless item bank questions gain `sources`. Without them, copied IELTS questions carry no attribution: that is required for the IELTS passages, and HKDSE has none.
- Two HKDSE topic names exceed the 35-character tag cap and would be cut by `topicTag`:
  - "Exponential and logarithmic functions" (37)
  - "Arithmetic and geometric sequences and their summations" (55)
- The 2,000 cap per bank limits HKDSE's growth.
- The MCP bank tools, unless re-pointed.

**Steps**

1. Land sections 2–3 (banks, sharing, the Explore tab).
2. If credits are kept:
   - Add `item_bank_questions.sources`, written only by the import.
   - Show them in the bank's question view footer.
   - Merge them into the quiz's provenance on copy, porting `bankCopies` and `mergeProvenance` from `huma_bank_progress.go` into `readBankCopies` and the copy routes.
3. Pick the owner account, for example an operator "Capy" account. Make each bank `public`.
4. Add `go run ./cmd/bank to-item-banks --owner <userId>`:
   - Read the syllabus and topics through the reader role, skipping retracted questions.
   - Per exam, create one bank. Insert each question through the store's write path, with validation, tags `[topic label]` and its `sources`, keeping its URL figures.
   - Optionally set `created_at` so newest-first shows topic order.
5. Run it against the UAT and production app databases.
6. Point `lab/questions` publication at the item bank (the same command) instead of `bank publish`, and re-point or drop the MCP bank tools.
7. Remove /qb:
   - `/qb` routes and the sidebar entry (Explore takes its place)
   - `server/internal/bank`, `huma_bank*.go`, `server/bankmigrations`, the bank parts of `server/cmd/bank`
   - the app tables `bank_progress`, `bank_editors` and `bank_comment_notices`, and the digest job
   - the bank database's deploy configuration and docs
   - Keep the public bank asset bucket for as long as any figure URL points at it.

## Later (Epo 2026-12-03)

- Go over the workspace, question bank, quiz and flashcard card designs again.
- Let a question bank, quiz or flashcard set choose a banner (cover), shown over
  its default card look, as workspaces have; "can do later".
- Explore Filter by subject and level, and a verified badge, once items carry a
  subject and an official account publishes.
