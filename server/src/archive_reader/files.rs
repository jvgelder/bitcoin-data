use super::cache::{CachedResponse, ResponseCache};
use crate::archive_limits::ArchiveBusy;
use crate::archive_reader::ServedBlock;
use crate::policy::{filter_spend_states, ResponsePolicy};
use anyhow::Context;
use btc_data_archive::bitmap::SpendRange;
use btc_data_archive::limits::ArchiveReadLimits;
use btc_data_archive::manifest::{Manifest, Publication};
use btc_data_archive::{Archive, SpentnessSnapshot};
use std::hash::{Hash, Hasher};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

#[derive(Debug, Clone)]
pub struct FileArchive {
    store: Archive,
    workers: Arc<tokio::sync::Semaphore>,
    response_cache: Arc<Mutex<ResponseCache>>,
    // Fixed stripes bound single-flight bookkeeping even for arbitrary heights.
    fills: Arc<[Mutex<()>; 64]>,
}

/// Shared by the blocks of a single response, never cached across publication.
#[derive(Debug)]
pub struct CommittedRead {
    store: Archive,
    publication: Arc<Publication>,
    snapshot: SpentnessSnapshot,
}

impl CommittedRead {
    pub(crate) fn tip(&self) -> &btc_data_archive::manifest::ChainTip {
        self.publication
            .manifest
            .tip
            .as_ref()
            .expect("prepared committed tip")
    }

    fn ensure_current(&self) -> anyhow::Result<()> {
        self.store.ensure_publication(&self.publication)
    }

    pub(crate) async fn finish(self: Arc<Self>) -> anyhow::Result<()> {
        tokio::task::spawn_blocking(move || self.ensure_current()).await?
    }
}

/// A spend-only response pins publication without constructing output states.
#[derive(Debug)]
pub struct CommittedSpendsRead {
    store: Archive,
    publication: Publication,
}

impl CommittedSpendsRead {
    #[cfg(feature = "indexer")]
    pub(crate) fn tip_height(&self) -> u64 {
        self.publication
            .manifest
            .tip
            .as_ref()
            .expect("prepared committed tip")
            .height
    }

    fn read(&self, height: u64) -> anyhow::Result<(bitcoin::BlockHash, Box<[u8]>)> {
        let manifest = &self.publication.manifest;
        let tip = manifest
            .tip
            .as_ref()
            .context("archive has no committed tip")?;
        anyhow::ensure!(
            (manifest.start_height..=tip.height).contains(&height),
            "spend history outside committed archive"
        );
        let (hash, encoded) = self.store.read_spends(height)?;
        if height == tip.height {
            anyhow::ensure!(
                hash.to_string() == tip.block_hash,
                "manifest and committed archive tip hashes disagree"
            );
        }
        Ok((hash, encoded))
    }

    pub(crate) async fn finish(self: Arc<Self>) -> anyhow::Result<()> {
        tokio::task::spawn_blocking(move || self.store.ensure_publication(&self.publication))
            .await?
    }
}

fn normalized_policy(height: u64, policy: ResponsePolicy) -> ResponsePolicy {
    ResponsePolicy {
        served_tip: None,
        cutthrough: policy
            .cutthrough
            .filter(|c| height >= c.start_height)
            .map(|_| crate::policy::CutThrough {
                start_height: height,
            }),
        ..policy
    }
}

