//! Pure yrs helpers shared by note rooms (`notes`), source rooms (`sources`)
//! and the server: no I/O, no clocks. Ports of the Node server's `officeRoots.ts`
//! (`inspectUpdate`), `yjsUpdateMessage.ts` (`yjsUpdateContainsChanges`),
//! and `scratchDoc.ts`, plus the delta rows, the replay of delta saves
//! (DESIGN.md section 3), the in-place collection of a folded state ([gc])
//! and the live Undo of server edits ([undo]).

use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::Arc;

use yrs::block::{ClientID, Item, ItemContent, UpdateParent};
use yrs::updates::decoder::Decode;
use yrs::updates::encoder::Encode;
use yrs::{
    BranchID, Doc, ID, IdSet, OffsetKind, Options, ReadTxn, StateVector, Store, Transact, Update,
    UpdateBlock,
};

/// The server-owned contributor marker map every room carries (DESIGN.md 2).
pub const CONTRIBUTORS_ROOT: &str = "__capy_pending_contributors";

#[derive(Debug, thiserror::Error)]
pub enum UpdateError {
    #[error("malformed yjs update: {0}")]
    Decode(String),
    /// A type nested more than this deep below its root ([MAX_DEPTH],
    /// [nesting]): a note refuses it as its own depth limit.
    #[error("malformed yjs update: a type nested more than {0} deep")]
    Nested(u32),
    /// Placing the update would cost its room more than its work allows: a
    /// board's [MAX_WORK], another room's [ROOM_WORK].
    #[error("update would take more steps to place than its room allows")]
    Costly,
    /// Decoding it would take more than the memory it was given
    /// ([MESSAGE_MEMORY], [GROUP_MEMORY]).
    #[error("update would take more memory to read than its size allows")]
    Memory,
}

/// The integration work, counted by yrs itself, an update may cost the room
/// (Epo, 2026-10-08): a step per item a conflict scan passes or per step of a
/// map key's walk, per 128 blocks a split or merge moves and per 64 blocks the
/// struct picker scans, about 85 ns of work each in release (the fork's
/// `TransactionMut::limit_work`): a million is about 90 ms, so large real
/// offline bundles pass (raised from 100,000 the same day).
pub const MAX_WORK: u64 = 1_000_000;

/// The steps of the walks admission takes over an update and its room
/// before yrs applies it (resolving origin chains, scanning neighbours), per
/// thread. Tests read it to catch a walk that turned quadratic by its count,
/// not its time (Epo, 2026-10-08: security regressions count work).
pub mod steps {
    use std::cell::Cell;

    /// The walk a step belongs to, so a test can floor each one: a walk
    /// whose step went missing then fails it (REVIEW3 N1).
    #[derive(Clone, Copy, Debug)]
    pub enum Walk {
        /// `inspect`'s passes over the update's structs ([crate::within_clocks]
        /// and its order check).
        Structs,
        /// [crate::applies_inline]'s count of the update's structs.
        Inline,
        /// `inspect`'s walk from a held reference up to its root.
        Holders,
        /// `inspect`'s resolution of each new struct's container.
        Containers,
        /// The small-edit check's walk over the room blocks a deletion covers.
        Deletions,
        /// A probe of [crate::Incoming::deletes]'s binary search.
        DeleteLookup,
        /// The notes content check's resolution of each new item.
        Content,
        /// The growth bound's walk from a held type to the content root.
        Ancestry,
        /// The growth bound's placement of each new item.
        Placement,
        /// The growth bound's walk over the room blocks the update deletes.
        DeleteRanges,
        /// The growth bound's re-pricing walk over a held text.
        Reprice,
        /// The growth bound's walk to each new item's held sides.
        Sides,
        /// The growth bound's walk over hidden units between two sides.
        Adjacent,
        /// The growth bound's walk to the visible unit beside a position.
        Beside,
        /// The notes key checks' lookups of an element's entries, and their
        /// walk along the entries an update writes under one key.
        Entries,
        /// An item room's exact check and counted bounds: each entry they
        /// visit (live-items, REVIEW1 S2).
        Exact,
    }

    const WALKS: usize = Walk::Exact as usize + 1;

    thread_local!(static STEPS: [Cell<u64>; WALKS] = const { [const { Cell::new(0) }; WALKS] });

    /// Counts one step of `walk`.
    #[inline]
    pub fn step(walk: Walk) {
        STEPS.with(|steps| {
            let count = &steps[walk as usize];
            count.set(count.get().wrapping_add(1));
        });
    }

    /// The steps counted on this thread since the last call, per walk.
    pub fn take() -> Steps {
        Steps(STEPS.with(|steps| std::array::from_fn(|walk| steps[walk].replace(0))))
    }

    pub struct Steps([u64; WALKS]);

    impl Steps {
        pub fn total(&self) -> u64 {
            self.0.iter().sum()
        }

        pub fn of(&self, walk: Walk) -> u64 {
            self.0[walk as usize]
        }
    }
}

/// The most structs, and delete ranges, of a small edit.
pub const SMALL_EDIT: usize = 16;

/// The deepest any room nests a type (a root's own content is 1), refused
/// past that before anything recurses through nested types ([nesting]). yrs
/// and the room's own reads walk nested types by recursion in places (Undo's
/// restore of a parent, a value's JSON); a crafted chain of thousands
/// overflowed a worker's 2 MiB stack, which aborts the process. A resource
/// bound like the size caps, no rule on content. Editors' deepest, measured
/// 2026-12-02 (`bench/collaboration/scripts/admission-latency capacity`): a
/// note 17 (Plate's own limit 16, under its root), a quiz room 7, a board 5,
/// a flashcard set 2, a seeded DOCX, XLSX or PPTX file 2.
pub const MAX_DEPTH: u32 = 64;

/// The largest single update any room takes, from a socket, a draft send or
/// an agent or content-API write (Epo 2026-10-18): the byte burst of a
/// user's allowance. Clients send in pieces of at most 2 MiB; a 5 MiB Pro
/// photo is the largest piece that cannot be split.
pub const MAX_UPDATE_BYTES: usize = 8 * 1024 * 1024;

/// The most memory one message a client sent may take decoded (Epo
/// 2026-12-28), estimated as it is decoded ([decode_within]): an update holds
/// from 1 to about 27 times its bytes in editors' own 2 MiB edits (typing and
/// pictures the least; notes' tables 44 MB, sets of one-letter cards 54 MB).
/// Its writer sends one over it again in smaller pieces, as a group
/// ([GROUP_MEMORY]). A stored state has no such limit.
pub const MESSAGE_MEMORY: usize = 50_000_000;

/// The most memory a group's pieces may take decoded together, and their
/// whole (Epo 2026-12-28): a note's largest group (4 MiB) of the densest
/// edit measured, one-letter cards, takes 108 MB.
pub const GROUP_MEMORY: usize = 110_000_000;

/// The highest clock an update may reach for any client, as a struct's end
/// or a deleted range's. A client's clocks count the units it ever wrote, and
/// no editor writes near 2^30 of them; a GC or skip struct and a deleted
/// item claim any number in a few bytes, so size does not bound them. yrs
/// adds a clock and a length unchecked: two such structs wrapped a client's
/// clock in a release build and left a room whose stored state no longer
/// loaded. Held here, no sum of a clock and a length an admitted update
/// causes comes near `u32::MAX`.
pub const MAX_CLOCK: u32 = 1 << 30;

/// A struct's client, first clock and length.
fn span(block: &UpdateBlock) -> (ClientID, u32, u32) {
    match block {
        UpdateBlock::Item(item) => (item.id().client, item.id().clock, item.len()),
        UpdateBlock::Gc(range) | UpdateBlock::Skip(range) => (range.client, range.clock, range.len),
    }
}

/// A struct's client and the clock after its last unit. The sum saturates:
/// checks that run before [inspect] refuses a struct past [MAX_CLOCK] read it
/// too.
pub fn struct_end(block: &UpdateBlock) -> (ClientID, u32) {
    let (client, clock, len) = span(block);
    (client, clock.saturating_add(len))
}

/// The clock after `item`'s last unit, saturating as [struct_end] does.
fn item_end(item: &Item) -> u32 {
    item.id().clock.saturating_add(item.len())
}

/// Refuses a struct or a deleted range of `update` ending past [MAX_CLOCK],
/// and a client's deleted ranges out of clock order or overlapping. Every
/// honest writer sends them ascending and disjoint (Yjs sorts and merges a
/// delete set before it writes one, yrs keeps its sets so); yrs's decoder
/// keeps them as written, and its lookups search them as sorted: an
/// unsorted set would read as deleting less than yrs then deletes.
pub fn within_clocks(update: &Update) -> Result<(), UpdateError> {
    for block in update.blocks() {
        steps::step(steps::Walk::Structs);
        let (client, clock, len) = span(&block);
        if clock.checked_add(len).is_none_or(|end| end > MAX_CLOCK) {
            return Err(UpdateError::Decode(format!(
                "struct {clock} of client {client} ends past clock {MAX_CLOCK}"
            )));
        }
    }
    for (client, ranges) in update.delete_set().iter() {
        let mut end = 0;
        for range in ranges.iter() {
            // A range whose end yrs's decoder wrapped ends before its start.
            if range.end < range.start || range.end > MAX_CLOCK {
                return Err(UpdateError::Decode(format!(
                    "a deletion from {} of client {client} ends past clock {MAX_CLOCK}",
                    range.start
                )));
            }
            if range.start < end {
                return Err(UpdateError::Decode(format!(
                    "the deletions of client {client} overlap or go back in clock order"
                )));
            }
            end = range.end;
        }
    }
    Ok(())
}

