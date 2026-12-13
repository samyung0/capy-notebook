//! Deal with several changes in events, batching them together.
//!
//! Preferably, changes should be kept to a minimum.
//! Sometimes, it’s needed to change the list of events, because parsing can be
//! messy, and it helps to expose a cleaner interface of events to the compiler
//! and other users.
//! It can also help to merge many adjacent similar events.
//! And, in other cases, it’s needed to parse subcontent: pass some events
//! through another tokenizer and inject the result.

use crate::event::Event;
use alloc::{vec, vec::Vec};

/// Shift `previous` and `next` links according to `jumps`.
///
/// This fixes links in case there are events removed or added between them.
fn shift_links(events: &mut [Event], jumps: &[(usize, usize, usize)]) {
    let mut jump_index = 0;
    let mut index = 0;
    let mut add = 0;
    let mut rm = 0;

    while index < events.len() {
        let rm_curr = rm;

        while jump_index < jumps.len() && jumps[jump_index].0 <= index {
            add = jumps[jump_index].2;
            rm = jumps[jump_index].1;
            jump_index += 1;
        }

        // Ignore items that will be removed.
        if rm > rm_curr {
            index += rm - rm_curr;
        } else {
            if let Some(link) = &events[index].link {
                if let Some(next) = link.next {
                    events[next].link.as_mut().unwrap().previous = Some(index + add - rm);

                    while jump_index < jumps.len() && jumps[jump_index].0 <= next {
                        add = jumps[jump_index].2;
                        rm = jumps[jump_index].1;
                        jump_index += 1;
                    }

                    events[index].link.as_mut().unwrap().next = Some(next + add - rm);
                    index = next;
                    continue;
                }
            }

            index += 1;
        }
    }
}

/// What an edit inserts.
#[derive(Debug)]
enum Add {
    /// Events of its own.
    Own(Vec<Event>),
    /// `start..end` of a shared buffer ([`EditMap::share`]).
    ///
    /// Local change: subcontent is divided over its links by ranges of one
    /// buffer, not split into a vector per link (a copy, and a vector for
    /// each line of a paragraph).
    Range(usize, usize, usize),
}

/// One requested change: remove `remove` events at `at`, then insert `add`.
#[derive(Debug)]
struct Edit {
    at: usize,
    remove: usize,
    add: Add,
    /// Whether `add` goes before additions made earlier at the same index.
    before: bool,
    /// Call order, which orders the additions at one index.
    sequence: usize,
}

impl Edit {
    fn len(&self) -> usize {
        match &self.add {
            Add::Own(add) => add.len(),
            Add::Range(_, start, end) => end - start,
        }
    }
}

/// Where a run of the result comes from.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Source {
    /// The events being edited.
    Old,
    /// The `Add::Own` of the edit at this index of `edits`.
    Own(u32),
    /// A shared buffer.
    Shared(u32),
}

/// A run of the result: `len` events from `source` at `from`, to `to`
/// (`u32`, as points are: a run per line of a long paragraph adds up).
#[derive(Debug)]
struct Run {
    source: Source,
    from: u32,
    to: u32,
    len: u32,
}

impl Run {
    fn from(&self) -> usize {
        self.from as usize
    }
    fn to(&self) -> usize {
        self.to as usize
    }
    fn len(&self) -> usize {
        self.len as usize
    }
}

/// Tracks a bunch of edits.
///
/// Edits are logged as they come and applied in one pass, in `consume`.
#[derive(Debug)]
pub struct EditMap {
    /// Record of changes.
    edits: Vec<Edit>,
    /// Buffers that edits insert ranges of.
    shared: Vec<Vec<Event>>,
}

