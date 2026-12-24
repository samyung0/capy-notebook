# Asset links: who sees a film through the item that shows it

Status 2026-12-24: rules decided by Epo and recorded in
`human/authorization-permissions-lifecycles.md` ("asset links"). Nothing is built.
Written against `b97d270c0` (the "one copy rule" round), by reading the code.
No test or server was run.

Epo's rule (2026-12-24): "if a person is able to link an asset A from another
asset B, whoever can view or edit asset B can view asset A".

## Words

- **Item**: a note, flashcard set, quiz, graded quiz, canvas or bank question.
- **Part**: something that belongs to one item: a picture, audio clip, molecule,
  canvas picture or drawing (`editor_assets`, `drawings`).
- **Linked file**: a file of its own in Files that an item shows. Today only
  Manim films, plus the files attached to an assignment.
- **Card**: a quiz or set placed on a canvas. It opens an item of its own.
- **Manage** a file: you uploaded it, or you own or edit the workspace it is in.
- **Watch** a film: you can only play it (a class student, a visitor).

## 1. What the code does today

| B shows A | A is | Who can make the link | Who opens A through B | A trashed | A hidden | A moved away | Cloning B |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Note, set or quiz shows a film | A file of its own | App picker: that workspace's films, or your own for an item in no workspace. **A save checks nothing**; agents are checked (`CanLinkFilms`) | In a workspace: whoever can open the item, if the film is in the same workspace; else only their own access to the film. Shared item in no workspace: everyone who can open it, if one person owns both | "This film can't be shown"; back on restore | Still plays in the item | Breaks for people outside the new workspace | Uses the same film already there, else copies it, else leaves it out and says so |
| Canvas shows a film card | A file of its own | Picker: that workspace's films. Paste keeps any id. Not checked for people, checked for agents | The reader's own access only | "Can't be opened" | "Can't be opened" for members | "Can't be opened" | A canvas is never cloned |
| Canvas shows a quiz or set card | An item of its own | Workspace canvas: that workspace's. Canvas page: every one you can open | The reader's own access only | "Can't be opened" | "Can't be opened" for members | Quizzes and sets can't move | Same |
| Note holds a quiz or set | Owned by the note | Insert always copies | Whoever can open the note | Goes and returns with the note | Follows the note | Can't move | Copied with the note |
| Graded quiz shows a film | Link (its pictures are its own copies) | Comes with the quiz | Members once they start, and their submitted copy | "Can't be shown", running and submitted attempts too. The app warns before deleting | Plays once started | Breaks; the app warns, except from Add file, Your files | Not cloned |
| Assignment has attached files | Files and items of their own (`assignment_files`) | Staff; same workspace; checked | The reader's own access: **a hidden attachment is left out for members** | Leaves the list; back on restore | Left out | **The attachment is deleted for good, with no warning** (`file_move.go:256`) | Not cloned |
| Graded quiz from a file (its question paper) | A file of its own | Same | Members once they start, also when hidden | "The question paper can't be opened" | Opens after Start | Same silent deletion | Not cloned |
| Bank question shows a film | Owned by the question (its own file row) | Any film you can open; saving copies it | Whoever reads the bank | Can't be trashed; Delete forever only | n/a | Can't move | Copied |
| Slide links a film | A file of its own | Files are view-only since 2026-11-28; chat-made decks only | The reader's own access, trying the deck's workspace's copy first | Can't be shown | Can't be shown | Own access | Deck bytes unchanged |
| Picture, audio, molecule, canvas picture, drawing | Part of one item | Upload or paste; a paste makes a new copy | Whoever can open the item | Goes and returns with the item | n/a | n/a | Copied |
| Uploaded papers and hand-ins | Part of the student's work | The student | The student, and staff once submitted | Can't be trashed | n/a | Can't move | n/a |

Also true today:

- File, item and picture ids are unique across the whole app. An id is enough to
  find the file, its workspace and who pays. It is short (40 random bits) and
  visible in item content, so knowing an id must never be enough to open it.
- A picture taken out of a live note goes to a hidden trash (not within its
  first minute) and is deleted a day later. A picture in a trashed note stays
  for the note's 30 days.
- `hiddenShownFilms` answers "does an item show this film" by reading every
  note, set and quiz of the workspace: about 0.17 s at 400 notes of 100 KB.
