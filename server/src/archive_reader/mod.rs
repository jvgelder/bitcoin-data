//! Server-facing archive reads, policy-filtered responses and response caching.

mod cache;
mod files;

use btc_data_archive::manifest::Manifest;
pub use files::{CommittedRead, CommittedSpendsRead, FileArchive};

use crate::policy::ResponsePolicy;
use async_trait::async_trait;
use bitcoin::BlockHash;
use std::sync::Arc;

#[derive(Debug, Clone)]
pub struct ServedBlock {
    pub payload: std::sync::Arc<[u8]>,
    /// Unpacked Cap'n Proto bytes including segment table.
    pub expanded_bytes: usize,
    pub block_hash: BlockHash,
}

#[cfg(test)]
impl ServedBlock {
    pub(crate) fn retained_output_count(&self) -> u32 {
        crate::encoding::capnp::decode_light_block(&self.payload)
            .unwrap()
            .tweak_buckets
            .iter()
            .map(|bucket| u32::from(bucket.output_count) * bucket.tweaks.len() as u32)
            .sum()
    }
}

/// A requested uncommitted block left the live RAM buffer (reorg, commit race or
/// indexer restart) while the response was being built. Clients retry.
#[derive(Debug)]
pub struct LiveChainChanged;
impl std::fmt::Display for LiveChainChanged {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("live chain changed during the request; retry")
    }
}
impl std::error::Error for LiveChainChanged {}

#[async_trait]
pub trait ArchiveBackend: Send + Sync {
    async fn recovery_epoch(&self) -> anyhow::Result<u64> {
        Ok(0)
    }
    async fn manifest(&self) -> anyhow::Result<Manifest>;

    async fn read_bitmap_page(
        &self,
        _start: u32,
        _max_bits: u32,
        _tip: &btc_data_archive::manifest::ChainTip,
    ) -> anyhow::Result<crate::spentness::BitmapPage> {
        anyhow::bail!("bitmap endpoint not supported by this backend")
    }

    async fn read_spends(&self, height: u64) -> anyhow::Result<(BlockHash, Box<[u8]>)>;

    /// Pin publication for a spend-only response without loading bitmaps.
    async fn begin_spend_response(&self) -> anyhow::Result<Option<Arc<CommittedSpendsRead>>> {
        Ok(None)
    }
    async fn read_response_spends(
        &self,
        height: u64,
        _committed: Option<&Arc<CommittedSpendsRead>>,
    ) -> anyhow::Result<(BlockHash, Box<[u8]>)> {
        self.read_spends(height).await
    }

    async fn read_block(&self, height: u64, policy: ResponsePolicy) -> anyhow::Result<ServedBlock>;

    /// Prepare one committed spentness view for a whole response. Backends
    /// without a disk archive need no context.
    async fn begin_block_response(
        &self,
        _policy: ResponsePolicy,
    ) -> anyhow::Result<Option<Arc<CommittedRead>>> {
        Ok(None)
    }

    async fn read_response_block(
        &self,
        height: u64,
        policy: ResponsePolicy,
        _committed: Option<&Arc<CommittedRead>>,
    ) -> anyhow::Result<ServedBlock> {
        self.read_block(height, policy).await
    }
}
