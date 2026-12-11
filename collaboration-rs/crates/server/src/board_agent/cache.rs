//! A few boards' records as built, kept a short while by the board's mark
//! (`Board::mark`, or a stored board's lineage and version): the next page
//! of an unchanged board is answered from here, never a page of a board the
//! mark moved past. Bounded by entries, bytes and age.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::Value;

use super::records;

/// The most boards kept.
const ENTRIES: usize = 4;
/// The most bytes of record JSON kept across them.
const BYTES: usize = 16 << 20;
/// How long a board's records are kept.
const AGE: Duration = Duration::from_secs(30);

/// A board's records as a read answers them: its version, bounds, each
/// record's JSON and its size (compact).
pub struct Built {
    pub version: String,
    pub bounds: Value,
    pub records: Vec<Value>,
    pub sizes: Vec<usize>,
    bytes: usize,
}

impl Built {
    pub fn of(read: &records::Read) -> Built {
        let records: Vec<Value> = read
            .records
            .iter()
            .map(|found| found.record.clone())
            .collect();
        let sizes: Vec<usize> = records
            .iter()
            .map(|record| record.to_string().len())
            .collect();
        Built {
            version: read.version.clone(),
            bounds: read.bounds(),
            bytes: sizes.iter().sum(),
            records,
            sizes,
        }
    }
}

struct Entry {
    material: String,
    mark: String,
    built: Arc<Built>,
    at: Instant,
}

static KEPT: Mutex<Vec<Entry>> = Mutex::new(Vec::new());

fn kept() -> std::sync::MutexGuard<'static, Vec<Entry>> {
    KEPT.lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// The records built of `material` at `mark`, if still kept.
pub fn get(material: &str, mark: &str) -> Option<Arc<Built>> {
    let mut kept = kept();
    kept.retain(|entry| entry.at.elapsed() < AGE);
    kept.iter()
        .find(|entry| entry.material == material && entry.mark == mark)
        .map(|entry| entry.built.clone())
}

/// Keeps `built`, the records of `material` at `mark`, in place of any
/// earlier build of it, dropping the oldest past the bounds.
pub fn put(material: &str, mark: &str, built: Arc<Built>) {
    if built.bytes > BYTES {
        return;
    }
    let mut kept = kept();
    kept.retain(|entry| entry.material != material && entry.at.elapsed() < AGE);
    kept.push(Entry {
        material: material.to_owned(),
        mark: mark.to_owned(),
        built,
        at: Instant::now(),
    });
    while kept.len() > ENTRIES || kept.iter().map(|entry| entry.built.bytes).sum::<usize>() > BYTES
    {
        kept.remove(0);
    }
}