- Nothing records which items show a film.

## 2. The rules

Epo decided 2, 3, 6, 8 to 10, 12 and the assignment and canvas parts of 7. The
rest fill the gaps: they keep today's behaviour or follow from his answers, and
he has not answered them one by one.

1. **Parts are never linked.** A pasted or cloned picture is a new copy that
   belongs to the new item. So whoever opens the item always sees its pictures,
   and trashing one note never takes a picture out of another.
2. **Who may link a film: people who manage it.** You uploaded it (also if you
   lost the workspace since), or you own or edit the workspace it is in. The
   item can be any item you may edit, in any workspace or none.
3. **Whoever can open the item can play the film in it.** Members, students,
   people with the link, and signed-out visitors where the item is public. It
   does not matter that the film is hidden, or that its workspace is private.
4. **They get the film in that item and nothing else.** Not its page in Files,
   its workspace's name, a place in lists, search, chat or Recent, Clone to…, or
   other items that show it. A person who can play a film can save it, as with
   any web video, so this is not copy protection.
5. **A link must be made by someone allowed to.** The server records it when the
   film is picked, pasted, cloned or written by an agent. A film id that got
   into an item any other way opens nothing: it plays only for people who can
   open that film themselves.
6. **How long it lasts:** until the film is taken out of the item,
   or the film is trashed or deleted. The linker leaving, the film being hidden,
   or its workspace turning private does not end it.
7. **One step only.** A film holds no links, so there are no chains or loops. A
   quiz inside a note belongs to the note, so its films open with the note. A
   quiz or set card on a canvas opens for people who can open that quiz: a
   hidden quiz may be next week's test. Anything attached to a posted assignment
   (file, note, quiz, set) opens for the members who have it, hidden or not; a
   draft opens nothing, and a question paper waits for Start.
8. **Trash, restore, delete.** In the trash the film shows "This film can't be
   shown" everywhere, and restoring brings it back everywhere. Before trashing
   or deleting a film, or deleting its workspace, the dialog says what shows it:
   titles for items you can edit, a count for the rest: *Shown in "Waves" and 1
   private file*. When the film owner's account is closed or suspended, it stops
   showing, as today.
9. **Moving a film breaks nothing.** Items that show it keep showing it, so a
   move asks nothing. A moved file also stays attached to its assignments.
10. **Copies and pastes:** if you manage the film, your copy links
    the same film. If you can only watch it, your copy gets its own film file,
    charged to you, as today. See the table below.
11. **Graded quizzes** keep linking their films, submitted copies included. A
    member still sees nothing before Start.
12. **Agents** follow the rules of the person they act for. MCP still refuses
    every film of a graded quiz that is live for that member, and
    `get_assignment` still shows a member none of its files (`human/mcp.md:44`).
13. **Storage.** A link costs nothing. The film stays charged to whoever pays
    for it now. A copy is charged to whoever copies.

### Where Epo's rule needs a limit

- "Able to link" has to mean *manages the film*. If it meant *can open it*, a
  student could put a class film in a public note and open it to everyone.
- It cannot cover pictures (rule 1) or quiz cards (rule 7).
- A linked film lives and dies in its own workspace. People in the other one
  can't restore it. Deleting a workspace deletes its films at once, with no
  trash, so the warning in rule 8 matters most there.
- Clones by people who don't manage the film, and bank questions, still need a
  copy. So most of the copy code stays.

## 3. Copying or moving the item

| Case | Point at another copy | Copy the film | Leave the link | Decided or kept |
| --- | --- | --- | --- | --- |
| Paste or clone, same workspace | Nothing to point at | Second charge for nothing | Works | **Leave** (as today) |
| Paste or clone to another workspace, you manage the film | Only if a copy happens to be there | Safe if the first workspace goes; charged again; one more file in the list | Works through rule 3; ends if the original goes | **Leave**, with the delete warning (today: copy) |
| Paste or clone, you can only watch it | As today, if it is there | Works; charged to you | You may not open it to others | **Copy** (as today) |
| Clone a whole workspace | Its films are cloned with it, so point at those | For a film from elsewhere you can only watch | For a film from elsewhere you manage | **Point at the clone's own films** (as today); elsewhere as the rows above |
| Quiz to graded quiz, same workspace | n/a | Second charge per publish | Works | **Leave** (as today) |
| Bank question to quiz, quiz to bank | Use the same film already in the workspace (as today) | Works | A bank question's film is deleted with the question, at once | **Point or copy** (as today) |
| Move a film | n/a | n/a | Works once links are recorded | **Leave** (today: breaks) |
| Move a note, set or quiz | n/a | n/a | Works: the record names the item, not its place | **Leave**. No such move exists today |