impl EditMap {
    /// Create a new edit map.
    pub fn new() -> EditMap {
        EditMap {
            edits: vec![],
            shared: vec![],
        }
    }
    /// Create an edit: a remove and/or add at a certain place.
    pub fn add(&mut self, index: usize, remove: usize, add: Vec<Event>) {
        self.log(index, remove, Add::Own(add), false);
    }
    /// Create an edit: but insert `add` before existing additions.
    pub fn add_before(&mut self, index: usize, remove: usize, add: Vec<Event>) {
        self.log(index, remove, Add::Own(add), true);
    }
    /// Hand over a buffer that edits insert ranges of (`add_range`); every
    /// one of its events must be inserted exactly once.
    pub fn share(&mut self, buffer: Vec<Event>) -> usize {
        self.shared.push(buffer);
        self.shared.len() - 1
    }
    /// Create an edit: a remove and/or the insertion of `start..end` of a
    /// shared buffer. A buffer's ranges must be added in the order of their
    /// indices.
    pub fn add_range(
        &mut self,
        index: usize,
        remove: usize,
        buffer: usize,
        start: usize,
        end: usize,
    ) {
        debug_assert!(start <= end && end <= self.shared[buffer].len());
        self.log(index, remove, Add::Range(buffer, start, end), false);
    }
    /// Record an edit.
    fn log(&mut self, at: usize, remove: usize, add: Add, before: bool) {
        if remove == 0 && matches!(&add, Add::Own(add) if add.is_empty()) {
            return;
        }

        let sequence = self.edits.len();
        self.edits.push(Edit {
            at,
            remove,
            add,
            before,
            sequence,
        });
    }
    /// Done, change the events.
    ///
    /// Local change: the result is built in place, in the largest of the
    /// events and the shared buffers, so the events are never held twice
    /// (a new vector beside the old one and the additions).
    pub fn consume(&mut self, events: &mut Vec<Event>) {
        if self.edits.is_empty() {
            debug_assert!(self.shared.is_empty(), "expected shared ranges");
            self.shared.clear();
            return;
        }

        self.edits
            .sort_unstable_by_key(|edit| (edit.at, edit.sequence));

        // Calculate jumps: where items in the current list move to.
        let mut jumps = Vec::with_capacity(self.edits.len());
        let mut add_acc = 0;
        let mut remove_acc = 0;
        let mut index = 0;
        while index < self.edits.len() {
            let edit = &self.edits[index];
            remove_acc += edit.remove;
            add_acc += edit.len();
            index += 1;
            if index == self.edits.len() || self.edits[index].at != edit.at {
                jumps.push((edit.at, remove_acc, add_acc));
            }
        }

        shift_links(events, &jumps);

        // The result as runs, and the old events removed.
        let len = events.len();
        let mut runs: Vec<Run> = Vec::with_capacity(self.edits.len() * 2 + 1);
        let mut removed: Vec<(usize, usize)> = vec![];
        let mut to = 0;
        let mut push = |runs: &mut Vec<Run>, source: Source, from: usize, len: usize| {
            if len > 0 {
                runs.push(Run {
                    source,
                    from: from as u32,
                    to: to as u32,
                    len: len as u32,
                });
                to += len;
            }
        };
        let mut cursor = 0;
        let mut start = 0;
        while start < self.edits.len() {
            let at = self.edits[start].at;
            let mut end = start + 1;
            while end < self.edits.len() && self.edits[end].at == at {
                end += 1;
            }

            assert!(at >= cursor, "expected edits to not overlap");
            push(&mut runs, Source::Old, cursor, at - cursor);

            let mut remove = 0;
            let order = (start..end)
                .rev()
                .filter(|index| self.edits[*index].before)
                .chain((start..end).filter(|index| !self.edits[*index].before));
            for index in order {
                let edit = &self.edits[index];
                remove += edit.remove;
                match edit.add {
                    Add::Own(ref add) => push(&mut runs, Source::Own(index as u32), 0, add.len()),
                    Add::Range(buffer, from, until) => {
                        push(&mut runs, Source::Shared(buffer as u32), from, until - from);
                    }
                }
            }

            if remove > 0 {
                removed.push((at, remove));
            }
            cursor = at + remove;
            start = end;
        }
        assert!(cursor <= len, "expected edits to stay within events");
        push(&mut runs, Source::Old, cursor, len - cursor);
        let total = to;
        debug_assert_eq!(total, len + add_acc - remove_acc);
        assert!(total < u32::MAX as usize, "expected runs to fit `u32`");
        // The moves below are sound only if each shared event goes in
        // exactly once (twice would drop it twice), so this holds in every
        // build, not only under debug assertions.
        assert!(
            shared_ranges_partition(&runs, &self.shared),
            "expected every shared event inserted once"
        );

        // Build in the largest buffer whose runs keep their order.
        let mut shared = core::mem::take(&mut self.shared);
        let mut target = Source::Old;
        let mut largest = len;
        let mut index = 0;
        while index < shared.len() {
            if shared[index].len() > largest && in_order(&runs, Source::Shared(index as u32)) {
                target = Source::Shared(index as u32);
                largest = shared[index].len();
            }
            index += 1;
        }

        let mut old = core::mem::take(events);
        let mut result = match target {
            Source::Shared(index) => core::mem::take(&mut shared[index as usize]),
            _ => core::mem::take(&mut old),
        };

        result.reserve_exact(total.saturating_sub(result.len()));

        // Safety: every event is moved exactly once, into `result` at its
        // run's place, or dropped (the removed): old events by the cursor
        // above (asserted), own additions by their one edit, shared events
        // by `shared_ranges_partition` (asserted). Each vector’s length is
        // zero while its events are moved, so nothing drops twice.
        // `in_order` makes the moves within `result` safe (see
        // `move_runs`).
        unsafe {
            result.set_len(0);
            if target == Source::Old {
                for (at, remove) in &removed {
                    drop_range(result.as_mut_ptr(), *at, *remove);
                }
            }
            let base = result.as_mut_ptr();
            move_runs(base, &runs, target);

            for run in &runs {
                if run.source == target {
                    continue;
                }
                let from = match run.source {
                    Source::Old => old.as_ptr(),
                    Source::Own(index) => match &self.edits[index as usize].add {
                        Add::Own(add) => add.as_ptr(),
                        Add::Range(..) => unreachable!("expected own events"),
                    },
                    Source::Shared(index) => shared[index as usize].as_ptr(),
                };
                core::ptr::copy_nonoverlapping(from.add(run.from()), base.add(run.to()), run.len());
            }

            if target != Source::Old {
                let old_len = old.len();
                old.set_len(0);
                for (at, remove) in &removed {
                    drop_range(old.as_mut_ptr(), *at, *remove);
                }
                debug_assert!(old_len == len);
            }
            for edit in &mut self.edits {
                if let Add::Own(add) = &mut edit.add {
                    add.set_len(0);
                }
            }
            for buffer in &mut shared {
                buffer.set_len(0);
            }
            result.set_len(total);
        }

        result.shrink_to_fit();
        *events = result;
        self.edits.clear();
    }
}