impl FileArchive {
    pub fn archive(&self) -> &Archive {
        &self.store
    }

    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self::with_cache_limits(root, 64 * 1024 * 1024, 128)
    }

    /// Limits apply to retained entries; zero disables caching. Clones share the cache.
    pub fn with_cache_limits(
        root: impl Into<PathBuf>,
        max_bytes: usize,
        max_entries: usize,
    ) -> Self {
        Self::from_archive(Archive::new(root), max_bytes, max_entries)
    }

    pub fn from_archive(store: Archive, max_bytes: usize, max_entries: usize) -> Self {
        let workers = Arc::new(tokio::sync::Semaphore::new(store.limits().workers));
        Self {
            store,
            workers,
            response_cache: Arc::new(Mutex::new(ResponseCache::new(max_bytes, max_entries))),
            fills: Arc::new(std::array::from_fn(|_| Mutex::new(()))),
        }
    }

    pub fn with_read_limits(mut self, limits: ArchiveReadLimits) -> anyhow::Result<Self> {
        self.store = self.store.with_read_limits(limits)?;
        self.workers = Arc::new(tokio::sync::Semaphore::new(limits.workers));
        self.reset_cache();
        Ok(self)
    }
    // A changed archive or read budget cannot reuse the old cache's entries.
    fn reset_cache(&mut self) {
        let empty =
            btc_data_core::sync::lock_unpoisoned(&self.response_cache).empty_with_same_limits();
        self.response_cache = Arc::new(Mutex::new(empty));
        self.fills = Arc::new(std::array::from_fn(|_| Mutex::new(())));
    }
    /// Change the shared retained-response reservation, evicting immediately on shrink.
    pub fn set_cache_byte_limit(&self, bytes: usize) {
        btc_data_core::sync::lock_unpoisoned(&self.response_cache).set_byte_limit(bytes);
    }
    pub fn cache_usage(&self) -> crate::archive_limits::ArchiveCacheUsage {
        btc_data_core::sync::lock_unpoisoned(&self.response_cache).usage()
    }
    pub(crate) async fn worker_permit(&self) -> anyhow::Result<tokio::sync::OwnedSemaphorePermit> {
        Ok(self.workers.clone().acquire_owned().await?)
    }
    fn permit(&self) -> anyhow::Result<tokio::sync::OwnedSemaphorePermit> {
        self.workers
            .clone()
            .try_acquire_owned()
            .map_err(|_| ArchiveBusy.into())
    }

    /// Serve at the committed snapshot. The publication epoch guards bitmap reads.
    pub fn read_block_with_policy_from_committed_manifest(
        &self,
        height: u64,
        policy: ResponsePolicy,
    ) -> anyhow::Result<ServedBlock> {
        let _permit = self.permit()?;
        self.read_block_with_policy_from_committed_manifest_inner(height, policy)
    }

    fn prepare_committed(&self, policy: ResponsePolicy) -> anyhow::Result<Option<CommittedRead>> {
        let publication = Arc::new(self.store.read_publication()?);
        let manifest = &publication.manifest;
        let Some(tip) = manifest.tip.as_ref() else {
            return Ok(None);
        };
        let served_tip = policy.served_tip.unwrap_or(tip.height).min(tip.height);
        if served_tip != tip.height {
            return Err(crate::archive_reader::LiveChainChanged.into());
        }
        let snapshot = self
            .store
            .prepare_spentness_snapshot(manifest, served_tip)?;
        self.advance_cache(&publication, &snapshot);
        Ok(Some(CommittedRead {
            store: self.store.clone(),
            publication,
            snapshot,
        }))
    }

    pub(crate) async fn committed_bitmap(
        &self,
        start: u32,
        max_bits: u32,
        expected: Option<&btc_data_archive::manifest::ChainTip>,
    ) -> anyhow::Result<(u32, Vec<u8>)> {
        let permit = self.worker_permit().await?;
        let store = self.store.clone();
        let expected = expected.cloned();
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let publication = store.read_publication()?;
            let manifest = &publication.manifest;
            let tip = manifest.tip.as_ref();
            if expected
                .as_ref()
                .is_some_and(|expected| tip != Some(expected))
            {
                return Err(crate::archive_reader::LiveChainChanged.into());
            }
            let Some(tip) = tip else {
                return Ok((0, Vec::new()));
            };
            let result = store
                .prepare_spentness_snapshot(manifest, tip.height)
                .and_then(|snapshot| store.snapshot_bitmap(start, max_bits, &snapshot));
            store
                .ensure_publication(&publication)
                .map_err(|_| crate::archive_reader::LiveChainChanged)?;
            result
        })
        .await?
    }

    fn advance_cache(&self, publication: &Arc<Publication>, snapshot: &SpentnessSnapshot) {
        btc_data_core::sync::lock_unpoisoned(&self.response_cache).advance(
            Arc::clone(publication),
            |previous| {
                let old = &previous.manifest;
                let new = &publication.manifest;
                old.network == new.network
                    && old.start_height == new.start_height
                    && old
                        .tip
                        .as_ref()
                        .zip(new.tip.as_ref())
                        .is_some_and(|(old, new)| {
                            old.height < new.height
                                && self
                                    .store
                                    .read_block_tip(old.height)
                                    .is_ok_and(|(hash, _)| hash.to_string() == old.block_hash)
                        })
            },
            |range| {
                let tids = range.tids();
                self.store
                    .snapshot_range(tids.start, tids.end - tids.start, snapshot)
                    .is_ok_and(|current| current == *range)
            },
        );
    }

    fn fill_guard(&self, height: u64, policy: ResponsePolicy) -> std::sync::MutexGuard<'_, ()> {
        let mut hash = std::collections::hash_map::DefaultHasher::new();
        (height, policy).hash(&mut hash);
        btc_data_core::sync::lock_unpoisoned(&self.fills[hash.finish() as usize % self.fills.len()])
    }

    // Warm hits never wait for unrelated fills that happen to share a stripe.
    // On a miss, hold the guard through encoding and recheck after waiting.
    fn cached_or_fill(
        &self,
        key: (u64, ResponsePolicy),
        publication: &Publication,
    ) -> (
        Option<CachedResponse>,
        Option<std::sync::MutexGuard<'_, ()>>,
    ) {
        let lookup =
            || btc_data_core::sync::lock_unpoisoned(&self.response_cache).get(key, publication);
        if let Some(cached) = lookup() {
            return (Some(cached), None);
        }
        let fill = self.fill_guard(key.0, key.1);
        (lookup(), Some(fill))
    }

    pub(crate) async fn prepare_response(
        &self,
        policy: ResponsePolicy,
    ) -> anyhow::Result<Option<Arc<CommittedRead>>> {
        let permit = self.worker_permit().await?;
        let archive = self.clone();
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            Ok(archive.prepare_committed(policy)?.map(Arc::new))
        })
        .await?
    }

    // The HTTP ArchiveBackend already holds a worker permit.
    fn read_block_with_policy_from_committed_manifest_inner(
        &self,
        height: u64,
        policy: ResponsePolicy,
    ) -> anyhow::Result<ServedBlock> {
        let committed = self
            .prepare_committed(policy)?
            .context("archive manifest has no committed tip")?;
        let block = self.read_committed_block(height, policy, &committed)?;
        committed.ensure_current()?;
        Ok(block)
    }

    fn read_committed_block(
        &self,
        height: u64,
        policy: ResponsePolicy,
        committed: &CommittedRead,
    ) -> anyhow::Result<ServedBlock> {
        let policy = normalized_policy(height, policy);
        let key = (height, policy);
        let (cached, _fill) = self.cached_or_fill(key, &committed.publication);
        if let Some(block) = cached {
            return Ok(block.block);
        }
        let (block, range, statuses) = self.read_committed_states(height, committed)?;
        let served = filter_spend_states(&block, &statuses, policy)?;
        btc_data_core::sync::lock_unpoisoned(&self.response_cache).insert(
            key,
            served.clone(),
            Arc::clone(&committed.publication),
            range,
        );
        Ok(served)
    }

    fn read_committed_states(
        &self,
        height: u64,
        committed: &CommittedRead,
    ) -> anyhow::Result<(
        btc_data_archive::model::StoredLightBlock,
        SpendRange,
        Vec<btc_data_archive::bitmap::SpendState>,
    )> {
        let tip = committed.tip();
        anyhow::ensure!(
            (committed.publication.manifest.start_height..=tip.height).contains(&height),
            "requested block is outside committed archive"
        );
        let block = self.store.read_block(height)?;
        if height == tip.height {
            anyhow::ensure!(
                block.block_hash.to_string() == tip.block_hash,
                "manifest and committed archive tip hashes disagree"
            );
        }
        let range = self.store.snapshot_range(
            block.first_tid,
            block.p2tr_output_count,
            &committed.snapshot,
        )?;
        let states = block
            .outputs
            .iter()
            .map(|output| range.get(output.tid))
            .collect::<anyhow::Result<_>>()?;
        Ok((block, range, states))
    }

    pub(crate) async fn read_prepared_block(
        &self,
        height: u64,
        policy: ResponsePolicy,
        committed: Arc<CommittedRead>,
    ) -> anyhow::Result<ServedBlock> {
        let permit = self.worker_permit().await?;
        let archive = self.clone();
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            archive.read_committed_block(height, policy, &committed)
        })
        .await?
    }

    /// Live serving overlays volatile spends on durable output ranges without
    /// caching a response across different RAM tips or branch revisions.
    #[cfg(feature = "indexer")]
    pub(crate) async fn read_block_with_live_spends(
        &self,
        height: u64,
        policy: ResponsePolicy,
        reader: btc_data_indexer::pipeline::IndexReader,
        committed: Arc<CommittedRead>,
    ) -> anyhow::Result<ServedBlock> {
        use btc_data_indexer::tip_buffer::RamLookup;
        let permit = self.worker_permit().await?;
        let archive = self.clone();
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let revision = reader.revision();
            let served_tip = policy.served_tip.unwrap_or(committed.tip().height);
            let result =
                archive.read_live_block(height, policy, &committed, |range| {
                    match reader.recent_spends(range.start, range.end, served_tip) {
                        RamLookup::Found(spends) => Ok(spends),
                        _ => Err(crate::archive_reader::LiveChainChanged.into()),
                    }
                })?;
            if revision != reader.revision() {
                return Err(crate::archive_reader::LiveChainChanged.into());
            }
            Ok(result)
        })
        .await?
    }

    #[cfg(feature = "indexer")]
    fn read_live_block(
        &self,
        height: u64,
        policy: ResponsePolicy,
        committed: &CommittedRead,
        recent_spends: impl FnOnce(
            std::ops::Range<u32>,
        ) -> anyhow::Result<
            Vec<(u32, btc_data_core::output_status::OutputStatus)>,
        >,
    ) -> anyhow::Result<ServedBlock> {
        use btc_data_archive::bitmap::SpendState;
        let policy = normalized_policy(height, policy);
        let key = (height, policy);
        let (cached, _fill) = self.cached_or_fill(key, &committed.publication);
        let (block, range, mut states, spends) = if let Some(cached) = cached {
            let spends = recent_spends(cached.tid_range)?;
            if spends.is_empty() {
                return Ok(cached.block);
            }
            let (block, range, states) = self.read_committed_states(height, committed)?;
            (block, range, states, spends)
        } else {
            let (block, range, states) = self.read_committed_states(height, committed)?;
            let spends = recent_spends(range.tids())?;
            (block, range, states, spends)
        };
        let unchanged = spends.is_empty();
        for (tid, status) in spends {
            if let Ok(index) = block
                .outputs
                .binary_search_by_key(&tid, |output| output.tid)
            {
                states[index] = if status.is_script_path_spent() {
                    SpendState::ScriptPath
                } else {
                    SpendState::KeyPath
                };
            }
        }
        let result = filter_spend_states(&block, &states, policy)?;
        if unchanged {
            btc_data_core::sync::lock_unpoisoned(&self.response_cache).insert(
                key,
                result.clone(),
                Arc::clone(&committed.publication),
                range,
            );
        }
        Ok(result)
    }
}

