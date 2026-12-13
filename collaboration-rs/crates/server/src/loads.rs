//! Bound simultaneous material replays before they reserve memory. One
//! place per cold room, shared by everyone waiting on that room's mailbox.
//! See bench/collaboration/reports/2026-12-13-load-scheduling.md.

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tokio::sync::{Semaphore, SemaphorePermit};

use crate::app::Registry;

const SLOTS: usize = 2;
const QUEUE: usize = 256;
const WAIT: Duration = Duration::from_secs(20);

pub struct Loads {
    slots: Semaphore,
    waiting: Semaphore,
    full: AtomicU64,
    timed_out: AtomicU64,
    abandoned: AtomicU64,
}

impl Default for Loads {
    fn default() -> Self {
        Self {
            slots: Semaphore::new(SLOTS),
            waiting: Semaphore::new(QUEUE),
            full: AtomicU64::new(0),
            timed_out: AtomicU64::new(0),
            abandoned: AtomicU64::new(0),
        }
    }
}

#[derive(Debug, PartialEq)]
pub enum Refused {
    Full,
    Timeout,
    Abandoned,
}

impl Loads {
    pub async fn acquire(
        &self,
        rooms: &Registry,
        name: &str,
        id: u64,
    ) -> Result<SemaphorePermit<'_>, Refused> {
        let abandoned = async {
            while let Some(interest) = rooms.pending(name) {
                interest.closed().await;
                if rooms.abandon(name, id) {
                    return;
                }
            }
            // A non-JOIN caller took a handle. Its work needs this load.
            std::future::pending::<()>().await
        };
        tokio::select! {
            biased;
            () = abandoned => {
                self.abandoned.fetch_add(1, Ordering::Relaxed);
                Err(Refused::Abandoned)
            }
            result = self.slot() => {
                rooms.start_load(name);
                result
            }
        }
    }

    async fn slot(&self) -> Result<SemaphorePermit<'_>, Refused> {
        if let Ok(slot) = self.slots.try_acquire() {
            return Ok(slot);
        }
        let _waiting = self.waiting.try_acquire().map_err(|_| {
            self.full.fetch_add(1, Ordering::Relaxed);
            Refused::Full
        })?;
        tokio::time::timeout(WAIT, self.slots.acquire())
            .await
            .map_err(|_| {
                self.timed_out.fetch_add(1, Ordering::Relaxed);
                Refused::Timeout
            })
            .map(|slot| slot.expect("load slots stay open"))
    }

    pub fn metrics(&self) -> String {
        format!(
            "capy_collaboration_load_active {}\ncapy_collaboration_load_waiting {}\ncapy_collaboration_load_full_total {}\ncapy_collaboration_load_timeout_total {}\ncapy_collaboration_load_abandoned_total {}\n",
            SLOTS - self.slots.available_permits(),
            QUEUE - self.waiting.available_permits(),
            self.full.load(Ordering::Relaxed),
            self.timed_out.load(Ordering::Relaxed),
            self.abandoned.load(Ordering::Relaxed),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app::RoomHandle;
    use futures::poll;

    fn handle(id: u64) -> RoomHandle {
        RoomHandle {
            id,
            tx: tokio::sync::mpsc::channel(1).0,
            view: Default::default(),
        }
    }

    #[tokio::test(start_paused = true)]
    async fn queue_is_fifo_bounded_and_times_out() {
        let loads = Loads::default();
        let first = loads.slot().await.expect("first");
        let _second = loads.slot().await.expect("second");
        let mut a = std::pin::pin!(loads.slot());
        let mut b = std::pin::pin!(loads.slot());
        assert!(poll!(&mut a).is_pending());
        assert!(poll!(&mut b).is_pending());
        let rest = loads
            .waiting
            .try_acquire_many((QUEUE - 2) as u32)
            .expect("remaining places");
        assert_eq!(loads.slot().await.expect_err("full"), Refused::Full);
        drop(first);
        assert!(poll!(&mut b).is_pending());
        let _next = a.await.expect("first in line");
        let start = tokio::time::Instant::now();
        assert_eq!(b.await.expect_err("timeout"), Refused::Timeout);
        assert_eq!(start.elapsed(), WAIT);
        drop(rest);
        assert_eq!(loads.waiting.available_permits(), QUEUE);
    }

    #[tokio::test(start_paused = true)]
    async fn a_timed_out_load_answers_a_draft_without_counting_a_memory_refusal() {
        use crate::auth::{self, Access, RoomName};
        use crate::room::{self, Draft, RoomCmd};

        let app = crate::http::tests::offline_app();
        let loads = &app.rooms.loads;
        let _busy = loads.slots.try_acquire_many(SLOTS as u32).expect("busy");
        let name = "material:m1:schema:1";
        let parsed = RoomName::parse(name).expect("material");
        let room = app
            .rooms
            .get_or_spawn(name, |id| room::spawn(&app, &parsed, id, "user"));
        let (reply, answer) = tokio::sync::oneshot::channel();
        let draft = Draft {
            context: (&auth::claims_for(name, "user", Access::Write, 0, 60)).into(),
            update: Default::default(),
            base: None,
            granted: Vec::new(),
            version: 1,
            group: None,
            reply,
        };
        room.tx
            .send(RoomCmd::Draft(Box::new(draft)))
            .await
            .expect("send");
        let refusal = answer.await.expect("answer").expect_err("busy");
        assert_eq!(refusal.class, crate::drafts::Class::Busy);
        assert_eq!(refusal.message, crate::socket::BUSY_REASON);
        assert_eq!(app.rooms.len(), 0);
        assert!(
            loads
                .metrics()
                .contains("capy_collaboration_load_timeout_total 1\n")
        );
        assert!(
            app.memory
                .metrics()
                .contains("capy_collaboration_memory_refusals_24h 0\n")
        );
    }

    #[tokio::test]
    async fn only_the_last_departure_cancels_and_a_new_join_gets_a_fresh_room() {
        let rooms = Registry::default();
        let loads = &rooms.loads;
        let _busy = loads.slots.try_acquire_many(SLOTS as u32).expect("busy");
        let (a, first) = rooms.join("room", handle);
        let mut load = std::pin::pin!(loads.acquire(&rooms, "room", a.id));
        assert!(poll!(&mut load).is_pending());
        drop(first);
        let (b, second) = rooms.join("room", handle);
        assert_eq!(a.id, b.id);
        assert!(poll!(&mut load).is_pending());
        drop(second);
        assert_eq!(load.await.expect_err("gone"), Refused::Abandoned);
        assert_eq!(loads.waiting.available_permits(), QUEUE);
        assert_eq!(rooms.len(), 0);
        assert_ne!(rooms.join("room", handle).0.id, a.id);
    }

    #[tokio::test]
    async fn taking_a_handle_for_other_work_keeps_a_queued_room() {
        let rooms = Registry::default();
        let loads = &rooms.loads;
        let busy = loads.slots.try_acquire_many(SLOTS as u32).expect("busy");
        let (a, join) = rooms.join("room", handle);
        let mut load = std::pin::pin!(loads.acquire(&rooms, "room", a.id));
        assert!(poll!(&mut load).is_pending());
        drop(join);
        let edit = rooms.get_or_spawn("room", handle);
        assert!(poll!(&mut load).is_pending());
        drop(busy);
        let _slot = load.await.expect("edit proceeds");
        assert_eq!(a.id, edit.id);
        assert!(rooms.join("room", handle).1.is_none());
    }
}