/// Whether the shared runs cover each shared buffer end to end, without
/// overlap: every shared event is inserted exactly once.
fn shared_ranges_partition(runs: &[Run], shared: &[Vec<Event>]) -> bool {
    let mut ranges: Vec<(u32, u32, u32)> = runs
        .iter()
        .filter_map(|run| match run.source {
            Source::Shared(buffer) => Some((buffer, run.from, run.len)),
            _ => None,
        })
        .collect();
    ranges.sort_unstable();
    let mut covered = vec![0; shared.len()];
    for (buffer, from, len) in ranges {
        match covered.get_mut(buffer as usize) {
            Some(reach) if *reach == from as usize => *reach += len as usize,
            _ => return false,
        }
    }
    covered
        .iter()
        .zip(shared)
        .all(|(reach, buffer)| *reach == buffer.len())
}

/// Whether the runs of `source` come in the order of their places in it.
fn in_order(runs: &[Run], source: Source) -> bool {
    let mut next = 0;
    for run in runs {
        if run.source == source {
            if run.from() < next {
                return false;
            }
            next = run.from() + run.len();
        }
    }
    true
}

/// Drop `len` events at `at` of `base`.
///
/// Safety: they are initialized and nothing reads them after.
unsafe fn drop_range(base: *mut Event, at: usize, len: usize) {
    core::ptr::drop_in_place(core::ptr::slice_from_raw_parts_mut(base.add(at), len));
}