/// Whether `incoming` is a small edit the room applies directly, without a
/// trial (Epo, 2026-10-08): structs of one client, at most [SMALL_EDIT] of
/// them and of delete ranges, each an item placed where its conflict scan can
/// pass only the edit's own items: right after its origin as the room holds
/// it (its right origin the room's next unit, or the first of a sequence with
/// no origin), into a sequence or map key the room holds empty, into a type
/// the edit creates, or after an earlier struct of the edit, before what that
/// one was written before. Its scans then pass at most [SMALL_EDIT] squared
/// items and it splits at most two held items per struct.
///
/// Only what the room lacks counts (Epo, 2026-10-08): structs it holds and
/// deletions it holds already are no work for yrs, and a reconnect's
/// catch-up repeats the document's whole delete set.
fn small_edit<T: ReadTxn>(txn: &T, incoming: &Incoming) -> bool {
    let state = txn.state_vector();
    few_new_deletions(txn, &state, incoming) && few_placed_structs(txn, &state, incoming)
}

/// [small_edit]'s rule for the update's structs.
fn few_placed_structs<T: ReadTxn>(txn: &T, state: &StateVector, incoming: &Incoming) -> bool {
    let update = incoming.update();
    let lacking = |id: &ID, len: u32| id.clock.saturating_add(len) > state.get(&id.client);
    let mut client = None;
    let mut structs = 0;
    for block in update.blocks() {
        let UpdateBlock::Item(item) = block else {
            return false;
        };
        if !lacking(item.id(), item.len()) {
            continue;
        }
        structs += 1;
        if structs > SMALL_EDIT || client.is_some_and(|c| c != item.id().client) {
            return false;
        }
        client = Some(item.id().client);
    }
    let held = |id: &ID| id.clock < state.get(&id.client);
    let store = txn.store();
    // The unit after `id` as the room holds it (None past the end), unless
    // the room collected it.
    let room_next = |id: &ID| -> Option<Option<ID>> {
        let item = store.get_item(id)?;
        let start = item.id();
        // Held, so within the room's clocks.
        if id.clock + 1 < start.clock + item.len() {
            return Some(Some(ID::new(id.client, id.clock + 1)));
        }
        Some(item.right().map(|right| *right.id()))
    };
    incoming.items().all(|item| {
        if !lacking(item.id(), item.len()) {
            return true;
        }
        let origin = item.origin().copied();
        let right_origin = item.right_origin().copied();
        match (origin, right_origin) {
            (Some(origin), right) if held(&origin) => {
                right.is_none_or(|right| held(&right)) && room_next(&origin) == Some(right)
            }
            // The first of a sequence (not a map key: yrs would walk its values).
            (None, Some(right)) if held(&right) => store.get_item(&right).is_some_and(|first| {
                *first.id() == right && first.left().is_none() && first.parent_sub().is_none()
            }),
            (Some(origin), right) => incoming.item_at(&origin).is_some_and(|earlier| {
                // `earlier` holds the origin, so its end is past that clock.
                let last = item_end(earlier) - 1;
                (origin.clock == last && right == earlier.right_origin().copied())
                    || right.is_some_and(|right| {
                        right.client == origin.client
                            && right.clock == origin.clock.saturating_add(1)
                            && right.clock <= last
                    })
            }),
            (None, Some(_)) => false,
            (None, None) => match item.update_parent() {
                UpdateParent::Item(parent) if !held(parent) => true,
                UpdateParent::Item(parent) => store
                    .get_item(parent)
                    .and_then(|parent| match parent.content() {
                        yrs::block::ItemContent::Type(branch) => Some(empty(
                            yrs::branch::BranchPtr::from(&**branch),
                            item.parent_sub(),
                        )),
                        _ => None,
                    })
                    .unwrap_or(false),
                UpdateParent::Root(name) => BranchID::get_root(txn, &**name)
                    .is_none_or(|branch| empty(branch, item.parent_sub())),
                _ => false,
            },
        }
    })
}

/// An update past this many bytes is admitted and applied off a server's
/// async workers even when it is a small edit (REVIEW3 S1): structs and
/// deletions the room holds cost no trial, but reading them does.
pub const INLINE_BYTES: usize = 64 * 1024;

/// Whether a server may admit and apply `incoming` inline on its async
/// workers: at most [INLINE_BYTES], at most [SMALL_EDIT] structs counting
/// the ones the room holds (a step each it looks at), a small edit, so no
/// trial on a copy, and no held type with content deleted
/// ([deletes_held_content]). Anything else goes to the blocking pool while
/// the room waits.
pub fn applies_inline<T: ReadTxn>(txn: &T, incoming: &Incoming, bytes: usize) -> bool {
    if bytes > INLINE_BYTES {
        return false;
    }
    let mut structs = 0;
    for _ in incoming.update().blocks() {
        steps::step(steps::Walk::Inline);
        structs += 1;
        if structs > SMALL_EDIT {
            return false;
        }
    }
    let state = txn.state_vector();
    small_edit(txn, incoming) && !deletes_held_content(txn, &state, incoming)
}

/// Whether `incoming` deletes a held type that holds content, by a deleted
/// range or by writing its map key again: yrs deletes all of that content
/// with it, however much the update names. An editor deleting a block, a
/// slide or a cell's map does so; a crafted update deletes a type holding a
/// whole document in a few bytes. Each room block a range covers is a step;
/// past [MAX_WORK] of them the answer is yes, as [few_new_deletions] stops.
fn deletes_held_content<T: ReadTxn>(txn: &T, state: &StateVector, incoming: &Incoming) -> bool {
    let holds_content = |item: yrs::block::ItemPtr| match item.content() {
        ItemContent::Type(branch) if !item.is_deleted() => {
            let branch = yrs::branch::BranchPtr::from(&**branch);
            branch.start().is_some() || branch.map_items().next().is_some()
        }
        _ => false,
    };
    let store = txn.store();
    let mut walked = 0u64;
    for (client, ranges) in incoming.delete_ranges() {
        let held = state.get(client);
        for &(from, to) in ranges {
            if from >= held {
                continue;
            }
            for (_, item) in store.blocks_in(client, from..to.min(held)) {
                steps::step(steps::Walk::Deletions);
                walked += 1;
                if walked > MAX_WORK || item.is_some_and(holds_content) {
                    return true;
                }
            }
        }
    }
    incoming.items().any(|item| {
        item_end(item) > state.get(&item.id().client)
            && replaced(txn, state, item).is_some_and(holds_content)
    })
}

/// Whether at most [SMALL_EDIT] of the update's delete ranges delete
/// something the room does not hold deleted already (or collected), each
/// read by [covered]: past [MAX_WORK] steps the answer is no, and the update
/// takes the trial, as any large one does. The ranges as written, as yrs
/// applies them (each splits the room where it starts and ends): touching
/// ranges count apart, though an editor never writes them. [placing] reads
/// the same in its own walk.
fn few_new_deletions<T: ReadTxn>(txn: &T, state: &StateVector, incoming: &Incoming) -> bool {
    let store = txn.store();
    let (mut fresh, mut spent) = (0, 0u64);
    for (client, ranges) in incoming.update().delete_set().iter() {
        for range in ranges.iter() {
            match covered(store, state.get(client), client, range, &mut spent) {
                Covered::Deleted => {}
                Covered::Fresh(..) => {
                    fresh += 1;
                    if fresh > SMALL_EDIT {
                        return false;
                    }
                }
                Covered::Unread => return false,
            }
        }
    }
    true
}

/// How far the walk of one deleted range over the room got.
enum Covered {
    /// The room holds all of it deleted (or collected): it deletes nothing.
    Deleted,
    /// It deletes something from this clock on: the live item the room
    /// holds there, or nothing read (the range runs past what the room
    /// holds).
    Fresh(u32, Option<(yrs::block::BlockRange, yrs::block::ItemPtr)>),
    /// `spent` reached [MAX_WORK] first.
    Unread,
}

/// Walks a deleted range of `client` (the room holding its clocks below
/// `held`) up to the first block the room does not hold deleted, a step of
/// `spent` per room block.
fn covered(
    store: &Store,
    held: u32,
    client: &ClientID,
    range: &std::ops::Range<u32>,
    spent: &mut u64,
) -> Covered {
    if range.end > held {
        return Covered::Fresh(range.start, None);
    }
    let mut clock = range.start;
    while clock < range.end {
        if *spent >= MAX_WORK {
            return Covered::Unread;
        }
        steps::step(steps::Walk::Deletions);
        *spent += 1;
        match store.get_block_range(&ID::new(*client, clock)) {
            Some((block, Some(item))) if !item.is_deleted() => {
                return Covered::Fresh(clock, Some((block, item)));
            }
            Some((block, _)) => clock = block.clock + block.len,
            None => return Covered::Fresh(clock, None),
        }
    }
    Covered::Deleted
}

/// Whether the room holds nothing at a map key of `branch` (or, without a
/// key, in its sequence).
fn empty(branch: yrs::branch::BranchPtr, key: Option<&Arc<str>>) -> bool {
    match key {
        Some(key) => branch.entry_item(key).is_none(),
        None => branch.start().is_none(),
    }
}

