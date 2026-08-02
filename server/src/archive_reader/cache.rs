//! Bounded response reuse across committed publications with unchanged spentness.
use super::ServedBlock;
use crate::policy::ResponsePolicy;
use btc_data_archive::{bitmap::SpendRange, manifest::Publication};
use std::collections::VecDeque;
#[cfg(feature = "indexer")]
use std::ops::Range;
use std::sync::Arc;

type Key = (u64, ResponsePolicy);

#[derive(Debug)]
struct Entry {
    response: CachedResponse,
    range: SpendRange,
}

#[derive(Debug, Clone)]
pub(super) struct CachedResponse {
    pub block: ServedBlock,
    #[cfg(feature = "indexer")]
    pub tid_range: Range<u32>,
}

#[derive(Debug)]
pub(super) struct ResponseCache {
    // MRU at the back. A small entry cap bounds lookup and eviction overhead.
    entries: VecDeque<(Key, Entry, usize)>,
    publication: Option<Arc<Publication>>,
    bytes: usize,
    max_bytes: usize,
    max_entries: usize,
}

impl ResponseCache {
    pub(super) fn new(max_bytes: usize, max_entries: usize) -> Self {
        Self {
            entries: VecDeque::new(),
            publication: None,
            bytes: 0,
            max_bytes,
            max_entries,
        }
    }

    pub(super) fn usage(&self) -> crate::archive_limits::ArchiveCacheUsage {
        crate::archive_limits::ArchiveCacheUsage {
            entries: self.entries.len(),
            charged_bytes: self.bytes,
        }
    }

    pub(super) fn set_byte_limit(&mut self, max_bytes: usize) {
        self.max_bytes = max_bytes;
        while self.bytes > self.max_bytes {
            let (_, _, weight) = self.entries.pop_front().expect("nonempty cache");
            self.bytes -= weight;
        }
    }

    pub(super) fn empty_with_same_limits(&self) -> Self {
        Self::new(self.max_bytes, self.max_entries)
    }

    /// Advance the cache only after proving the old committed prefix is still
    /// present. Recheck exact, masked bitmap ranges rather than the encoded bytes.
    pub(super) fn advance(
        &mut self,
        publication: Arc<Publication>,
        prefix_matches: impl FnOnce(&Publication) -> bool,
        mut range_matches: impl FnMut(&SpendRange) -> bool,
    ) {
        if self.publication.as_deref() == Some(publication.as_ref())
            || self
                .publication
                .as_ref()
                .is_some_and(|current| current.epoch > publication.epoch)
        {
            return;
        }
        if !self.entries.is_empty() && self.publication.as_deref().is_some_and(prefix_matches) {
            self.entries
                .retain(|(_, entry, _)| range_matches(&entry.range));
            self.bytes = self.entries.iter().map(|(_, _, weight)| *weight).sum();
        } else {
            self.entries.clear();
            self.bytes = 0;
        }
        self.publication = Some(publication);
    }

    pub(super) fn get(&mut self, key: Key, publication: &Publication) -> Option<CachedResponse> {
        if self.publication.as_deref() != Some(publication) {
            return None;
        }
        let index = self.entries.iter().position(|(k, _, _)| *k == key)?;
        let item = self.entries.remove(index)?;
        let block = item.1.response.clone();
        self.entries.push_back(item);
        Some(block)
    }

    fn remove(&mut self, key: Key) {
        if let Some(index) = self.entries.iter().position(|(k, _, _)| *k == key) {
            let (_, _, weight) = self.entries.remove(index).expect("existing entry");
            self.bytes -= weight;
        }
    }