/// Move the runs of `target` within its buffer to their places.
///
/// The runs keep their order (`in_order`), so those moving left go first,
/// front to back, then those moving right, back to front: no run lands on
/// one not yet moved.
///
/// Safety: `base` holds the runs' events and room for all runs.
unsafe fn move_runs(base: *mut Event, runs: &[Run], target: Source) {
    for run in runs {
        if run.source == target && run.to < run.from {
            core::ptr::copy(base.add(run.from()), base.add(run.to()), run.len());
        }
    }
    for run in runs.iter().rev() {
        if run.source == target && run.to > run.from {
            core::ptr::copy(base.add(run.from()), base.add(run.to()), run.len());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::event::{Content, Kind, Link, Name, Point};
    use core::convert::TryFrom;

    /// An event identified by `tag`, stored in its point index.
    fn event(tag: usize) -> Event {
        Event {
            kind: Kind::Enter,
            name: Name::Data,
            point: Point {
                line: 1,
                column: 1,
                index: u32::try_from(tag).unwrap(),
                vs: 0,
            },
            link: None,
        }
    }

    fn events(tags: &[usize]) -> Vec<Event> {
        tags.iter().map(|tag| event(*tag)).collect()
    }

    fn tags(events: &[Event]) -> Vec<usize> {
        events
            .iter()
            .map(|event| event.point.index as usize)
            .collect()
    }

    /// Reference model: merges calls per index, then splices.
    fn reference(calls: &[(usize, usize, Vec<Event>, bool)], events: &mut Vec<Event>) {
        let mut map: Vec<(usize, usize, Vec<Event>)> = vec![];
        for (at, remove, add, before) in calls {
            let mut add = add.clone();
            if *remove == 0 && add.is_empty() {
                continue;
            }
            if let Some(entry) = map.iter_mut().find(|entry| entry.0 == *at) {
                entry.1 += remove;
                if *before {
                    add.append(&mut entry.2);
                    entry.2 = add;
                } else {
                    entry.2.append(&mut add);
                }
            } else {
                map.push((*at, *remove, add));
            }
        }
        map.sort_unstable_by_key(|entry| entry.0);
        let mut result = vec![];
        let mut cursor = 0;
        for (at, remove, add) in map {
            result.extend(events[cursor..at].iter().cloned());
            result.extend(add);
            cursor = at + remove;
        }
        result.extend(events[cursor..].iter().cloned());
        *events = result;
    }

    #[test]
    fn test_edit_map_order() {
        let mut list = events(&[0, 1, 2]);
        let mut map = EditMap::new();
        map.add(1, 0, events(&[10]));
        map.add_before(1, 0, events(&[20]));
        map.add(1, 0, events(&[11]));
        map.add_before(1, 0, events(&[21]));
        map.consume(&mut list);
        assert_eq!(
            tags(&list),
            vec![0, 21, 20, 10, 11, 1, 2],
            "should put `add_before` chunks in reverse call order before `add` chunks in call order"
        );

        let mut list = events(&[0, 1, 2, 3]);
        map.add(3, 0, events(&[30]));
        map.add(1, 1, events(&[10]));
        map.add(1, 1, vec![]);
        map.add(2, 0, vec![]);
        map.consume(&mut list);
        assert_eq!(
            tags(&list),
            vec![0, 10, 30, 3],
            "should apply edits by index, sum removes at one index, and ignore empty edits"
        );
    }

    #[test]
    fn test_edit_map_links() {
        let mut list = events(&[0, 1, 2]);
        list[0].link = Some(alloc::boxed::Box::new(Link {
            previous: None,
            next: Some(2),
            content: Content::Text,
        }));
        list[2].link = Some(alloc::boxed::Box::new(Link {
            previous: Some(0),
            next: None,
            content: Content::Text,
        }));
        let mut map = EditMap::new();
        map.add(1, 0, events(&[10, 11]));
        map.add_before(1, 0, events(&[9]));
        map.consume(&mut list);
        assert_eq!(tags(&list), vec![0, 9, 10, 11, 1, 2]);
        assert_eq!(
            (
                list[0].link.as_ref().unwrap().next,
                list[5].link.as_ref().unwrap().previous
            ),
            (Some(5), Some(0)),
            "should shift links across all events inserted at one index"
        );
    }

    /// The unsafe moves in `consume` rely on each shared event going in
    /// exactly once; a range given twice, or one left out, is refused before
    /// them in every build (CI runs these tests in release, where debug
    /// assertions are off).
    #[test]
    #[should_panic(expected = "expected every shared event inserted once")]
    fn test_edit_map_refuses_a_shared_range_twice() {
        let mut map = EditMap::new();
        let buffer = map.share(events(&[1, 2]));
        map.add_range(0, 0, buffer, 0, 2);
        map.add_range(1, 0, buffer, 0, 2);
        map.consume(&mut events(&[7, 8]));
    }

    #[test]
    #[should_panic(expected = "expected every shared event inserted once")]
    fn test_edit_map_refuses_a_shared_event_left_out() {
        let mut map = EditMap::new();
        let buffer = map.share(events(&[1, 2, 3]));
        map.add_range(0, 0, buffer, 0, 1);
        map.add_range(1, 0, buffer, 2, 3);
        map.consume(&mut events(&[7, 8]));
    }

    #[test]
    fn test_edit_map_shared_ranges_match_reference() {
        let mut seed: u64 = 0x9e37_79b9_7f4a_7c15;
        let mut next = |bound: usize| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            usize::try_from(seed % u64::try_from(bound).unwrap()).unwrap()
        };

        for round in 0..2000 {
            let length = 1 + next(40);
            let mut tag = 1000;
            let mut removed = vec![false; length + 1];
            let mut calls: Vec<(usize, usize, Vec<Event>, bool)> = vec![];
            let mut map = EditMap::new();
            // Own additions and removes, logged first.
            for _ in 0..next(20) {
                let at = next(length + 1);
                let remove = usize::from(at < length && !removed[at] && next(3) == 0);
                removed[at] = removed[at] || remove == 1;
                let add: Vec<Event> = (0..next(3))
                    .map(|_| {
                        tag += 1;
                        event(tag)
                    })
                    .collect();
                let before = next(2) == 0;
                calls.push((at, remove, add.clone(), before));
                if before {
                    map.add_before(at, remove, add);
                } else {
                    map.add(at, remove, add);
                }
            }
            // Shared buffers, smaller or larger than the events, divided
            // over increasing indices.
            for _ in 0..next(3) {
                let size = next(2 * length + 2);
                let buffer: Vec<Event> = (0..size)
                    .map(|_| {
                        tag += 1;
                        event(tag)
                    })
                    .collect();
                let mut cuts: Vec<usize> = (0..next(4)).map(|_| next(size + 1)).collect();
                cuts.push(0);
                cuts.push(size);
                cuts.sort_unstable();
                let mut ats: Vec<usize> = (0..cuts.len() - 1).map(|_| next(length + 1)).collect();
                ats.sort_unstable();
                let id = map.share(buffer.clone());
                for (piece, at) in ats.iter().enumerate() {
                    let (start, end) = (cuts[piece], cuts[piece + 1]);
                    let remove = usize::from(*at < length && !removed[*at] && next(3) == 0);
                    removed[*at] = removed[*at] || remove == 1;
                    calls.push((*at, remove, buffer[start..end].to_vec(), false));
                    map.add_range(*at, remove, id, start, end);
                }
            }

            let mut expected: Vec<Event> = events(&(0..length).collect::<Vec<_>>());
            let mut actual = expected.clone();
            reference(&calls, &mut expected);
            map.consume(&mut actual);
            assert_eq!(tags(&actual), tags(&expected), "round {}", round);
        }
    }

    #[test]
    fn test_edit_map_matches_reference() {
        let mut seed: u64 = 0x2545_f491_4f6c_dd1d;
        let mut next = |bound: usize| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            usize::try_from(seed % u64::try_from(bound).unwrap()).unwrap()
        };

        for round in 0..500 {
            let length = 1 + next(48);
            let mut tag = 100;
            // Removes add up at one index, so one remove per index keeps edits apart.
            let mut removed = vec![false; length + 1];
            let calls: Vec<(usize, usize, Vec<Event>, bool)> = (0..next(80))
                .map(|_| {
                    let at = next(length + 1);
                    let remove = usize::from(at < length && !removed[at] && next(3) == 0);
                    removed[at] = removed[at] || remove == 1;
                    let add = (0..next(3))
                        .map(|_| {
                            tag += 1;
                            event(tag)
                        })
                        .collect();
                    (at, remove, add, next(2) == 0)
                })
                .collect();

            let mut expected: Vec<Event> = events(&(0..length).collect::<Vec<_>>());
            let mut actual = expected.clone();
            reference(&calls, &mut expected);
            let mut map = EditMap::new();
            for (at, remove, add, before) in calls {
                if before {
                    map.add_before(at, remove, add);
                } else {
                    map.add(at, remove, add);
                }
            }
            map.consume(&mut actual);
            assert_eq!(tags(&actual), tags(&expected), "round {}", round);
        }
    }
}