/// The first unit of each struct a document holds pending.
fn pending_ids<T: ReadTxn>(txn: &T) -> Vec<ID> {
    let Some(pending) = txn.store().pending_update() else {
        return Vec::new();
    };
    pending
        .update
        .blocks()
        .map(|block| match block {
            UpdateBlock::Item(item) => *item.id(),
            UpdateBlock::Gc(range) | UpdateBlock::Skip(range) => ID::new(range.client, range.clock),
        })
        .collect()
}

/// What every room counts of an update's work, in one budget of steps: what
/// its splits copy and walk, the hops of the walk from each new struct to its
/// root ([HOPS]), the deleted ids that content it deletes unnamed may move
/// ([MOVES]), and yrs's own steps ([YRS_STEP] each). A canvas's board holds
/// it to [MAX_WORK] ([inspect_bounded]); every other room to [ROOM_WORK]
/// ([inspect]), with yrs's own steps still at most [MAX_WORK]. Uncounted:
/// what an update costs by its own size, the room's copy for the trial, and
/// the deleted ids that named deletions move.
///
/// Units of a held text one step of [MAX_WORK] pays yrs to copy when it
/// splits the text's item, and to walk to the cut. yrs counts a split as one
/// step whatever its item holds, but it copies both halves of the content
/// and counts UTF-16 units from the start of the piece. So 320,000
/// one-character deletions out of one text of 640,000 characters held a room
/// for 27 s under the limit, and 10,000 characters typed inside a text of a
/// million for 9 s. Measured in release (2026-11-18): up to 0.12 ns a unit
/// copied in ASCII text and 1.3 ns a unit walked, so a step is about 24 ns
/// of it and a million about 25 ms.
const SPLIT_COPY: u64 = 192;
const SPLIT_WALK: u64 = 16;
/// Text that is not ASCII costs this many times more to copy (yrs counts
/// its UTF-16 units again for each half): up to 0.7 ns a unit.
const SPLIT_WIDE: u64 = 6;
/// Values of a held list one step pays yrs to clone when it splits the
/// list's item (up to 4 ns each).
const SPLIT_VALUES: u64 = 4;
/// The most steps of splits in a small edit: about 1.5 ms.
const SMALL_SPLITS: u64 = 1 << 16;
/// Steps of a bounded room's budget one step of yrs's own count costs: a
/// conflict scan's step is about 70 ns in the trial and 70 ns again when
/// the room applies the update (release, 2026-11-18).
const YRS_STEP: u64 = 3;
/// Holders [inspect] passes on its walks to the roots per step of a bounded
/// room's budget.
const HOPS: u64 = 16;
/// Entries of a transaction's deleted ids yrs moves per step of a bounded
/// room's budget: it keeps them sorted in a list, so each id that lands out
/// of order moves those after it, about 0.16 ns each, in the trial and
/// again when the room applies the update.
const MOVES: u64 = 256;

/// The work a note, item or source room lets one update cost it, in steps of
/// the board's count ([SPLIT_COPY]): about 2 s of a server's time for the
/// trial and the apply ("Cap at 2 s", Epo 2026-12-02). Calibrated in release
/// on an M1 (`admission-latency capacity`, 2026-12-02): updates whose cost
/// the count carries took 27 to 38 ns a step for both, the most for text
/// that is not ASCII. A host taken as 3 times slower (UAT's 2 vCPUs under
/// QEMU, assumed from the Mac's 2 to 3 times over the CI runner, not
/// measured there) spends about 115 ns a step, so 17 million steps are
/// about 2 s there and 0.65 s on the M1. Past it an update is refused
/// before its trial, or when yrs's count reaches the rest during the trial,
/// as one past [MAX_WORK] is.
pub const ROOM_WORK: u64 = 17_000_000;

/// How [inspected] holds an update's work.
#[derive(Clone, Copy)]
enum Bound {
    /// A canvas's board: [MAX_WORK] in all, and an edit whose splits pass
    /// [SMALL_SPLITS] or that deletes content unnamed is no small edit.
    Board,
    /// Any other room: this many steps in all ([ROOM_WORK]), yrs's own at
    /// most [MAX_WORK] as before, and a small edit as [small_edit] reads it.
    Room(u64),
}

impl Bound {
    fn cap(self) -> u64 {
        match self {
            Bound::Board => MAX_WORK,
            Bound::Room(cap) => cap,
        }
    }
}

/// The cuts an update makes in the items it splits, per client of the item
/// cut, and what they cost in steps of [MAX_WORK].
///
/// yrs integrates a client's structs in clock order, but another client's
/// may come between them in an order of its own: a struct that refers to
/// another client's goes right after it, so an update can interleave its
/// clients' cuts across one text in rising order, each copying the rest of
/// the text. A struct's cut is therefore priced against the earlier cuts
/// of its own client's structs alone, a piece never smaller than the one
/// yrs splits in any order (an update whose clients cut the same long
/// text is priced up to once per client). Its deleted ranges, which yrs
/// applies after every struct, see every cut.
struct Cuts {
    /// The steps past which the update is refused.
    cap: u64,
    /// Per client of the update's structs, the cuts they made.
    by: HashMap<ClientID, HashMap<ClientID, BTreeSet<u32>>>,
    /// Every cut so far.
    all: HashMap<ClientID, BTreeSet<u32>>,
    /// Per item cut, read once: the bytes of a legacy JSON item.
    read: HashMap<ID, u64>,
    steps: u64,
}

impl Cuts {
    /// yrs splits the live item over `[start, end)` of `client` at `at`, the
    /// piece earlier cuts left around that clock: those of the structs of
    /// client `by`, or every cut for a deleted range (`None`).
    fn cut(
        &mut self,
        by: Option<ClientID>,
        client: ClientID,
        (start, end): (u32, u32),
        content: &ItemContent,
        at: u32,
    ) -> Result<(), UpdateError> {
        if at <= start || at >= end {
            return Ok(());
        }
        let cuts = match by {
            Some(by) => self.by.entry(by).or_default().entry(client).or_default(),
            None => self.all.entry(client).or_default(),
        };
        let from = cuts.range(start..=at).next_back().copied().unwrap_or(start);
        if from == at {
            return Ok(());
        }
        let to = cuts.range(at..end).next().copied().unwrap_or(end);
        cuts.insert(at);
        if by.is_some() {
            self.all.entry(client).or_default().insert(at);
        }
        let (walk, copy) = (u64::from(at - from), u64::from(to - from));
        self.steps += match content {
            ItemContent::String(text) => {
                // ASCII when its bytes are its UTF-16 units (the item's
                // length): no read of the text, which may be megabytes.
                let ascii = text.as_str().len() as u64 == u64::from(end - start);
                let wide = if ascii { 1 } else { SPLIT_WIDE };
                walk / SPLIT_WALK + wide * copy / SPLIT_COPY
            }
            ItemContent::Any(_) => copy / SPLIT_VALUES,
            // Its strings are cloned whole; no editor writes this content.
            ItemContent::JSON(values) => {
                let bytes = *self
                    .read
                    .entry(ID::new(client, start))
                    .or_insert_with(|| values.iter().map(|value| value.len() as u64).sum());
                copy / SPLIT_VALUES + bytes / SPLIT_COPY
            }
            // A deleted run splits in place; every other content is one unit.
            _ => 0,
        };
        if self.steps > self.cap {
            return Err(UpdateError::Costly);
        }
        Ok(())
    }
}

/// What placing an update costs that yrs's own count misses.
struct Placing {
    /// Steps of [MAX_WORK]: the content of each live item the update splits
    /// ([SPLIT_COPY]), one the room holds or one of the update's own.
    splits: u64,
    cascade: Cascade,
    /// [few_new_deletions] of the update, read in this walk.
    few_deletions: bool,
    /// A walk of the deleted ranges stopped at its budget: what the update
    /// deletes past that is unknown.
    unread: bool,
}

/// What yrs deletes along with the held types an update deletes: their live
/// content, and the content of that. An editor's update names all of it in
/// its own deleted ranges; one built by hand need not.
#[derive(Clone, Copy, Default)]
struct Cascade {
    /// The live items of it the update's deleted ranges name.
    named: u64,
    /// Those they do not.
    unnamed: u64,
}

impl Cascade {
    /// Counts the content of `holder`, a held type the update deletes. The
    /// content of a type it names is left to the walk of the ranges, which
    /// reaches that type itself. A step per item.
    fn count(&mut self, holder: yrs::block::ItemPtr, incoming: &Incoming, walked: &mut u64) {
        let mut types = vec![holder];
        while let Some(holder) = types.pop() {
            let ItemContent::Type(branch) = holder.content() else {
                continue;
            };
            let branch = yrs::branch::BranchPtr::from(&**branch);
            let listed = std::iter::successors(branch.start(), |child| child.right());
            for child in listed.chain(branch.map_items().map(|(_, child)| child)) {
                if *walked > MAX_WORK {
                    return;
                }
                steps::step(steps::Walk::Deletions);
                *walked += 1;
                if child.is_deleted() {
                    continue;
                }
                let ID { client, clock } = *child.id();
                if incoming.deletes(&client, clock, item_end(&child)) {
                    self.named += 1;
                } else {
                    self.unnamed += 1;
                    types.push(child);
                }
            }
        }
    }
}