## 4. Recording links

A table is needed for access, not only for the dialog: across workspaces the
server must know that someone allowed to made the link.

`file_links`: `file_id`; the item (`material_id` or `assignment_id`); `opens`
(the linker managed the film then); `linked_by`; `shown` (the last save shows
it); `created_at`. One row per item and film. It goes when either is deleted
for good. The film's workspace is not stored: it can change, and the file row
has it.

| Step | How |
| --- | --- |
| Opening a film through an item | The caller can open the item, and a row says `opens` and `shown`. Two small lookups instead of reading the workspace. The route exists (`GET /api/materials/{id}/films/{fileId}`) and the app already falls back to it |
| A link is made in a note | The paste check that runs today knows who wrote it (`AdoptFilms`). It writes the row at once instead of copying |
| In a quiz or set | Their live rooms have no such check. In the same workspace the save can write the row, since only people who manage its films edit there. From another workspace the app asks a small new route when a film is picked or pasted |
| Create, clone, bank to quiz, agent write | In the same transaction |
| Keeping `shown` right | On each save, beside `pruneMaterialAssetsTx`, which has two callers. A live note is saved 30 s after the last edit and at most every 5 min while typing (code defaults), so a film just taken out can open for up to that long |
| Undo, version restore | Rows are kept and `shown` turns back on, so the link works again whoever undoes it |
| Graded quizzes | Publish and republish write rows for the assignment and never remove them, so submitted copies keep their film |
| Canvases | The server never sees a canvas's cards today. Its room must send their ids first |
| Items that exist | Filled once from stored content; an unchanged note skips the save step |

What other apps do (checked 2026-12-24 in their docs or source):

- **Canvas** records which page or quiz embeds a file, only when the author may
  edit that file, and then checks the page instead of the file. Its flag is off
  by default in the source. It leaves out files of another course.
- **Moodle** opens a linked file with the place that shows it. Deleting the
  original warns with the number of links and turns each into a real copy first.
  Places you can't see are listed as undisclosed.
- **Google Slides** checks the video's own sharing and asks the author to widen
  it. Linked charts show to every reader.
- **Google Classroom** lets students view attached files. Reusing a post links
  the same files unless "new copies" is ticked.
- **Contentful** and **Confluence** warn when something still links to what you
  delete.

## 5. Recorded decisions this changes

| Where | Says | Becomes |
| --- | --- | --- |
| `human/authorization-permissions-lifecycles.md:185` | a single clone "copies each film it links as an ordinary file next to the copy" | Only when the cloner doesn't manage the film |
| `:188` | every copy "uses the film or picture already there, else copies it charged to whoever copies"; "A pasted film becomes a file of the workspace it is pasted into" | Same. Pictures unchanged |
| `:189` | "deleting or moving a film a published graded quiz shows asks for confirmation" | Deleting asks for any item; moving asks nothing |
| `:191` | a hidden film plays "inside any note, flashcard set or quiz of its workspace" | Of any workspace, and shared canvases |
| `:180`, `human/films.md:26` | shared items play films of "the owner's", "owned by the note owner" | Any film linked by someone who manages it |
| `human/frontend/plate-editor.md:568` | "can't be shown" when "the reader can't read it" | Only when it is gone |
| `human/frontend/plate-editor.md:702` | a card's film "is picked from the set's workspace films, or the user's own" | Also films you manage elsewhere |
| `human/test-catalog.md:46` | agents: "same-workspace film lands, another workspace's is refused" | Lands when the user manages it |

Kept as they are: "Same as pictures" (`:187`) for people who only watch; "Blocks
deleted" (`:192`); bank films owned by their question
(`human/question-bank.md:306`); "Use the one there" (`:307`, `:314`); slide films
(`human/decks.md`, 2026-12-22); graded quizzes link rather than copy (`:189`);
MCP's hold during a live quiz (`human/question-bank.md:312`).