#[async_trait::async_trait]
impl crate::archive_reader::ArchiveBackend for FileArchive {
    async fn recovery_epoch(&self) -> anyhow::Result<u64> {
        let permit = self.worker_permit().await?;
        let archive = self.clone();
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            archive.store.read_recovery_epoch()
        })
        .await?
    }
    async fn manifest(&self) -> anyhow::Result<Manifest> {
        let permit = self.worker_permit().await?;
        let archive = self.clone();
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            archive.store.read_manifest()
        })
        .await?
    }
    async fn read_bitmap_page(
        &self,
        start: u32,
        max_bits: u32,
        tip: &btc_data_archive::manifest::ChainTip,
    ) -> anyhow::Result<crate::spentness::BitmapPage> {
        let (next, bits) = self.committed_bitmap(start, max_bits, Some(tip)).await?;
        crate::spentness::BitmapPage::new(start, next, max_bits, bits)
    }
    async fn read_spends(&self, height: u64) -> anyhow::Result<(bitcoin::BlockHash, Box<[u8]>)> {
        let committed = self
            .begin_spend_response()
            .await?
            .context("archive has no committed tip")?;
        let result = self.read_response_spends(height, Some(&committed)).await?;
        committed.finish().await?;
        Ok(result)
    }
    async fn begin_spend_response(&self) -> anyhow::Result<Option<Arc<CommittedSpendsRead>>> {
        let permit = self.worker_permit().await?;
        let store = self.store.clone();
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let publication = store.read_publication()?;
            Ok(publication
                .manifest
                .tip
                .is_some()
                .then(|| Arc::new(CommittedSpendsRead { store, publication })))
        })
        .await?
    }
    async fn read_response_spends(
        &self,
        height: u64,
        committed: Option<&Arc<CommittedSpendsRead>>,
    ) -> anyhow::Result<(bitcoin::BlockHash, Box<[u8]>)> {
        let committed = committed
            .context("missing committed spend response")?
            .clone();
        let permit = self.worker_permit().await?;
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            committed.read(height)
        })
        .await?
    }
    async fn begin_block_response(
        &self,
        policy: ResponsePolicy,
    ) -> anyhow::Result<Option<Arc<CommittedRead>>> {
        self.prepare_response(policy).await
    }
    async fn read_response_block(
        &self,
        height: u64,
        policy: ResponsePolicy,
        committed: Option<&Arc<CommittedRead>>,
    ) -> anyhow::Result<ServedBlock> {
        self.read_prepared_block(
            height,
            policy,
            committed
                .context("missing committed response snapshot")?
                .clone(),
        )
        .await
    }
    async fn read_block(&self, height: u64, policy: ResponsePolicy) -> anyhow::Result<ServedBlock> {
        let permit = self.worker_permit().await?;
        let archive = self.clone();
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            archive.read_block_with_policy_from_committed_manifest_inner(height, policy)
        })
        .await?
    }
}