/// The held value of a map key that a new item replaces: yrs deletes it
/// when the item lands, and with it what it holds.
fn replaced<T: ReadTxn>(txn: &T, state: &StateVector, item: &Item) -> Option<yrs::block::ItemPtr> {
    let store = txn.store();
    let held = |id: &ID| id.clock < state.get(&id.client);
    match (item.update_parent(), item.parent_sub()) {
        (UpdateParent::Root(name), Some(key)) => BranchID::get_root(txn, &**name)?.entry_item(key),
        (UpdateParent::Item(parent), Some(key)) if held(parent) => {
            match store.get_item(parent)?.content() {
                ItemContent::Type(branch) => {
                    yrs::branch::BranchPtr::from(&**branch).entry_item(key)
                }
                _ => None,
            }
        }
        // An editor's overwrite: typed after the value before it.
        (UpdateParent::Unknown, _) => {
            let beside = item
                .origin()
                .or(item.right_origin())
                .filter(|id| held(id))?;
            let beside = store.get_item(beside)?;
            beside.parent_branch()?.entry_item(beside.parent_sub()?)
        }
        _ => None,
    }
}

/// yrs splits the live item holding `at` of `client`, if `at` is not its
/// first unit: one the room holds, else one of the update's. `by`: as
/// [Cuts::cut].
fn cut_at(
    cuts: &mut Cuts,
    (store, state, incoming): (&Store, &StateVector, &Incoming),
    by: Option<ClientID>,
    client: ClientID,
    at: u32,
) -> Result<(), UpdateError> {
    let id = ID::new(client, at);
    if at < state.get(&client) {
        return match store.get_block_range(&id) {
            Some((block, Some(item))) if !item.is_deleted() => cuts.cut(
                by,
                client,
                (block.clock, block.clock + block.len),
                item.content(),
                at,
            ),
            _ => Ok(()),
        };
    }
    match incoming.item_at(&id) {
        Some(item) => cuts.cut(
            by,
            client,
            (item.id().clock, item_end(item)),
            item.content(),
            at,
        ),
        None => Ok(()),
    }
}

/// [Placing] of `incoming` against the room, in one walk over its structs
/// and its deleted ranges. yrs cuts an item where a new struct is typed
/// inside it (after its origin, before its right origin) and at each end of
/// a deleted range that falls inside it ([Cuts] prices each). Past `cap`
/// steps of splits the update is refused, before anything applies it.
///
/// A range the room holds deleted cuts nothing (yrs splits no deleted item):
/// each range is read by [covered], so this walk gives [few_new_deletions]
/// too and a reconnect's catch-up, which repeats the whole delete set, is
/// walked once. Past [MAX_WORK] steps of either walk (the ranges', or the
/// live content they delete) what the update deletes is left unread, which
/// keeps it from being a small edit on a board.
fn placing<T: ReadTxn>(
    txn: &T,
    state: &StateVector,
    incoming: &Incoming,
    cap: u64,
) -> Result<Placing, UpdateError> {
    let store = txn.store();
    let mut cuts = Cuts {
        cap,
        by: HashMap::new(),
        all: HashMap::new(),
        read: HashMap::new(),
        steps: 0,
    };
    let room = (store, state, incoming);
    let mut walked = 0u64;
    let mut cascade = Cascade::default();
    for item in incoming.items() {
        if item_end(item) <= state.get(&item.id().client) {
            continue;
        }
        // A value the update also names is reached by the walk of its ranges.
        if let Some(value) = replaced(txn, state, item).filter(|value| {
            let ID { client, clock } = *value.id();
            !value.is_deleted() && !incoming.deletes(&client, clock, item_end(value))
        }) {
            cascade.count(value, incoming, &mut walked);
        }
        let by = Some(item.id().client);
        if let Some(origin) = item.origin() {
            let after = origin.clock.saturating_add(1);
            cut_at(&mut cuts, room, by, origin.client, after)?;
        }
        if let Some(right) = item.right_origin() {
            cut_at(&mut cuts, room, by, right.client, right.clock)?;
        }
    }
    // The walk [few_new_deletions] takes, with its own budget, so both read
    // the same small edit.
    let (mut fresh, mut spent, mut unread) = (0, 0u64, false);
    for (client, ranges) in incoming.update().delete_set().iter() {
        let held = state.get(client);
        for range in ranges.iter() {
            // Past the walk's budget the range is unread: the types it
            // deletes are not walked either.
            let (clock, live) = match covered(store, held, client, range, &mut spent) {
                Covered::Deleted => continue,
                Covered::Fresh(clock, live) => (Some(clock), live),
                Covered::Unread => (None, None),
            };
            unread |= clock.is_none();
            fresh += 1;
            // The types the range deletes, from its first live block on.
            let blocks = clock.map(|clock| store.blocks_in(client, clock..range.end.min(held)));
            for (_, item) in blocks.into_iter().flatten() {
                if walked > MAX_WORK {
                    break;
                }
                steps::step(steps::Walk::Deletions);
                walked += 1;
                if let Some(item) = item.filter(|item| !item.is_deleted()) {
                    cascade.count(item, incoming, &mut walked);
                }
            }
            match live {
                Some((block, item)) => {
                    let span = (block.clock, block.clock + block.len);
                    cuts.cut(None, *client, span, item.content(), range.start)?;
                    if range.end <= span.1 {
                        cuts.cut(None, *client, span, item.content(), range.end)?;
                    } else {
                        cut_at(&mut cuts, room, None, *client, range.end)?;
                    }
                }
                None => {
                    cut_at(&mut cuts, room, None, *client, range.start)?;
                    cut_at(&mut cuts, room, None, *client, range.end)?;
                }
            }
        }
    }
    Ok(Placing {
        splits: cuts.steps,
        cascade,
        few_deletions: !unread && fresh <= SMALL_EDIT,
        unread: unread || walked > MAX_WORK,
    })
}

/// The hops of [inspect]'s walks from each new struct's place up to its
/// root, for a bounded room's budget, refusing a type the update would nest
/// more than `limit` deep (a root's own content is 1 deep; [MAX_DEPTH]).
/// With every admitted type within the limit, no held chain is longer, so
/// the walk from a held item is at most `limit` holders.
///
/// Iterative: an update may chain its own structs to any length.
fn nesting<T: ReadTxn>(
    txn: &T,
    state: &StateVector,
    incoming: &Incoming,
    limit: u32,
) -> Result<u64, UpdateError> {
    let store = txn.store();
    let held = |id: &ID| id.clock < state.get(&id.client);
    let too_deep = || UpdateError::Nested(limit);
    // The depth of the content of each held type, by its item: asked once.
    let mut holders: HashMap<ID, u32> = HashMap::new();
    // How deep a held item sits (none: the room collected its place).
    let mut held_at = |id: &ID| -> Result<Option<u32>, UpdateError> {
        let mut walked: Vec<ID> = Vec::new();
        let mut branch = store.get_item(id).and_then(|item| item.parent_branch());
        let known = loop {
            let Some(holder) = branch.and_then(|branch| branch.item()) else {
                break if branch.is_some() { Some(0) } else { None };
            };
            if let Some(known) = holders.get(holder.id()) {
                break Some(*known);
            }
            walked.push(*holder.id());
            if walked.len() as u32 > limit {
                return Err(too_deep());
            }
            branch = holder.parent_branch();
        };
        let Some(known) = known else {
            return Ok(None);
        };
        let depth = known + walked.len() as u32;
        for (above, id) in walked.into_iter().enumerate() {
            holders.insert(id, depth - above as u32);
        }
        Ok(Some(depth))
    };
    // How deep each of the update's own items lands (none: nowhere the room
    // holds, or a reference cycle).
    let mut own: HashMap<ID, Option<u32>> = HashMap::new();
    let mut hops = 0u64;
    for item in incoming.items() {
        if item_end(item) <= state.get(&item.id().client) {
            continue;
        }
        let depth = match incoming.landing(store, state, item) {
            Landing::Gone => None,
            Landing::At(id) => held_at(&id)?,
            Landing::Chain => {
                // Each link: the item, and how much deeper it sits than the
                // item it refers to (1 below a parent, 0 beside a sibling).
                let mut chain: Vec<(ID, u32)> = Vec::new();
                let mut current = item;
                let mut depth = loop {
                    if let Some(known) = own.get(current.id()) {
                        break *known;
                    }
                    own.insert(*current.id(), None);
                    let (reference, below) = match current.update_parent() {
                        UpdateParent::Root(_) => break Some(0),
                        UpdateParent::Item(parent) => (Some(*parent), 1),
                        UpdateParent::Unknown => {
                            (current.origin().or(current.right_origin()).copied(), 0)
                        }
                        UpdateParent::Branch(_) => (None, 0),
                    };
                    let Some(reference) = reference else {
                        break None;
                    };
                    if held(&reference) {
                        break held_at(&reference)?.map(|depth| depth + below);
                    }
                    match incoming.item_at(&reference) {
                        Some(next) => {
                            chain.push((*current.id(), below));
                            current = next;
                        }
                        None => break None,
                    }
                };
                own.insert(*current.id(), depth);
                for (id, below) in chain.into_iter().rev() {
                    depth = depth.map(|depth| depth + below);
                    own.insert(id, depth);
                }
                depth
            }
        };
        let Some(depth) = depth else {
            continue;
        };
        if matches!(item.content(), ItemContent::Type(_)) && depth >= limit {
            return Err(too_deep());
        }
        hops += u64::from(depth) + 1;
    }
    Ok(hops)
}