## 6. Stages

Line counts are estimates, tests not counted.

1. **Record links, open films through the item.** The table, its fill, the save
   hook, and the item's route for workspace items and attempts. People see: a
   moved film keeps playing where it was shown. Removed: `hiddenShownFilms`,
   `standaloneShowsFilm`, the hidden-film branch of `FileReadRole`, the move
   warning. About 350 lines added, 150 removed.
2. **Link across workspaces.** Paste and clone keep the link when you manage the
   film. The film picker also offers your films from other workspaces (mock
   first). Agents too. `AdoptFilms` and the clone copy only for people who can
   only watch. About 200 added, 80 removed.
3. **"Shown in" before deleting.** The trash, delete and delete-workspace dialogs
   name the items (mock first). Replaces the text search of
   `GradedQuizzesShowing`.
4. **Assignments and canvases.** Attachments open for whoever has the assignment
   and stay when the file moves (`assignment_files` already records them, so this
   part needs no other stage). Canvas film cards, once canvas rooms send their
   card ids.
5. **Later, only if wanted.** A film's "Shown in" list with a way to stop it
   there; offering to move a film instead of deleting it.

What stays: `planFilms`, `copyFilmsTx` and the "left out" messages, for banks,
workspace clones and people who can only watch.

## 7. The one copy rule round (`b97d270c0`)

On hold off main since 2026-12-24, by Epo's word, until these rules were decided.
Main (`82b7cd18d`) copies films in clones and bank copies, but a pasted film
keeps its old link, and a hidden film plays only in quizzes.

| Part of the round | Under the new rules |
| --- | --- |
| One shared copy decision (`planFilms`) for clones, banks and pastes | **Stays.** Banks, workspace clones and people who can only play the film use it. Stage 2 adds one check before it: keep the link when the copier manages the film |
| Left-out films, pictures and clips named (`leftOut.ts`, `droppedAssets`, per-file limits) | **Stays** |
| Pictures and clips: every paste and clone | **Stays** |
| Bank picker's check on Next, question numbers, bank move storage | **Stays** |
| Drawing picture count, new quiz canvas check | **Stays** |
| A clone gates films after pictures; a workspace clone goes on without films that don't fit | **Stays** |
| A quiz or set inserted or pasted into a note (`embedded.go`) | **Changes** in stage 2: its films keep their link when the paster manages them |
| A single clone's films | **Changes** in stage 2, the same way |
| A pasted film (`AdoptFilms`, the Rust pass) | **Changes** in stage 2: links for managers, copies for the rest. Dropping what can't be taken stays |
| A hidden film plays in its workspace's items | **Stays as behaviour, its code goes** in stage 1: `hiddenShownFilms` and `standaloneShowsFilm` become a lookup |
| Warning before deleting (`filmWarning.ts`, `GradedQuizzesShowing`, MCP's `shown_in_graded_quizzes`) | **Changes** in stage 3: any item, any workspace. The dialog plumbing stays |
| Warning before moving (`MoveFileDialog.tsx`) | **Goes** in stage 1, once a moved film keeps playing |

Its open findings:

| Finding | Do |
| --- | --- |
| SR-M1, no warning when moving from Your files | No fix if stage 1 follows. Until then a move there still breaks the film silently |
| SR-L3, a pasted film keeps its old link if the note saves first | Closed by stage 2: the paste check asks the record, not the saved note. For a manager that link is then the right answer |
| SR-L1, L2, L4, L5 | Not affected by these rules. Fix with the round |

**Order proposed:** land the round first, with SR-L1, L2, L4 and L5 fixed, then
stage 1, then 2 and 3. Stage 1 replaces code that exists only in the round, and
most of the round stays. The cost: until stage 2, a pasted film is
copied and charged, as Epo decided on 2026-12-23. There are no production users.
The other way, holding the round until stage 2 is ready, avoids that but keeps
118 changed files off main meanwhile. Lifting the hold is Epo's call.

## 8. Before building

- The new table's migration is the next free number when it lands (0229 now).
- The move warning goes in the same change that keeps moved films playing.
- Mocks for Epo: the delete dialogs (stage 3) and the film picker (stage 2).
- Not asked, left as today: attaching a file from another workspace to an
  assignment; films on slides; account closing.
