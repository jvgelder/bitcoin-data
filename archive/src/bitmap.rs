//! Disposable, in-memory spentness indexed directly by canonical tID.
use anyhow::{ensure, Context};
use std::sync::atomic::{AtomicU64, Ordering};

/// Word-rounded storage for both dense bitmaps (excluding allocator overhead).
pub const fn spentness_bytes(next_tid: u32) -> usize {
    next_tid.div_ceil(64) as usize * 2 * std::mem::size_of::<AtomicU64>()
}

pub const MAX_SPENTNESS_BYTES: usize = spentness_bytes(u32::MAX);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SpendState {
    Unspent,
    KeyPath,
    ScriptPath,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Spend {
    pub tid: u32,
    pub script_path: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub struct SpendRange {
    first_tid: u32,
    count: u32,
    spent: Vec<u64>,
    script_spent: Vec<u64>,
}

impl SpendRange {
    pub fn tids(&self) -> std::ops::Range<u32> {
        self.first_tid..self.first_tid + self.count
    }

    /// Heap allocation retained by a cached range (excluding the struct itself).
    pub fn allocated_bytes(&self) -> usize {
        (self.spent.capacity() + self.script_spent.capacity()) * std::mem::size_of::<u64>()
    }

    pub fn get(&self, tid: u32) -> anyhow::Result<SpendState> {
        let relative = tid.checked_sub(self.first_tid).context("tID below range")?;
        ensure!(relative < self.count, "tID outside spentness range");
        let word = (tid / 64 - self.first_tid / 64) as usize;
        let mask = 1u64 << (tid % 64);
        if self.script_spent[word] & mask != 0 {
            Ok(SpendState::ScriptPath)
        } else if self.spent[word] & mask != 0 {
            Ok(SpendState::KeyPath)
        } else {
            Ok(SpendState::Unspent)
        }
    }
}

/// The archive serializes publication and range reads with an RwLock. Atomic
/// words allow startup workers to reconstruct disjoint block ranges without
/// losing updates when spends share a word.
#[derive(Debug, Default)]
pub(crate) struct SpentnessStore {
    pub(crate) start_height: Option<u64>,
    pub(crate) tip: Option<u64>,
    next_tid: u32,
    spent: Vec<AtomicU64>,
    script_spent: Vec<AtomicU64>,
}

impl SpentnessStore {
    pub(crate) fn grow(&mut self, next_tid: u32) -> anyhow::Result<()> {
        ensure!(
            next_tid >= self.next_tid,
            "spentness boundary moved backwards"
        );
        let words = next_tid.div_ceil(64) as usize;
        for bitmap in [&mut self.spent, &mut self.script_spent] {
            bitmap.try_reserve_exact(words - bitmap.len())?;
            bitmap.resize_with(words, || AtomicU64::new(0));
        }
        self.next_tid = next_tid;
        Ok(())
    }

    pub(crate) fn next_tid(&self) -> u32 {
        self.next_tid
    }

    pub(crate) fn record(&self, spend: Spend) -> anyhow::Result<()> {
        ensure!(
            spend.tid < self.next_tid,
            "spend outside canonical ID range"
        );
        let word = (spend.tid / 64) as usize;
        let mask = 1u64 << (spend.tid % 64);
        let previous = self.spent[word].fetch_or(mask, Ordering::Relaxed);
        ensure!(
            previous & mask == 0,
            "duplicate or previously finalized spend"
        );
        if spend.script_path {
            self.script_spent[word].fetch_or(mask, Ordering::Relaxed);
        }
        Ok(())
    }

    /// Wire order is MSB-first; the internal words are LSB-first.
    pub(crate) fn packed_spent(&self, start: u32, count: u32) -> anyhow::Result<Vec<u8>> {
        let end = start
            .checked_add(count)
            .context("spentness range overflow")?;
        ensure!(
            end <= self.next_tid,
            "spentness range exceeds canonical ID boundary"
        );
        let mut bytes = Vec::new();
        bytes.try_reserve_exact(count.div_ceil(8) as usize)?;
        let mut offset = 0;
        while offset < count {
            let tid = start + offset;
            let shift = tid % 64;
            let word = (tid / 64) as usize;
            let mut value = self.spent[word].load(Ordering::Relaxed) >> shift;
            let take = (count - offset).min(64);
            if shift != 0 && take > 64 - shift {
                value |= self.spent[word + 1].load(Ordering::Relaxed) << (64 - shift);
            }
            for i in 0..take.div_ceil(8) {
                bytes.push(((value >> (i * 8)) as u8).reverse_bits());
            }
            offset += take;
        }
        if count % 8 != 0 {
            *bytes.last_mut().expect("nonempty bitmap") &= u8::MAX << (8 - count % 8);
        }
        Ok(bytes)
    }

    pub(crate) fn read_range(&self, first_tid: u32, count: u32) -> anyhow::Result<SpendRange> {
        let end = first_tid
            .checked_add(count)
            .context("spentness range overflow")?;
        ensure!(
            end <= self.next_tid,
            "spentness range exceeds canonical ID boundary"
        );
        let start = (first_tid / 64) as usize;
        let end = if count == 0 {
            start
        } else {
            end.div_ceil(64) as usize
        };
        let read = |bitmap: &[AtomicU64]| {
            let mut words: Vec<_> = bitmap[start..end]
                .iter()
                .map(|word| word.load(Ordering::Relaxed))
                .collect();
            // Exclude neighbouring tIDs sharing the first/last word, so an
            // unrelated spend cannot invalidate a cached creation block.
            if let Some(first) = words.first_mut() {
                *first &= u64::MAX << (first_tid % 64);
            }
            if let Some(last) = words.last_mut() {
                let tail = (first_tid + count) % 64;
                if tail != 0 {
                    *last &= (1u64 << tail) - 1;
                }
            }
            words
        };
        Ok(SpendRange {
            first_tid,
            count,
            spent: read(&self.spent),
            script_spent: read(&self.script_spent),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn packed_spent_matches_independent_canonical_pages() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../tests/fixtures/spentness/expectations.json"
        ))
        .unwrap();
        let next = fixture["next_tid"].as_u64().unwrap() as u32;
        let mut store = SpentnessStore::default();
        store.grow(next).unwrap();
        for (field, script_path) in [("key_spends", false), ("script_spends", true)] {
            for tid in fixture[field].as_array().unwrap() {
                store
                    .record(Spend {
                        tid: tid.as_u64().unwrap() as u32,
                        script_path,
                    })
                    .unwrap();
            }
        }
        for case in fixture["cases"].as_array().unwrap() {
            let start = case["start"].as_u64().unwrap() as u32;
            let count = case["count"].as_u64().unwrap() as u32;
            assert_eq!(
                store
                    .packed_spent(start, count)
                    .unwrap()
                    .iter()
                    .map(|byte| format!("{byte:02x}"))
                    .collect::<String>(),
                case["hex"].as_str().unwrap(),
                "{case}"
            );
        }
        assert!(store.packed_spent(next, 1).is_err());
        assert!(store.packed_spent(u32::MAX, 1).is_err());
    }

    #[test]
    fn bitmap_bytes_include_both_word_rounded_maps() {
        assert_eq!(spentness_bytes(0), 0);
        assert_eq!(spentness_bytes(1), 16);
        assert_eq!(spentness_bytes(64), 16);
        assert_eq!(spentness_bytes(65), 32);
        assert_eq!(spentness_bytes(350_000_000), 87_500_000);
        assert_eq!(MAX_SPENTNESS_BYTES, 1024 * 1024 * 1024);
    }

    #[test]
    fn range_equality_ignores_neighbours_on_both_boundaries() {
        let mut store = SpentnessStore::default();
        store.grow(130).unwrap();
        let before = store.read_range(63, 66).unwrap();
        for tid in [62, 129] {
            store
                .record(Spend {
                    tid,
                    script_path: true,
                })
                .unwrap();
        }
        assert_eq!(before, store.read_range(63, 66).unwrap());
        store
            .record(Spend {
                tid: 128,
                script_path: false,
            })
            .unwrap();
        assert_ne!(before, store.read_range(63, 66).unwrap());
    }

    #[test]
    fn parallel_spends_share_words_without_lost_bits() {
        let mut store = SpentnessStore::default();
        store.grow(129).unwrap();
        std::thread::scope(|scope| {
            for i in 0..4 {
                let store = &store;
                scope.spawn(move || {
                    for tid in (i..128).step_by(4) {
                        store
                            .record(Spend {
                                tid,
                                script_path: tid % 2 == 0,
                            })
                            .unwrap();
                    }
                });
            }
        });
        let range = store.read_range(63, 66).unwrap();
        for tid in 63..128 {
            assert_eq!(
                range.get(tid).unwrap(),
                if tid % 2 == 0 {
                    SpendState::ScriptPath
                } else {
                    SpendState::KeyPath
                }
            );
        }
        assert_eq!(range.get(128).unwrap(), SpendState::Unspent);
        assert!(store
            .record(Spend {
                tid: 63,
                script_path: false
            })
            .is_err());
        assert!(store
            .record(Spend {
                tid: 129,
                script_path: false
            })
            .is_err());
        assert!(store.read_range(128, 2).is_err());
        store.grow(193).unwrap();
        assert_eq!(
            store.read_range(128, 65).unwrap().get(192).unwrap(),
            SpendState::Unspent
        );
    }
}