/// Whether [inspect] tries an update on a copy, and what it found reading
/// for that.
struct Tried {
    /// The steps of yrs's count the trial may take; none for a small edit,
    /// which takes no trial.
    budget: Option<u64>,
    /// The steps counted before the trial: splits, walks to the roots and
    /// unnamed deletions.
    spent: u64,
    /// [Inspection::unnamed].
    unnamed: bool,
}

/// [Tried] of `incoming` (`hops`: those of [nesting]). What the update's
/// splits, walks and unnamed deletions cost comes off the room's budget
/// ([Bound]), the rest of which yrs's own steps share at [YRS_STEP] each;
/// past it the update is refused untried.
fn tried<T: ReadTxn>(
    txn: &T,
    state: &StateVector,
    incoming: &Incoming,
    hops: u64,
    bound: Bound,
) -> Result<Tried, UpdateError> {
    let cap = bound.cap();
    let placing = placing(txn, state, incoming, cap)?;
    // Each id yrs deletes unnamed may land before every id the transaction
    // deleted so far: at most those the update names and those yrs deletes
    // with them.
    let Cascade { named, unnamed } = placing.cascade;
    let ranges: usize = incoming
        .delete_ranges()
        .map(|(_, ranges)| ranges.len())
        .sum();
    let moved = unnamed.saturating_mul(ranges as u64 + named + unnamed) / MOVES;
    let spent = (placing.splits + hops / HOPS).saturating_add(moved);
    if spent > cap {
        return Err(UpdateError::Costly);
    }
    let unnamed = unnamed > 0 || placing.unread;
    // [small_edit], the rule [applies_inline] reads too: an edit it applies
    // inline takes no trial.
    let few = placing.few_deletions && few_placed_structs(txn, state, incoming);
    let (small, steps) = match bound {
        Bound::Board => (
            few && placing.splits <= SMALL_SPLITS && !unnamed,
            (cap - spent) / YRS_STEP,
        ),
        Bound::Room(_) => (few, ((cap - spent) / YRS_STEP).min(MAX_WORK)),
    };
    Ok(Tried {
        budget: (!small).then_some(steps),
        spent,
        unnamed,
    })
}

/// The room copied and the update applied to the copy, with yrs counting its
/// work (returned with it): past `budget` ([tried]), or with
/// structs of the update the copy still leaves pending (the references
/// [inspect] checked are all held by the room or the update, so they wait on
/// each other in a cycle), the update is refused.
fn trial<T: ReadTxn>(txn: &T, incoming: &Incoming, budget: u64) -> Result<(Doc, u64), UpdateError> {
    let doc = scratch_doc();
    let state = txn.encode_state_as_update_v1(&StateVector::default());
    doc.transact_mut()
        .apply_update(decode(&state)?)
        .map_err(|error| UpdateError::Decode(error.to_string()))?;
    let work = apply_trial(&doc, incoming, budget)?;
    Ok((doc, work))
}

/// Only for a disposable replica. A refusal can leave it partially changed.
fn apply_trial(doc: &Doc, incoming: &Incoming, budget: u64) -> Result<u64, UpdateError> {
    use yrs::error::UpdateError as Refused;
    let update = incoming.update();
    let mut copy = doc.transact_mut();
    // A room never holds pending structs (it drops what it cannot place), but
    // what one holds stays its own.
    let held_pending = pending_ids(&copy);
    copy.limit_work(budget);
    // yrs applies an update by value: the copy takes it re-encoded.
    match copy.apply_update(decode(&update.encode_v1())?) {
        Ok(()) => {}
        Err(Refused::WorkBudgetExceeded(_)) => return Err(UpdateError::Costly),
        Err(error) => return Err(UpdateError::Decode(error.to_string())),
    }
    copy.commit();
    let work = copy.work();
    if work > budget {
        return Err(UpdateError::Costly);
    }
    let cycle = pending_ids(&copy)
        .iter()
        .any(|id| incoming.item_at(id).is_some() && !held_pending.contains(id));
    if cycle {
        return Err(UpdateError::Decode(
            "structs of the update wait on each other in a cycle".into(),
        ));
    }
    Ok(work)
}

/// Decodes a v1 update once, for every check that reads it.
pub fn decode(update: &[u8]) -> Result<Update, UpdateError> {
    decode_within(update, usize::MAX)
}

/// [decode] for an update a client sent: refused ([UpdateError::Memory])
/// before it takes more than `memory` bytes.
pub fn decode_within(update: &[u8], mut memory: usize) -> Result<Update, UpdateError> {
    decode_from(update, &mut memory)
}

/// A group's `pieces` as one update, all of them decoded at once within
/// [GROUP_MEMORY].
pub fn merge_pieces(pieces: &[Vec<u8>]) -> Result<Vec<u8>, UpdateError> {
    let mut memory = GROUP_MEMORY;
    let decoded = pieces
        .iter()
        .map(|piece| decode_from(piece, &mut memory))
        .collect::<Result<Vec<_>, _>>()?;
    Ok(Update::merge_updates(decoded).encode_v1())
}

/// Decodes `update` within what is left of `memory`, and takes it from there.
fn decode_from(update: &[u8], memory: &mut usize) -> Result<Update, UpdateError> {
    Update::decode_v1_within(update, memory).map_err(|error| match error {
        yrs::encoding::read::Error::MemoryLimit => UpdateError::Memory,
        error => UpdateError::Decode(error.to_string()),
    })
}

/// Options of every room and working document (the sources crate's too):
/// Yjs counts text in UTF-16 units, garbage collection on, and no formatting
/// cleanup. For Office rooms that is Epo's D3 (2026-10-09): with it on, each
/// replica deletes the format markers an update left redundant only for
/// itself, and peers read differently. Note rooms have run without it since
/// the Rust rooms began; browser peers still run Yjs's cleanup and send it,
/// and the room keeps what they send. `client_id` 0 picks a random one.
pub fn doc_options(client_id: u64) -> Options {
    let mut options = if client_id == 0 {
        Options::default()
    } else {
        Options::with_client_id(ClientID::new(client_id))
    };
    options.offset_kind = OffsetKind::Utf16;
    options.cleanup_formatting = false;
    options
}

/// A working document (a merge, a measurement, a candidate, a replay).
pub fn scratch_doc() -> Doc {
    Doc::with_options(doc_options(0))
}

/// Where a new struct sits: its top-level root and, in a map root, its key.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Container {
    pub root: Arc<str>,
    pub key: Option<Arc<str>>,
}

/// What a client update holds that the room does not (`inspectUpdate`).
#[derive(Clone, Debug, Default)]
pub struct Inspection {
    /// The container of each new struct the room can place.
    pub containers: Vec<Container>,
    /// The room cannot integrate the update yet (a gap in a client's clocks,
    /// a deletion past what is held, a reference neither side holds): the
    /// caller drops it and resyncs the connection, never refuses it.
    pub unheld: bool,
    /// The room with the update applied, when [inspect] tried it on a copy
    /// (any update past a small edit the room can place).
    pub trial: Option<Doc>,
    /// Typed units (text, embeds, inserted elements) the room would never
    /// show: they land inside a deleted holder, or next to a unit the room
    /// collected with its deleted container (hidden typing, Q237). Read by a
    /// note's draft send alone; live typing into a block someone just deleted
    /// is ordinary collaboration.
    pub hidden_units: u32,
    /// The update deletes a held type (by a deleted range, or by writing its
    /// map key again) that holds live content its own deleted ranges do not
    /// name. yrs deletes that content too, and each isolated piece may end
    /// larger than it was: a room that bounds its state by what an update
    /// names measures instead. Told by every room, read by the board alone
    /// (which tries such an update on a copy).
    pub unnamed: bool,
    /// The steps of its room's budget the update was counted: splits, walks
    /// and unnamed deletions, and yrs's own steps in the trial at
    /// [YRS_STEP] each (none for a small edit, which takes no trial).
    pub work: u64,
}

enum Found {
    At(Container),
    /// A reference the room garbage-collected: Yjs drops the struct.
    Gone,
    /// A reference neither the room nor the update holds.
    Unknown,
}

impl Clone for Found {
    fn clone(&self) -> Self {
        match self {
            Found::At(container) => Found::At(container.clone()),
            Found::Gone => Found::Gone,
            Found::Unknown => Found::Unknown,
        }
    }
}

/// A decoded update's new items and deletes, indexed once for every check
/// that reads them against the room: items per client in clock order (binary
/// search by id), deleted ranges per client sorted and merged (one range
/// holds any span the update deletes whole).
pub struct Incoming<'a> {
    update: &'a Update,
    items: HashMap<ClientID, Vec<&'a Item>>,
    deletes: HashMap<ClientID, Vec<(u32, u32)>>,
}

impl<'a> Incoming<'a> {
    pub fn new(update: &'a Update) -> Self {
        let mut items: HashMap<ClientID, Vec<&Item>> = HashMap::new();
        for block in update.blocks() {
            if let UpdateBlock::Item(item) = block {
                items.entry(item.id().client).or_default().push(item);
            }
        }
        let mut deletes = HashMap::new();
        for (client, range) in update.delete_set().iter() {
            let mut ranges: Vec<(u32, u32)> = range.iter().map(|r| (r.start, r.end)).collect();
            ranges.sort_unstable();
            let mut merged: Vec<(u32, u32)> = Vec::with_capacity(ranges.len());
            for (start, end) in ranges {
                match merged.last_mut() {
                    Some(last) if start <= last.1 => last.1 = last.1.max(end),
                    _ => merged.push((start, end)),
                }
            }
            deletes.insert(*client, merged);
        }
        Incoming {
            update,
            items,
            deletes,
        }
    }