#[cfg(test)]
use crate::archive_fixture;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{archive_reader::ArchiveBackend, policy::CutThrough};
    use bitcoin::hashes::Hash;
    use btc_data_archive::{
        bitmap::{Spend, SpendState},
        manifest::ChainTip,
        model::StoredLightBlock,
    };
    use std::fs;

    fn archive() -> (FileArchive, crate::test_support::TestDir) {
        let dir = crate::test_support::TestDir::new("bitmap-archive");
        (FileArchive::new(dir.path()), dir)
    }
    fn commit_tip(archive: &FileArchive, tip: &StoredLightBlock) {
        archive
            .archive()
            .write_manifest(&Manifest {
                network: "regtest".into(),
                start_height: 1,

                tip: Some(ChainTip {
                    height: tip.height,
                    block_hash: tip.block_hash.to_string(),
                }),
            })
            .unwrap();
    }
    fn creation(archive: &FileArchive) -> StoredLightBlock {
        let block = crate::test_block::one_group_block(1, 2);
        archive_fixture::publish(archive.archive(), &block, 0, &[]).unwrap();
        commit_tip(archive, &block);
        block
    }
    fn empty_block(height: u64, previous: &StoredLightBlock, public: &[u32]) -> StoredLightBlock {
        StoredLightBlock {
            height,
            block_hash: bitcoin::BlockHash::from_byte_array([height as u8; 32]),
            previous_block_hash: previous.block_hash,
            first_tid: previous.next_tid().unwrap(),
            p2tr_output_count: 0,
            tweaks: vec![],
            outputs: vec![],
            spent_tids: btc_data_archive::elias_delta::encode_spent_tids(public.iter().copied())
                .unwrap(),
            script_spent_tids: Box::default(),
        }
    }
    fn commit_spends(
        archive: &FileArchive,
        previous: &StoredLightBlock,
        spends: &[Spend],
        public: &[u32],
    ) -> StoredLightBlock {
        let block = empty_block(previous.height + 1, previous, public);
        archive_fixture::publish(archive.archive(), &block, block.first_tid, spends).unwrap();
        commit_tip(archive, &block);
        block
    }
    fn read(
        archive: &FileArchive,
        height: u64,
        policy: ResponsePolicy,
    ) -> anyhow::Result<ServedBlock> {
        archive.read_block_with_policy_from_committed_manifest(height, policy)
    }
    fn key(tid: u32) -> Spend {
        Spend {
            tid,
            script_path: false,
        }
    }
    fn script(tid: u32) -> Spend {
        Spend {
            tid,
            script_path: true,
        }
    }
    fn at(tip: u64) -> ResponsePolicy {
        ResponsePolicy {
            served_tip: Some(tip),
            ..Default::default()
        }
    }

    #[test]
    fn immutable_block_contains_both_spend_streams() {
        let (archive, _dir) = archive();
        let first = creation(&archive);
        let bytes = fs::read(archive.archive().block_path(1)).unwrap();
        let second = commit_spends(&archive, &first, &[key(0), script(1)], &[0]);
        assert_eq!(fs::read(archive.archive().block_path(1)).unwrap(), bytes);
        assert_eq!(
            archive.archive().read_block(2).unwrap().spent_tids,
            second.spent_tids
        );
        assert_eq!(
            archive
                .archive()
                .read_snapshot_states(&first, 2, 2)
                .unwrap(),
            [SpendState::KeyPath, SpendState::ScriptPath]
        );
    }
    #[test]
    fn historical_spentness_is_rejected() {
        let (archive, _dir) = archive();
        let first = creation(&archive);
        let second = commit_spends(&archive, &first, &[key(0)], &[0]);
        commit_spends(&archive, &second, &[script(1)], &[]);
        assert!(archive
            .archive()
            .read_snapshot_states(&first, 1, 3)
            .is_err());
        assert_eq!(
            archive
                .archive()
                .read_snapshot_states(&first, 3, 3)
                .unwrap(),
            [SpendState::KeyPath, SpendState::ScriptPath]
        );
    }

    #[tokio::test]
    async fn range_reuses_current_bitmap_and_rejects_changed_publication() {
        let (archive, _dir) = archive();
        let first = creation(&archive);
        let mut second = crate::test_block::one_group_block(2, 2);
        second.block_hash = bitcoin::BlockHash::from_byte_array([2; 32]);
        second.previous_block_hash = first.block_hash;
        second.first_tid = first.next_tid().unwrap();
        for output in &mut second.outputs {
            output.tid += second.first_tid;
            output.key = btc_data_archive::model::output_key::OutputKey::new(
                second.block_hash,
                output.key.original(),
            );
        }
        archive_fixture::publish(archive.archive(), &second, second.first_tid, &[key(0)]).unwrap();
        commit_tip(&archive, &second);
        let third = commit_spends(&archive, &second, &[script(1), key(2)], &[2]);
        let fourth = commit_spends(&archive, &third, &[script(3)], &[]);
        let snapshot = archive.begin_block_response(at(4)).await.unwrap().unwrap();
        // Test-only: hide these files so accidental repeated I/O fails. Restore
        // them before checking the response's publication metadata.
        let path = archive.archive().block_path(third.height);
        let manifest_path = archive.archive().manifest_path();
        let saved = fs::read(&path).unwrap();
        let saved_manifest = fs::read(&manifest_path).unwrap();
        fs::remove_file(&path).unwrap();
        fs::remove_file(&manifest_path).unwrap();
        let first_view = archive
            .read_response_block(1, at(4), Some(&snapshot))
            .await
            .unwrap();
        let second_view = archive
            .read_response_block(2, at(4), Some(&snapshot))
            .await
            .unwrap();
        fs::write(&path, saved).unwrap();
        fs::write(&manifest_path, saved_manifest).unwrap();
        assert_eq!(first_view.retained_output_count(), 1);
        assert_eq!(second_view.retained_output_count(), 1);
        snapshot.clone().finish().await.unwrap();
        commit_spends(&archive, &fourth, &[], &[]);
        assert!(snapshot.finish().await.is_err());
    }

    #[tokio::test]
    async fn empty_committed_manifest_has_no_snapshot() {
        let (archive, _dir) = archive();
        archive
            .archive()
            .write_manifest(&Manifest {
                network: "regtest".into(),
                start_height: 1,

                tip: None,
            })
            .unwrap();
        assert!(archive.begin_block_response(at(1)).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn historical_spentness_response_is_rejected_after_new_spends() {
        let (archive, _dir) = archive();
        let first = creation(&archive);
        assert_eq!(
            archive.committed_bitmap(0, 8, None).await.unwrap().1,
            vec![0]
        );
        let second = commit_spends(&archive, &first, &[key(0)], &[0]);
        commit_spends(&archive, &second, &[script(1)], &[]);
        assert!(read(&archive, 1, at(1)).is_err());
        assert_eq!(read(&archive, 1, at(3)).unwrap().retained_output_count(), 1);
    }
    #[test]
    fn wrong_committed_tip_hash_is_rejected() {
        let (archive, _dir) = archive();
        let mut first = creation(&archive);
        first.block_hash = bitcoin::BlockHash::all_zeros();
        commit_tip(&archive, &first);
        assert!(read(&archive, 1, at(1)).is_err());
    }
    #[test]
    fn cache_reuses_unchanged_ranges_across_commits() {
        let (archive, _dir) = archive();
        let first = creation(&archive);
        let before = read(&archive, 1, Default::default()).unwrap();
        let mut second = crate::test_block::one_group_block(2, 2);
        second.block_hash = bitcoin::BlockHash::from_byte_array([2; 32]);
        second.previous_block_hash = first.block_hash;
        second.first_tid = first.next_tid().unwrap();
        for output in &mut second.outputs {
            output.tid += second.first_tid;
            output.key = btc_data_archive::model::output_key::OutputKey::new(
                second.block_hash,
                output.key.original(),
            );
        }
        archive_fixture::publish(archive.archive(), &second, second.first_tid, &[]).unwrap();
        commit_tip(&archive, &second);
        let unchanged = read(&archive, 1, Default::default()).unwrap();
        assert!(Arc::ptr_eq(&before.payload, &unchanged.payload));
        let second_before = read(&archive, 2, Default::default()).unwrap();

        // The spend is in the same machine word as block one's tIDs, but
        // outside its exact range. Only block two should be invalidated.
        let third = commit_spends(&archive, &second, &[key(2)], &[2]);
        let path = archive.archive().block_path(1);
        let hidden = path.with_extension("hidden");
        fs::rename(&path, &hidden).unwrap();
        let unchanged = read(&archive, 1, Default::default()).unwrap();
        fs::rename(&hidden, &path).unwrap();
        assert!(Arc::ptr_eq(&before.payload, &unchanged.payload));
        let second_after = read(&archive, 2, Default::default()).unwrap();
        assert!(!Arc::ptr_eq(&second_before.payload, &second_after.payload));

        let fourth = commit_spends(&archive, &third, &[key(0)], &[0]);
        let spent = read(&archive, 1, Default::default()).unwrap();
        assert!(!Arc::ptr_eq(&before.payload, &spent.payload));
        commit_spends(&archive, &fourth, &[script(1)], &[]);
        let script_spent = read(&archive, 1, Default::default()).unwrap();
        assert_eq!(script_spent.retained_output_count(), 1);
        assert!(!Arc::ptr_eq(&spent.payload, &script_spent.payload));
    }

    #[tokio::test]
    async fn concurrent_cold_reads_share_retained_response() {
        let (archive, _dir) = archive();
        creation(&archive);
        let policy = ResponsePolicy::default();
        let committed = archive.prepare_response(policy).await.unwrap().unwrap();
        let (a, b, c, d) = tokio::join!(
            archive.read_prepared_block(1, policy, committed.clone()),
            archive.read_prepared_block(1, policy, committed.clone()),
            archive.read_prepared_block(1, policy, committed.clone()),
            archive.read_prepared_block(1, policy, committed.clone()),
        );
        let a = a.unwrap();
        for response in [b, c, d] {
            assert!(Arc::ptr_eq(&a.payload, &response.unwrap().payload));
        }
        assert_eq!(archive.cache_usage().entries, 1);
        committed.finish().await.unwrap();
    }

    #[test]
    fn cache_invalidation_on_publication_and_odd_epoch() {
        let (archive, _dir) = archive();
        let first = creation(&archive);
        let before = read(&archive, 1, Default::default()).unwrap();
        archive.archive().begin_recovery().unwrap();
        assert!(read(&archive, 1, Default::default()).is_err());
        archive.archive().finish_recovery().unwrap();
        commit_spends(&archive, &first, &[script(0)], &[]);
        let after = read(&archive, 1, Default::default()).unwrap();
        assert_eq!(before.retained_output_count(), 2);
        assert_eq!(after.retained_output_count(), 1);
    }
    #[tokio::test]
    async fn bitmap_pages_cover_canonical_gaps_both_spend_types_and_current_tip() {
        let (archive, _dir) = archive();
        let mut first = crate::test_block::one_group_block(1, 2);
        // tIDs 2..139 have no retained scan outputs, but each still has a bit.
        first.p2tr_output_count = 139;
        archive_fixture::publish(archive.archive(), &first, 0, &[]).unwrap();
        commit_tip(&archive, &first);
        let old_tip = archive.manifest().await.unwrap().tip.unwrap();
        let before = archive.read_bitmap_page(0, 8, &old_tip).await.unwrap();
        assert_eq!(
            (before.count, before.remaining, before.bits),
            (8, 131, vec![0])
        );
        let oracle: serde_json::Value = serde_json::from_str(include_str!(
            "../../../tests/fixtures/spentness/expectations.json"
        ))
        .unwrap();
        let mut spends = Vec::new();
        let mut public = Vec::new();
        for (name, script_path) in [("key_spends", false), ("script_spends", true)] {
            for tid in oracle[name].as_array().unwrap() {
                let tid = tid.as_u64().unwrap() as u32;
                spends.push(Spend { tid, script_path });
                if !script_path {
                    public.push(tid);
                }
            }
        }
        spends.sort_by_key(|spend| spend.tid);
        commit_spends(&archive, &first, &spends, &public);
        let tip = archive.manifest().await.unwrap().tip.unwrap();
        assert!(archive.read_bitmap_page(0, 8, &old_tip).await.is_err());
        for case in oracle["cases"].as_array().unwrap() {
            let start = case["start"].as_u64().unwrap() as u32;
            let limit = case["max_bytes"].as_u64().unwrap() as u32 * 8;
            let page = archive.read_bitmap_page(start, limit, &tip).await.unwrap();
            assert_eq!(u64::from(page.count), case["count"].as_u64().unwrap());
            assert_eq!(
                u64::from(page.remaining),
                case["remaining"].as_u64().unwrap()
            );
            assert_eq!(hex::encode(page.bits), case["hex"].as_str().unwrap());
        }
        assert!(archive
            .read_bitmap_page(140, 8, &tip)
            .await
            .unwrap_err()
            .is::<crate::spentness::BitmapStartOutsideRange>());
    }

    #[tokio::test]
    async fn production_archive_backend_reads_bitmap_snapshot() {
        let (archive, _dir) = archive();
        let first = creation(&archive);
        commit_spends(&archive, &first, &[key(0)], &[0]);
        assert!(ArchiveBackend::read_block(&archive, 1, at(1))
            .await
            .is_err());
        let tip = archive.manifest().await.unwrap().tip.unwrap();
        let page = archive.read_bitmap_page(0, 8, &tip).await.unwrap();
        assert_eq!((page.count, page.remaining, page.bits), (2, 0, vec![0x80]));
    }
    #[test]
    fn cutthrough_removes_only_fully_spent_group() {
        let (archive, _dir) = archive();
        let first = creation(&archive);
        let second = commit_spends(&archive, &first, &[key(0)], &[0]);
        let cut = ResponsePolicy {
            cutthrough: Some(CutThrough { start_height: 1 }),
            ..Default::default()
        };
        assert_eq!(read(&archive, 1, cut).unwrap().retained_output_count(), 2);
        commit_spends(&archive, &second, &[key(1)], &[1]);
        assert_eq!(read(&archive, 1, cut).unwrap().retained_output_count(), 0);
        assert_eq!(
            read(&archive, 1, Default::default())
                .unwrap()
                .retained_output_count(),
            2
        );
    }
    #[test]
    fn response_cache_separates_policies_and_shares_clones() {
        let (archive, _dir) = archive();
        creation(&archive);
        let normal = ResponsePolicy::default();
        let full = ResponsePolicy {
            full_output_keys: true,
            ..normal
        };
        let first = read(&archive, 1, normal).unwrap();
        let cloned = read(&archive.clone(), 1, normal).unwrap();
        assert!(Arc::ptr_eq(&first.payload, &cloned.payload));
        read(&archive, 1, full).unwrap();
        let publication = archive.archive().read_publication().unwrap();
        let mut cache = btc_data_core::sync::lock_unpoisoned(&archive.response_cache);
        assert!(cache
            .get((1, normalized_policy(1, normal)), &publication)
            .is_some());
        assert!(cache
            .get((1, normalized_policy(1, full)), &publication)
            .is_some());
    }
    #[test]
    fn equivalent_birthdays_share_cache_entries() {
        let (archive, _dir) = archive();
        let first = creation(&archive);
        let second = commit_spends(&archive, &first, &[key(0)], &[0]);
        let policy = |start_height| ResponsePolicy {
            cutthrough: Some(CutThrough { start_height }),
            ..Default::default()
        };
        let a = read(&archive, second.height, policy(1)).unwrap();
        let b = read(&archive, second.height, policy(2)).unwrap();
        assert!(Arc::ptr_eq(&a.payload, &b.payload));
        let a = read(&archive, first.height, policy(2)).unwrap();
        let b = read(&archive, first.height, Default::default()).unwrap();
        assert!(Arc::ptr_eq(&a.payload, &b.payload));
        assert_eq!(archive.cache_usage().entries, 2);
    }

    #[tokio::test]
    async fn spend_page_pins_publication_until_finish() {
        let (archive, _dir) = archive();
        let first = creation(&archive);
        let second = commit_spends(&archive, &first, &[key(0)], &[0]);
        let pinned = archive.begin_spend_response().await.unwrap().unwrap();
        assert_eq!(
            archive
                .read_response_spends(1, Some(&pinned))
                .await
                .unwrap()
                .0,
            first.block_hash
        );
        archive.archive().begin_recovery().unwrap();
        // Immutable spend rows remain readable from the pinned publication.
        assert_eq!(
            archive
                .read_response_spends(2, Some(&pinned))
                .await
                .unwrap(),
            (second.block_hash, second.spent_tids)
        );
        assert!(pinned.finish().await.is_err());
    }

    #[cfg(feature = "indexer")]
    #[test]
    fn live_cache_uses_tid_range_and_does_not_cache_overlaid_spends() {
        use btc_data_core::output_status::OutputStatus;
        let (archive, _dir) = archive();
        creation(&archive);
        let policy = at(2);
        let committed = archive.prepare_committed(policy).unwrap().unwrap();
        let base = archive
            .read_live_block(1, policy, &committed, |range| {
                assert_eq!(range, 0..2);
                Ok(vec![])
            })
            .unwrap();
        let path = archive.archive().block_path(1);
        let bytes = fs::read(&path).unwrap();
        fs::remove_file(&path).unwrap();
        let hit = archive
            .read_live_block(1, policy, &committed, |range| {
                assert_eq!(range, 0..2);
                Ok(vec![])
            })
            .unwrap();
        assert!(Arc::ptr_eq(&base.payload, &hit.payload));
        fs::write(&path, bytes).unwrap();
        let changed = archive
            .read_live_block(1, policy, &committed, |range| {
                assert_eq!(range, 0..2);
                // A script-path spend removes its slot. A key-path spend alone
                // retains the group now that the slot bitmap is no longer served.
                Ok(vec![(0, OutputStatus::spent(2, false))])
            })
            .unwrap();
        assert_eq!(changed.retained_output_count(), 1);
        let again = archive
            .read_live_block(1, policy, &committed, |_| Ok(vec![]))
            .unwrap();
        assert!(Arc::ptr_eq(&base.payload, &again.payload));
    }

    #[test]
    fn uncached_read_rejects_missing_or_malformed_block() {
        let (archive, dir) = archive();
        creation(&archive);
        let uncached = FileArchive::with_cache_limits(dir.path(), 0, 0);
        let path = archive.archive().block_path(1);
        let saved = fs::read(&path).unwrap();
        fs::remove_file(&path).unwrap();
        assert!(read(&uncached, 1, Default::default()).is_err());
        fs::write(&path, [0]).unwrap();
        assert!(read(&uncached, 1, Default::default()).is_err());
        fs::write(&path, saved).unwrap();
        assert!(read(&uncached, 1, Default::default()).is_ok());
    }
    #[tokio::test]
    async fn worker_permit_survives_cancellation_of_the_awaiter() {
        let archive = FileArchive::new("unused")
            .with_read_limits(ArchiveReadLimits {
                workers: 1,
                ..Default::default()
            })
            .unwrap();
        let permit = archive.permit().unwrap();
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let worker = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let _ = started_tx.send(());
            release_rx.recv().unwrap();
        });
        started_rx.await.unwrap();
        worker.abort();
        assert!(archive.permit().is_err());
        release_tx.send(()).unwrap();
        let _ = worker.await;
        assert!(archive.permit().is_ok());
    }
    #[tokio::test]
    async fn public_spend_history_is_independent_of_cutthrough() {
        let (archive, _dir) = archive();
        let first = creation(&archive);
        let second = commit_spends(&archive, &first, &[key(0), script(1)], &[0]);
        let policy = ResponsePolicy {
            cutthrough: Some(CutThrough { start_height: 1 }),
            ..Default::default()
        };
        assert_eq!(
            ArchiveBackend::read_block(&archive, 1, policy)
                .await
                .unwrap()
                .retained_output_count(),
            0
        );
        assert_eq!(
            archive.read_spends(2).await.unwrap(),
            (second.block_hash, second.spent_tids)
        );
    }
    #[test]
    fn script_spent_sibling_keeps_key_path_output() {
        let (archive, _dir) = archive();
        let first = creation(&archive);
        commit_spends(&archive, &first, &[script(0)], &[]);
        let served = read(&archive, 1, Default::default()).unwrap();
        assert_eq!(served.retained_output_count(), 1);
    }
    #[tokio::test]
    async fn unpublished_spending_block_does_not_change_served_bits() {
        let (archive, _dir) = archive();
        let first = creation(&archive);
        let next = empty_block(2, &first, &[0]);
        archive.archive().begin_recovery().unwrap();
        archive_fixture::stage(archive.archive(), &next, &[key(0)]).unwrap();
        assert!(read(&archive, 1, at(1)).is_err());
        archive.archive().remove_files_above(Some(1)).unwrap();
        commit_tip(&archive, &first);
        assert_eq!(
            archive.committed_bitmap(0, 8, None).await.unwrap().1,
            vec![0]
        );
        assert!(!archive.archive().block_path(2).exists());
    }
    #[test]
    fn restart_reconstructs_both_bitmaps_without_side_files() {
        let (archive, dir) = archive();
        let first = creation(&archive);
        let second = commit_spends(&archive, &first, &[key(0)], &[0]);
        commit_spends(&archive, &second, &[script(1)], &[]);
        drop(archive);
        let reopened = FileArchive::new(dir.path());
        reopened.archive().initialize_spentness().unwrap();
        assert_eq!(
            reopened
                .archive()
                .read_snapshot_states(&first, 3, 3)
                .unwrap(),
            [SpendState::KeyPath, SpendState::ScriptPath]
        );
        for name in [
            "spent.bits",
            "script_spent.bits",
            "spentness.redo",
            "spends",
        ] {
            assert!(!dir.path().join(name).exists());
        }
    }
    #[test]
    fn oversized_manifest_and_block_rejected_before_full_read() {
        let (archive, _dir) = archive();
        creation(&archive);
        // A warmed cache must not bypass a newly tightened read budget.
        read(&archive, 1, Default::default()).unwrap();
        for limits in [
            ArchiveReadLimits {
                manifest_bytes: 1,
                ..Default::default()
            },
            ArchiveReadLimits {
                block_bytes: 1,
                ..Default::default()
            },
        ] {
            let limited = archive.clone().with_read_limits(limits).unwrap();
            assert!(read(&limited, 1, Default::default()).is_err());
        }
        let archive = FileArchive::with_cache_limits(
            archive.archive().manifest_path().parent().unwrap(),
            0,
            0,
        );
        fs::File::create(archive.archive().block_path(1))
            .unwrap()
            .set_len(64 * 1024 * 1024 + 1)
            .unwrap();
        assert!(read(&archive, 1, Default::default()).is_err());
    }
    #[test]
    fn requested_height_and_tip_must_match_archive() {
        let (archive, _dir) = archive();
        creation(&archive);
        assert!(read(&archive, 2, at(2)).is_err());
        assert!(read(&archive, 1, at(0)).is_err());
    }
    #[test]
    fn cache_hit_does_not_reopen_immutable_block() {
        let (archive, _dir) = archive();
        creation(&archive);
        let before = read(&archive, 1, Default::default()).unwrap();
        // Test-only hide: a cache hit must not read or hash the block again.
        let path = archive.archive().block_path(1);
        let hidden = path.with_extension("hidden");
        fs::rename(&path, &hidden).unwrap();
        let after = read(&archive, 1, Default::default()).unwrap();
        fs::rename(&hidden, &path).unwrap();
        assert!(Arc::ptr_eq(&before.payload, &after.payload));
    }

    #[test]
    fn publication_change_at_same_height_invalidates_cached_response() {
        let (archive, _dir) = archive();
        let mut first = creation(&archive);
        read(&archive, 1, Default::default()).unwrap();
        first.block_hash = bitcoin::BlockHash::all_zeros();
        commit_tip(&archive, &first);
        assert!(read(&archive, 1, Default::default()).is_err());
    }
}
