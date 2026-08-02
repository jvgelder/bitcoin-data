//! Unified server view of committed disk blocks and the indexer's RAM buffer.
use crate::archive_reader::{
    ArchiveBackend, CommittedRead, CommittedSpendsRead, FileArchive, LiveChainChanged, ServedBlock,
};
use crate::policy::{filter_spend_states, ResponsePolicy};
use anyhow::Result;
use async_trait::async_trait;
use bitcoin::BlockHash;
use btc_data_archive::manifest::Manifest;
use btc_data_indexer::{pipeline::IndexReader, tip_buffer::RamLookup};
use std::{sync::Arc, time::Duration};
const COMMIT_WAIT: Duration = Duration::from_secs(60);

#[derive(Clone)]
pub struct LiveArchive {
    files: FileArchive,
    index: IndexReader,
}

impl LiveArchive {
    pub fn new(files: FileArchive, index: IndexReader) -> Self {
        Self { files, index }
    }

    async fn committed_manifest(&self) -> Result<Manifest> {
        if self.files.archive().manifest_path().exists() {
            return self.files.manifest().await;
        }
        Ok(self.index.identity().clone())
    }
}

#[async_trait]
impl ArchiveBackend for LiveArchive {
    async fn recovery_epoch(&self) -> Result<u64> {
        Ok(self
            .files
            .recovery_epoch()
            .await?
            .wrapping_add(self.index.revision()))
    }

    async fn manifest(&self) -> Result<Manifest> {
        let mut progress = self.index.subscribe();
        let deadline = tokio::time::Instant::now() + COMMIT_WAIT;
        loop {
            let generation = *progress.borrow_and_update();
            let mut manifest = self.committed_manifest().await?;
            let next = manifest
                .tip
                .as_ref()
                .map_or(manifest.start_height, |tip| tip.height + 1);
            if matches!(self.index.lookup_block(next, |_| ()), RamLookup::Committing) {
                tokio::time::timeout_at(deadline, progress.changed())
                    .await
                    .map_err(|_| crate::archive_limits::ArchiveBusy)??;
                continue;
            }
            if let Some(tip) = self.index.connected_tip(manifest.tip.as_ref()) {
                manifest.tip = Some(tip);
            }
            if *progress.borrow() != generation {
                continue;
            }
            return Ok(manifest);
        }
    }

    async fn read_bitmap_page(
        &self,
        start: u32,
        max_bits: u32,
        tip: &btc_data_archive::manifest::ChainTip,
    ) -> Result<crate::spentness::BitmapPage> {
        let progress = self.index.subscribe();
        let generation = *progress.borrow();
        let committed = self.committed_manifest().await?;
        let (committed_next, bits) = if let Some(committed_tip) = committed.tip.as_ref() {
            self.files
                .committed_bitmap(start, max_bits, Some(committed_tip))
                .await?
        } else {
            (0, Vec::new())
        };
        let next = if committed.tip.as_ref() == Some(tip) {
            committed_next
        } else {
            match self
                .index
                .lookup_block(tip.height, |block| (block.block_hash, block.next_tid()))
            {
                RamLookup::Found((hash, next)) if hash.to_string() == tip.block_hash => next?,
                _ => return Err(LiveChainChanged.into()),
            }
        };
        if next < committed_next {
            return Err(LiveChainChanged.into());
        }
        let mut page = crate::spentness::BitmapPage::new(start, next, max_bits, bits)?;
        if committed.tip.as_ref() != Some(tip) && page.count != 0 {
            match self
                .index
                .recent_spends(start, start + page.count, tip.height)
            {
                RamLookup::Found(spends) => {
                    for (tid, _) in spends {
                        page.mark_spent(tid - start);
                    }
                }
                _ => return Err(LiveChainChanged.into()),
            }
        }
        if self.manifest().await?.tip.as_ref() != Some(tip) || *progress.borrow() != generation {
            return Err(LiveChainChanged.into());
        }
        Ok(page)
    }

    async fn begin_block_response(
        &self,
        policy: ResponsePolicy,
    ) -> Result<Option<Arc<CommittedRead>>> {
        if self.files.archive().manifest_path().exists() {
            self.files.begin_block_response(policy).await
        } else {
            Ok(None)
        }
    }

    async fn read_response_block(
        &self,
        height: u64,
        policy: ResponsePolicy,
        committed: Option<&Arc<CommittedRead>>,
    ) -> Result<ServedBlock> {
        if let Some(committed) = committed {
            if height <= committed.tip().height {
                if policy
                    .served_tip
                    .is_some_and(|served| served > committed.tip().height)
                {
                    return self
                        .files
                        .read_block_with_live_spends(
                            height,
                            policy,
                            self.index.clone(),
                            committed.clone(),
                        )
                        .await;
                }
                return self
                    .files
                    .read_prepared_block(height, policy, committed.clone())
                    .await;
            }
        }
        // A commit or branch change during the response invalidates the pinned
        // view; the outer epoch guard handles retry. Do not mix in a newer view.
        let RamLookup::Found((block, states)) = self
            .index
            .lookup_with_spend_states(height, policy.served_tip)
        else {
            return Err(LiveChainChanged.into());
        };
        let permit = self.files.worker_permit().await?;
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            filter_spend_states(&block, &states, policy)
        })
        .await?
    }

    async fn read_block(&self, height: u64, policy: ResponsePolicy) -> Result<ServedBlock> {
        let committed = self.begin_block_response(policy).await?;
        let block = self
            .read_response_block(height, policy, committed.as_ref())
            .await?;
        if let Some(committed) = committed {
            committed.finish().await?;
        }
        Ok(block)
    }

    async fn begin_spend_response(&self) -> Result<Option<Arc<CommittedSpendsRead>>> {
        if self.files.archive().manifest_path().exists() {
            self.files.begin_spend_response().await
        } else {
            Ok(None)
        }
    }

    async fn read_response_spends(
        &self,
        height: u64,
        committed: Option<&Arc<CommittedSpendsRead>>,
    ) -> Result<(BlockHash, Box<[u8]>)> {
        if let Some(committed) = committed {
            if height <= committed.tip_height() {
                return self
                    .files
                    .read_response_spends(height, Some(committed))
                    .await;
            }
        }
        match self
            .index
            .lookup_block(height, |block| (block.block_hash, block.spent_tids.clone()))
        {
            RamLookup::Found(spends) => Ok(spends),
            _ => Err(LiveChainChanged.into()),
        }
    }

    async fn read_spends(&self, height: u64) -> Result<(BlockHash, Box<[u8]>)> {
        let committed = self.begin_spend_response().await?;
        let result = self
            .read_response_spends(height, committed.as_ref())
            .await?;
        if let Some(committed) = committed {
            committed.finish().await?;
        }
        Ok(result)
    }
}

#[async_trait]
impl crate::mempool::PendingSpendLookup for IndexReader {
    async fn lookup(
        &self,
        inputs: Vec<bitcoin::OutPoint>,
        tip_height: u64,
        tip_hash: bitcoin::BlockHash,
    ) -> Result<crate::mempool::PendingSpendSnapshot> {
        let snapshot = self.lookup_outpoints(inputs, tip_height, tip_hash).await?;
        Ok(crate::mempool::PendingSpendSnapshot {
            tip: snapshot.tip,
            revision: snapshot.revision,
            spends: snapshot.spends,
        })
    }
    fn revision(&self) -> u64 {
        IndexReader::revision(self)
    }
}