    pub fn update(&self) -> &'a Update {
        self.update
    }

    /// The new item holding `id`, if the update has one. Decoded structs
    /// arrive in clock order per client.
    pub fn item_at(&self, id: &ID) -> Option<&'a Item> {
        let items = self.items.get(&id.client)?;
        let index = items.partition_point(|item| item_end(item) <= id.clock);
        items
            .get(index)
            .copied()
            .filter(|item| item.id().clock <= id.clock)
    }

    /// Whether the update deletes every unit of `[from, to)` of a client.
    pub fn deletes(&self, client: &ClientID, from: u32, to: u32) -> bool {
        if from >= to {
            return true;
        }
        let Some(ranges) = self.deletes.get(client) else {
            return false;
        };
        // A binary search, each probe a step: the growth bound asks this per
        // held item it walks (plate REVIEW1 M1 scanned the set each time).
        let (mut low, mut high) = (0, ranges.len());
        while low < high {
            steps::step(steps::Walk::DeleteLookup);
            let middle = low + (high - low) / 2;
            if ranges[middle].1 <= from {
                low = middle + 1;
            } else {
                high = middle;
            }
        }
        ranges
            .get(low)
            .is_some_and(|(start, end)| *start <= from && *end >= to)
    }

    pub fn items(&self) -> impl Iterator<Item = &'a Item> + '_ {
        self.items.values().flatten().copied()
    }

    pub fn delete_ranges(&self) -> impl Iterator<Item = (&ClientID, &[(u32, u32)])> {
        self.deletes
            .iter()
            .map(|(client, ranges)| (client, ranges.as_slice()))
    }

    /// Where yrs integrates an incoming item against the room, so every
    /// admission resolver places it where the room will (phase 0 review).
    /// yrs trims an item that overlaps the room's held clock and makes the
    /// writer's own unit just before the held clock its left; and it collects
    /// an item whose left (that unit, or the update's origin) or right origin
    /// is a collected unit. The caller resolves [Landing::At] to its own
    /// container type and reads [Landing::Chain] from the update's origins as
    /// before.
    pub fn landing(&self, store: &Store, state: &StateVector, item: &Item) -> Landing {
        let held = |id: &ID| id.clock < state.get(&id.client);
        let collected = |id: &ID| held(id) && store.get_item(id).is_none();
        // The right origin is unchanged by the trim.
        if item.right_origin().is_some_and(collected) {
            return Landing::Gone;
        }
        let ID { client, clock } = *item.id();
        let state_clock = state.get(&client);
        let left = if clock < state_clock && state_clock < item_end(item) {
            // Overlap: yrs keeps the tail after the writer's own unit here.
            Some(ID::new(client, state_clock - 1))
        } else if matches!(item.update_parent(), UpdateParent::Unknown) {
            // A typed neighbour; an explicit parent resolves in the chain.
            item.origin().or_else(|| item.right_origin()).copied()
        } else {
            None
        };
        match left {
            Some(left) if held(&left) => {
                if collected(&left) {
                    Landing::Gone
                } else {
                    Landing::At(left)
                }
            }
            _ => Landing::Chain,
        }
    }
}

/// Where an incoming item lands against the room, from [Incoming::landing].
#[derive(Clone, Copy)]
pub enum Landing {
    /// Collected: it adds nothing and lands nowhere.
    Gone,
    /// It lands where this held, live item sits; its container is the item's.
    At(ID),
    /// No held reference decides it: resolve from the update's own origin
    /// chain, as before.
    Chain,
}

/// `inspectUpdate`, read against the room, plus a trial on a copy of it past
/// a small edit (see [inspect]).
pub fn inspect_update<T: ReadTxn>(txn: &T, update: &Update) -> Result<Inspection, UpdateError> {
    inspect(txn, &Incoming::new(update))
}

/// [inspect_update] over an update already indexed (a note's admit indexes
/// it once for this and its growth bound).
///
/// An update whose struct refers (origin, right origin or parent) to the same
/// or a later clock of its own client is malformed: a client's structs
/// integrate in clock order, so it would stay pending in the room forever.
/// So is one whose structs of a client overlap or go back in clock order
/// (two sections for one client): yrs would place an overlapping struct a
/// second time and free the first while the sequence still links it. These
/// are shapes no real editor writes.
///
/// A struct or a deleted range past [MAX_CLOCK] is refused, and so is a
/// type nested deeper than [MAX_DEPTH], before anything recurses ([nesting]).
///
/// The update's work is counted as a board counts it ([SPLIT_COPY]) and
/// held to [ROOM_WORK]: what yrs's steps miss comes off it before anything
/// applies the update. Past a small edit ([small_edit]), an update the room
/// can place is applied to a copy of the room first ([trial]): refused if yrs
/// counts more than [MAX_WORK] steps placing it or the rest of the budget at
/// [YRS_STEP] each, or if its structs wait on each other.
pub fn inspect<T: ReadTxn>(txn: &T, incoming: &Incoming) -> Result<Inspection, UpdateError> {
    inspected(txn, incoming, Bound::Room(ROOM_WORK))
}

/// [inspect] with `work` steps in place of [ROOM_WORK], for a bench that
/// reads what another cap would refuse.
pub fn inspect_within<T: ReadTxn>(
    txn: &T,
    incoming: &Incoming,
    work: u64,
) -> Result<Inspection, UpdateError> {
    inspected(txn, incoming, Bound::Room(work))
}

/// [inspect] for a room that bounds what one update may cost it (a canvas's
/// board, which has no rule of its own on what its content is). The
/// update's work is held to one budget ([SPLIT_COPY]): what yrs's steps
/// miss, the content it copies and walks at every split, the ids it deletes
/// unnamed ([placing]) and this inspection's own walks to the roots, come
/// off [MAX_WORK] before the trial, which shares the rest. Past it the update
/// is refused.
pub fn inspect_bounded<T: ReadTxn>(
    txn: &T,
    incoming: &Incoming,
) -> Result<Inspection, UpdateError> {
    inspected(txn, incoming, Bound::Board)
}

fn inspected<T: ReadTxn>(
    txn: &T,
    incoming: &Incoming,
    bound: Bound,
) -> Result<Inspection, UpdateError> {
    inspect_with_trial(txn, incoming, bound, |budget| {
        let (doc, steps) = trial(txn, incoming, budget)?;
        Ok((Some(doc), steps))
    })
}

/// Like [inspect_bounded] on a disposable board replica. Release the read
/// transaction before applying the counted update to that same document.
/// Discard the replica on any refusal. Near the cap or with unnamed deletions,
/// return its original byte size and place even a small edit for measurement.
pub fn inspect_replica(
    replica: &mut Doc,
    incoming: &Incoming,
    near_cap: bool,
) -> Result<(Inspection, Option<u64>), UpdateError> {
    let mut deferred = None;
    let mut inspection =
        inspect_with_trial(&replica.transact(), incoming, Bound::Board, |budget| {
            deferred = Some(budget);
            Ok((None, 0))
        })?;
    let measure = !inspection.unheld && (near_cap || inspection.unnamed);
    let before = measure.then(|| {
        replica
            .transact()
            .encode_state_as_update_v1(&StateVector::default())
            .len() as u64
    });
    if measure && deferred.is_none() {
        let txn = replica.transact();
        let splits = placing(&txn, &txn.state_vector(), incoming, MAX_WORK)?.splits;
        deferred = Some((MAX_WORK - splits) / YRS_STEP);
    }
    if let Some(budget) = deferred {
        // A trial still rejects cycles when a container was unresolved.
        inspection.work += apply_trial(replica, incoming, budget)? * YRS_STEP;
        if !inspection.unheld {
            // Doc::clone shares the same store.
            inspection.trial = Some(replica.clone());
        }
    }
    Ok((inspection, before))
}