    pub(super) fn insert(
        &mut self,
        key: Key,
        block: ServedBlock,
        publication: Arc<Publication>,
        range: SpendRange,
    ) {
        // An older in-flight response must not repopulate the new publication.
        if let Some(current) = &self.publication {
            if current.as_ref() != publication.as_ref() {
                return;
            }
        } else {
            self.publication = Some(Arc::clone(&publication));
        }
        self.remove(key);
        // Conservatively charge the shared publication to each entry.
        let weight = std::mem::size_of::<Publication>()
            .saturating_add(publication.manifest.network.capacity())
            .saturating_add(
                publication
                    .manifest
                    .tip
                    .as_ref()
                    .map_or(0, |tip| tip.block_hash.capacity()),
            )
            .saturating_add(range.allocated_bytes())
            .saturating_add(block.payload.len())
            .saturating_add(2 * std::mem::size_of::<usize>())
            .saturating_add(std::mem::size_of::<(Key, Entry, usize)>())
            .saturating_add(2 * std::mem::size_of::<usize>());
        if self.max_entries == 0 || weight > self.max_bytes {
            return;
        }
        while self.entries.len() >= self.max_entries || self.bytes > self.max_bytes - weight {
            let (_, _, old_weight) = self.entries.pop_front().expect("nonempty cache");
            self.bytes -= old_weight;
        }
        self.entries.push_back((
            key,
            Entry {
                response: CachedResponse {
                    block,
                    #[cfg(feature = "indexer")]
                    tid_range: range.tids(),
                },
                range,
            },
            weight,
        ));
        self.bytes += weight;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bitcoin::hashes::Hash;
    fn publication() -> Arc<Publication> {
        Arc::new(Publication {
            manifest: btc_data_archive::manifest::Manifest {
                network: "regtest".into(),
                start_height: 1,

                tip: None,
            },
            epoch: 0,
        })
    }
    fn empty_range() -> SpendRange {
        btc_data_archive::Archive::new(".")
            .read_spend_range(0, 0)
            .unwrap()
    }
    fn put(cache: &mut ResponseCache, height: u64) {
        cache.insert(
            (height, ResponsePolicy::default()),
            ServedBlock {
                expanded_bytes: 0,

                payload: vec![1; 16].into(),
                block_hash: bitcoin::BlockHash::from_byte_array([0; 32]),
            },
            publication(),
            empty_range(),
        );
    }

    #[test]
    fn stale_fill_cannot_overwrite_new_publication() {
        let mut cache = ResponseCache::new(4096, 2);
        let previous = publication();
        put(&mut cache, 1);
        let key = (1, ResponsePolicy::default());
        let block = cache.get(key, &previous).unwrap().block;
        let mut current = previous.as_ref().clone();
        current.epoch += 2;
        let current = Arc::new(current);
        cache.advance(current.clone(), |_| false, |_| true);
        cache.advance(previous.clone(), |_| true, |_| true);
        cache.insert(key, block.clone(), previous.clone(), empty_range());
        assert!(cache.get(key, &current).is_none());
        cache.insert(key, block, current.clone(), empty_range());
        assert!(cache.get(key, &previous).is_none());
        assert!(cache.get(key, &current).is_some());
    }

    #[test]
    fn response_clones_share_immutable_allocations() {
        let mut c = ResponseCache::new(4096, 2);
        put(&mut c, 1);
        let a = c
            .get((1, ResponsePolicy::default()), &publication())
            .unwrap();
        let b = c
            .get((1, ResponsePolicy::default()), &publication())
            .unwrap();
        assert!(Arc::ptr_eq(&a.block.payload, &b.block.payload));
    }
    #[test]
    fn lru_entry_limit_and_replacement_accounting() {
        let mut cache = ResponseCache::new(4096, 2);
        put(&mut cache, 1);
        let one = cache.bytes;
        put(&mut cache, 1);
        assert_eq!(cache.bytes, one);
        put(&mut cache, 2);
        assert!(cache
            .get((1, ResponsePolicy::default()), &publication())
            .is_some());
        put(&mut cache, 3);
        assert!(cache
            .get((2, ResponsePolicy::default()), &publication())
            .is_none());
        assert_eq!(cache.bytes, one * 2);
    }

    #[test]
    fn shrinking_cache_evicts_lru_and_limits_later_fills() {
        let mut cache = ResponseCache::new(4096, 8);
        put(&mut cache, 1);
        let one = cache.bytes;
        put(&mut cache, 2);
        cache.set_byte_limit(one);
        assert_eq!(cache.bytes, one);
        assert!(cache
            .get((1, ResponsePolicy::default()), &publication())
            .is_none());
        assert!(cache
            .get((2, ResponsePolicy::default()), &publication())
            .is_some());
        cache.set_byte_limit(0);
        put(&mut cache, 3);
        assert_eq!(cache.bytes, 0);
        assert!(cache.entries.is_empty());
    }

    #[test]
    fn byte_limit_and_disabled_cache() {
        let mut probe = ResponseCache::new(4096, 2);
        put(&mut probe, 1);
        let mut cache = ResponseCache::new(probe.bytes, 100);
        put(&mut cache, 1);
        put(&mut cache, 2);
        assert_eq!(cache.entries.len(), 1);
        assert!(cache
            .get((1, ResponsePolicy::default()), &publication())
            .is_none());
        for (bytes, entries) in [(0, 2), (4096, 0), (1, 2)] {
            let mut cache = ResponseCache::new(bytes, entries);
            put(&mut cache, 1);
            assert_eq!(cache.bytes, 0);
            assert!(cache.entries.is_empty());
        }
    }
}