fn inspect_with_trial<T: ReadTxn>(
    txn: &T,
    incoming: &Incoming,
    bound: Bound,
    run: impl FnOnce(u64) -> Result<(Option<Doc>, u64), UpdateError>,
) -> Result<Inspection, UpdateError> {
    // First, so no sum below of a clock and a length of the update wraps.
    within_clocks(incoming.update())?;
    let mut ends: HashMap<ClientID, u32> = HashMap::new();
    // A step per struct: every update admission reads walks its structs at
    // least once, which the cost tests take as their floor.
    for block in incoming.update().blocks() {
        steps::step(steps::Walk::Structs);
        let (client, clock, len) = span(&block);
        let end = ends.entry(client).or_default();
        if clock < *end {
            return Err(UpdateError::Decode(format!(
                "struct {clock} of client {client} overlaps or precedes the one before it"
            )));
        }
        *end = clock + len;
    }
    for item in incoming.items() {
        let ID { client, clock } = *item.id();
        let parent = match item.update_parent() {
            UpdateParent::Item(parent) => Some(parent),
            _ => None,
        };
        let forward = [item.origin(), item.right_origin(), parent]
            .into_iter()
            .flatten()
            .any(|reference| reference.client == client && reference.clock >= clock);
        if forward {
            return Err(UpdateError::Decode(format!(
                "struct {clock} of client {client} refers to itself or a later struct of its client"
            )));
        }
    }
    let update = incoming.update();
    let state = txn.state_vector();
    // Before the trial, the apply and what reads the room after it walk
    // nested types (some by recursion), and before the walks below to the
    // roots.
    let hops = nesting(txn, &state, incoming, MAX_DEPTH)?;
    let held = |client: &ClientID| state.get(client);
    let store = txn.store();
    let incoming_at = |id: &ID| incoming.item_at(id);
    // Where a held reference sits, and whether what lands there is hidden:
    // a holder above it is deleted (the reference itself too when it is the
    // explicit parent, not when it is a sibling), or the room collected it
    // with its deleted container.
    let held_at = |id: &ID, parent: bool| -> (Found, bool) {
        let Some(mut top) = store.get_item(id) else {
            return (Found::Gone, true);
        };
        let mut hidden = parent && top.is_deleted();
        loop {
            steps::step(steps::Walk::Holders);
            let Some(branch) = top.parent_branch() else {
                return (Found::Unknown, hidden);
            };
            match branch.item() {
                Some(holder) => {
                    top = holder;
                    hidden |= top.is_deleted();
                }
                None => {
                    let found = match branch.id() {
                        BranchID::Root(root) => Found::At(Container {
                            root,
                            key: top.parent_sub().cloned(),
                        }),
                        BranchID::Nested(_) => Found::Unknown,
                    };
                    return (found, hidden);
                }
            }
        }
    };
    let mut resolved: HashMap<ID, (Found, bool)> = HashMap::new();
    // Iterative: an update typed character by character chains its origins.
    let mut container_of = |start: &Item| -> (Found, bool) {
        let mut chain: Vec<ID> = Vec::new();
        let mut item = start;
        let found = loop {
            steps::step(steps::Walk::Containers);
            if let Some(known) = resolved.get(item.id()) {
                break known.clone();
            }
            // A reference cycle stays unknown.
            resolved.insert(*item.id(), (Found::Unknown, false));
            chain.push(*item.id());
            let (reference, parent) = match item.update_parent() {
                UpdateParent::Root(root) => {
                    break (
                        Found::At(Container {
                            root: root.clone(),
                            key: item.parent_sub().cloned(),
                        }),
                        false,
                    );
                }
                UpdateParent::Item(parent) => (Some(*parent), true),
                UpdateParent::Unknown => (item.origin().or(item.right_origin()).copied(), false),
                UpdateParent::Branch(_) => (None, false),
            };
            let Some(reference) = reference else {
                break (Found::Unknown, false);
            };
            if reference.clock < held(&reference.client) {
                break held_at(&reference, parent);
            }
            match incoming_at(&reference) {
                Some(next) => item = next,
                None => break (Found::Unknown, false),
            }
        };
        for id in chain {
            resolved.insert(id, found.clone());
        }
        found
    };

    // Yjs integrates each client's structs in clock order only, and applies a
    // deletion only once it holds the deleted range: an update that starts
    // past what the room holds of a client, skips a range, or deletes what
    // neither side holds would stay pending, and a room with pending content
    // cannot be saved.
    let mut unheld = false;
    let mut reach: HashMap<ClientID, u32> = HashMap::new();
    for block in update.blocks() {
        let (client, clock, len) = span(&block);
        let from = reach.get(&client).copied().unwrap_or_else(|| held(&client));
        if matches!(block, UpdateBlock::Skip(_)) || clock > from {
            unheld = true;
        }
        reach.insert(client, from.max(clock + len));
    }
    for (client, ranges) in update.delete_set().iter() {
        let until = reach.get(client).copied().unwrap_or_else(|| held(client));
        if ranges.iter().any(|range| range.end > until) {
            unheld = true;
        }
    }
    // So does a struct referring to a unit neither side holds. A struct the
    // trial still leaves pending then waits only on the update's own.
    for item in incoming.items() {
        if item_end(item) <= held(&item.id().client) {
            continue;
        }
        let parent = match item.update_parent() {
            UpdateParent::Item(parent) => Some(parent),
            _ => None,
        };
        // yrs fails to integrate an item under an item of other content than
        // a type (`InvalidParent`), and the room's document keeps the structs
        // it integrated before: a refused update, partly applied. Under one
        // the room holds, the update goes to a trial ([few_placed_structs]),
        // which fails on the copy; under one of the update's own, it is
        // refused here. No editor writes either.
        if let Some(parent) = parent
            && parent.clock >= held(&parent.client)
            && incoming.item_at(parent).is_some_and(|parent| {
                !matches!(
                    parent.content(),
                    ItemContent::Type(_) | ItemContent::Deleted(_)
                )
            })
        {
            let ID { client, clock } = *item.id();
            return Err(UpdateError::Decode(format!(
                "struct {clock} of client {client} names an item of its update that is no type as its parent"
            )));
        }
        for reference in [item.origin(), item.right_origin(), parent]
            .into_iter()
            .flatten()
        {
            let until = reach
                .get(&reference.client)
                .copied()
                .unwrap_or_else(|| held(&reference.client));
            if reference.clock >= until {
                unheld = true;
            }
        }
    }
    // A copied trial runs before the container pass. On a disposable replica
    // the pass must read the original state before the trial can write it.
    let (mut unnamed, mut work) = (false, 0);
    let mut trial = if unheld {
        None
    } else {
        let tried = tried(txn, &state, incoming, hops, bound)?;
        unnamed = tried.unnamed;
        work = tried.spent;
        match tried.budget {
            Some(budget) => {
                let (doc, steps) = run(budget)?;
                work += steps * YRS_STEP;
                doc
            }
            None => None,
        }
    };
    let mut containers = Vec::new();
    let mut hidden_units = 0;
    for item in incoming.items() {
        if item_end(item) <= held(&item.id().client) {
            continue;
        }
        // Place an item that overlaps the held clock, or sits next to a
        // collected unit, where yrs integrates it (phase 0 review).
        let (found, hidden) = match incoming.landing(store, &state, item) {
            Landing::Gone => (Found::Gone, true),
            Landing::At(id) => held_at(&id, false),
            Landing::Chain => container_of(item),
        };
        if hidden && typed(item) {
            hidden_units += item.len();
        }
        match found {
            Found::Gone => {}
            Found::Unknown => unheld = true,
            Found::At(container) => containers.push(container),
        }
    }
    if unheld {
        trial = None;
    }
    Ok(Inspection {
        containers,
        unheld,
        trial,
        hidden_units,
        unnamed,
        work,
    })
}

/// Typed content (Q259): text, an embed or an inserted element, never an
/// attribute or a format.
fn typed(item: &Item) -> bool {
    item.parent_sub().is_none()
        && matches!(
            item.content(),
            yrs::block::ItemContent::String(_)
                | yrs::block::ItemContent::Embed(_)
                | yrs::block::ItemContent::Type(_)
        )
}

/// `yjsUpdateContainsChanges`: whether a read-only connection's sync frame
/// carries anything the room does not hold (a struct past the held clock, or
/// a deletion of a live or unheld unit). O(update).
pub fn contains_changes<T: ReadTxn>(txn: &T, update: &Update) -> bool {
    let state = txn.state_vector();
    let held = |client: &ClientID| state.get(client);
    for block in update.blocks() {
        let (client, end) = struct_end(&block);
        if end > held(&client) {
            return true;
        }
    }
    let store = txn.store();
    for (client, ranges) in update.delete_set().iter() {
        for range in ranges.iter() {
            let mut at = range.start;
            while at < range.end {
                if at >= held(client) {
                    return true;
                }
                let Some((block, item)) = store.get_block_range(&ID::new(*client, at)) else {
                    return true;
                };
                if item.is_some_and(|item| !item.is_deleted()) {
                    return true;
                }
                at = block.clock + block.len;
            }
        }
    }
    false
}

/// What a room's durable state covers, kept between stores: the delta of the
/// next store is everything beyond it.
#[derive(Clone, Debug, Default)]
pub struct Durable {
    pub state_vector: StateVector,
    pub delete_set: IdSet,
}

impl Durable {
    /// Both covers at once: stored structs are per-client clock prefixes, so
    /// the larger clock of each client and both delete sets are stored too.
    /// A server edit committed beside the room's own stores joins its cover.
    pub fn union(&mut self, other: &Durable) {
        self.state_vector.merge(other.state_vector.clone());
        self.delete_set.merge_with(other.delete_set.clone());
    }

    /// The room as it is now (after a load or a committed store).
    pub fn of<T: ReadTxn>(txn: &T) -> Self {
        let snapshot = txn.snapshot();
        Durable {
            state_vector: snapshot.state_map,
            delete_set: snapshot.delete_set,
        }
    }
}

/// One delta row (DESIGN.md 3.1): the structs beyond `durable`, the deletions
/// since it, and deletions of `hidden` items (live contributor markers, which
/// no stored row may carry live). Returns the row and the room's new durable
/// cover once that row commits.
pub fn delta_update<T: ReadTxn>(txn: &T, durable: &Durable, hidden: &[ID]) -> (Vec<u8>, Durable) {
    let snapshot = txn.snapshot();
    let full = txn.encode_state_as_update_v1(&durable.state_vector);
    // The update ends with the room's whole delete set, encoded from the same
    // store as `snapshot().delete_set` (IdSet::from_store in both).
    let whole = snapshot.delete_set.encode_v1();
    debug_assert!(full.ends_with(&whole));
    let structs = &full[..full.len() - whole.len()];
    let mut deleted = snapshot.delete_set.diff(&durable.delete_set);
    for id in hidden {
        deleted.insert(*id, 1);
    }
    let mut row = Vec::with_capacity(structs.len() + 16);
    row.extend_from_slice(structs);
    row.extend_from_slice(&deleted.encode_v1());
    (
        row,
        Durable {
            state_vector: snapshot.state_map,
            delete_set: snapshot.delete_set,
        },
    )
}

#[derive(Debug, thiserror::Error)]
pub enum ReplayError {
    #[error(transparent)]
    Update(#[from] UpdateError),
    #[error("stored state cannot be applied: {0}")]
    Apply(String),
    /// The rows refer to content the base and rows do not hold.
    #[error("stored state leaves pending content")]
    Pending,
}

/// Load-time check of a delta-saved document: base and rows applied in order
/// in one transaction, nothing left pending (DESIGN.md 3.4).
pub fn replay(doc: &Doc, base: &[u8], rows: &[impl AsRef<[u8]>]) -> Result<(), ReplayError> {
    Stored::decode(base, rows)?.replay(doc)
}

/// A delta-saved document's base and rows, decoded and not yet applied: a
/// room reads the clients they name before it picks its own id and replays
/// them into its document (no scratch copy, room-memory report cut 1).
pub struct Stored(Vec<Update>);

impl Stored {
    pub fn decode(base: &[u8], rows: &[impl AsRef<[u8]>]) -> Result<Self, ReplayError> {
        let base = (!base.is_empty()).then_some(base);
        let updates = base
            .into_iter()
            .chain(rows.iter().map(AsRef::as_ref))
            .map(decode)
            .collect::<Result<_, _>>()?;
        Ok(Stored(updates))
    }

    /// Every client id the updates name, in a struct or a deletion.
    pub fn clients(&self) -> HashSet<u64> {
        let mut clients = HashSet::new();
        for update in &self.0 {
            clients.extend(update.blocks().map(|block| struct_end(&block).0.get()));
            clients.extend(update.delete_set().iter().map(|(client, _)| client.get()));
        }
        clients
    }

    /// [replay]: applied in order in one transaction, nothing left pending.
    pub fn replay(self, doc: &Doc) -> Result<(), ReplayError> {
        let mut txn = doc.transact_mut();
        for update in self.0 {
            txn.apply_update(update)
                .map_err(|error| ReplayError::Apply(error.to_string()))?;
        }
        if txn.store().pending_update().is_some() || txn.store().pending_ds().is_some() {
            return Err(ReplayError::Pending);
        }
        Ok(())
    }
}

/// Commits `txn` and returns its update as an `observe_update_v1` observer
/// would see it (after garbage collection and squashing; empty when nothing
/// changed). Rooms broadcast from this instead of an observer: the Office
/// engines register observers that are not `Send`, so yrs runs without its
/// `sync` feature.
pub fn committed_update(mut txn: yrs::TransactionMut<'_>) -> Vec<u8> {
    txn.commit();
    if txn.delete_set().is_empty() && txn.after_state() == txn.before_state() {
        return Vec::new();
    }
    txn.encode_update_v1()
}

/// Applies `update` in one transaction and returns what it changed (empty
/// when nothing did).
pub fn apply(doc: &Doc, update: Update) -> Result<Vec<u8>, yrs::error::UpdateError> {
    let mut txn = doc.transact_mut();
    txn.apply_update(update)?;
    Ok(committed_update(txn))
}

/// [apply], and the deletions it made: items the document held undeleted
/// that it deleted (a note session's held deletions, in-place collection).
/// A resync's step 2 resends its whole delete set; what the document had
/// deleted already is not among them.
pub fn apply_deleting(
    doc: &Doc,
    update: Update,
) -> Result<(Vec<u8>, IdSet), yrs::error::UpdateError> {
    let mut txn = doc.transact_mut();
    txn.apply_update(update)?;
    txn.commit();
    let deleted = txn.delete_set().clone();
    Ok((committed_update(txn), deleted))
}

/// [apply], and the payload bytes the update's deletes gave back to the
/// garbage collection (Epo 2026-10-19: a source room's estimate takes them
/// off): a string's bytes, a binary's length, a value's strings and buffers.
/// Item headers and the deleted markers stay, so the state shrinks by at
/// least this. Counted after the apply and before the commit, while the
/// deleted items still hold their content, over the transaction's own delete
/// set: items that existed before it, at or past `since` (an Office room's
/// seed, whose content a delete only marks in the stored change). An item
/// the commit did not collect (kept) does not count. [Lost] says what the
/// returned update leaves out of what `update` told.
pub fn apply_freeing(
    doc: &Doc,
    update: Update,
    since: Option<&StateVector>,
) -> Result<(Vec<u8>, u64, Lost), yrs::error::UpdateError> {
    let mut txn = doc.transact_mut();
    txn.apply_update(update)?;
    let deleted = deleted_payloads(&txn, since);
    let lost = lost_in_commit(&txn);
    let changed = committed_update(txn);
    let txn = doc.transact();
    let freed = deleted
        .into_iter()
        .filter(|(id, _)| {
            ReadTxn::store(&txn)
                .get_item(id)
                .is_none_or(|item| matches!(item.content(), yrs::block::ItemContent::Deleted(_)))
        })
        .map(|(_, bytes)| bytes)
        .sum();
    Ok((changed, freed, lost))
}

/// What an applied update told and its commit's own update will not (Epo
/// 2026-11-04, Q549). A replica whose Undo can bring deleted content back needs
/// it from the writer's bytes.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Lost {
    /// Items landed in content this document holds deleted: its commit
    /// collects them before encoding.
    pub landed: bool,
    /// It deleted what this document holds deleted: the commit's delete set
    /// leaves that out.
    pub deletions: bool,
}

fn lost_in_commit(txn: &yrs::TransactionMut<'_>) -> Lost {
    Lost {
        landed: !txn.insert_set().intersect(txn.delete_set()).is_empty(),
        deletions: !txn.redundant_deletes().is_empty(),
    }
}

/// An item's payload bytes: a string's, a binary's length, a value's strings
/// and buffers (what an update carries of it beside its header).
fn payload_bytes(content: &yrs::block::ItemContent) -> u64 {
    use yrs::block::ItemContent;
    let value = |any: &yrs::Any| match any {
        yrs::Any::String(text) => text.len() as u64,
        yrs::Any::Buffer(bytes) => bytes.len() as u64,
        _ => 0,
    };
    match content {
        ItemContent::String(text) => text.as_str().len() as u64,
        ItemContent::Binary(bytes) => bytes.len() as u64,
        ItemContent::Any(values) => values.iter().map(value).sum(),
        ItemContent::Embed(any) => value(any),
        ItemContent::JSON(values) => values.iter().map(|v| v.len() as u64).sum(),
        _ => 0,
    }
}

/// Whether the update answering a sync step 1 of `since` (all `txn` holds
/// past it) is at least `limit` bytes. Counts a lower bound, one byte per
/// struct plus its payload (of a struct `since` partly holds, a byte per
/// clock past it), and stops at `limit`: a few hundred thousand structs at
/// most, however large the document. The delete set every answer carries is
/// not counted.
pub fn answer_at_least<T: ReadTxn>(txn: &T, since: &StateVector, limit: usize) -> bool {
    let store = txn.store();
    let mut bytes = 0u64;
    for (client, &clock) in txn.state_vector().iter() {
        let from = since.get(client);
        if from >= clock {
            continue;
        }
        for (block, item) in store.blocks_in(client, from..clock) {
            bytes += if block.clock < from {
                u64::from(block.clock + block.len - from)
            } else {
                1 + item.map_or(0, |item| payload_bytes(item.content()))
            };
            if bytes >= limit as u64 {
                return true;
            }
        }
    }
    false
}

/// The items `txn` deleted that existed before it (and at or past `since`),
/// with their payload bytes: one walk over its delete set's blocks.
fn deleted_payloads(txn: &yrs::TransactionMut<'_>, since: Option<&StateVector>) -> Vec<(ID, u64)> {
    let before = txn.before_state();
    let store = ReadTxn::store(txn);
    let mut deleted = Vec::new();
    for (client, ranges) in txn.delete_set().iter() {
        let floor = since.map_or(0, |seed| seed.get(client));
        let existed = before.get(client);
        for range in ranges.iter() {
            let (start, end) = (range.start.max(floor), range.end.min(existed));
            if start >= end {
                continue;
            }
            for (block, item) in store.blocks_in(client, start..end) {
                let Some(item) = item else { continue };
                if block.clock < start || block.clock + block.len > end {
                    continue;
                }
                let bytes = payload_bytes(item.content());
                if bytes > 0 {
                    deleted.push((block.id(), bytes));
                }
            }
        }
    }
    deleted
}

/// The live contributor marker items, which a stored row carries deleted.
pub fn live_markers<T: ReadTxn>(txn: &T) -> Vec<ID> {
    let Some(map) = txn.get_map(CONTRIBUTORS_ROOT) else {
        return Vec::new();
    };
    let branch: &yrs::branch::Branch = map.as_ref();
    branch
        .map_items()
        .filter(|(_, item)| !item.is_deleted())
        .map(|(_, item)| *item.id())
        .collect()
}

/// Whether a document holds content waiting on structs it never received.
pub fn has_pending<T: ReadTxn>(txn: &T) -> bool {
    txn.store().pending_update().is_some() || txn.store().pending_ds().is_some()
}

pub mod gc;
pub mod undo;

#[cfg(test)]
mod tests;
