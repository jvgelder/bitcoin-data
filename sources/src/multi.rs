//! Round-robin over multiple sources.
//!
//! On error from one source, falls through to the next. Distributes load
//! across sources for higher aggregate throughput against rate-limited
//! public endpoints.

use crate::block::{BlockSpentTxOuts, RawBlockFrame};
use crate::source::BlockSource;
use async_trait::async_trait;
use bytes::Bytes;
use futures::future::BoxFuture;
use std::sync::atomic::{AtomicUsize, Ordering};

pub struct MultiSource {
    sources: Vec<Box<dyn BlockSource>>,
    cursor: AtomicUsize,
}

impl MultiSource {
    pub fn new(sources: Vec<Box<dyn BlockSource>>) -> Self {
        assert!(!sources.is_empty(), "need at least one source");
        Self {
            sources,
            cursor: AtomicUsize::new(0),
        }
    }

    fn pick(&self) -> &dyn BlockSource {
        let i = self.cursor.fetch_add(1, Ordering::Relaxed) % self.sources.len();
        &*self.sources[i]
    }

    async fn first_ok<'a, T>(
        &'a self,
        operation: &str,
        mut call: impl FnMut(&'a dyn BlockSource) -> BoxFuture<'a, anyhow::Result<T>>,
    ) -> anyhow::Result<T> {
        let mut last_error = None;
        for _ in 0..self.sources.len() {
            let source = self.pick();
            match call(source).await {
                Ok(value) => return Ok(value),
                Err(error) => {
                    eprintln!("[{}] {operation}: {error}", source.name());
                    last_error = Some(error);
                }
            }
        }
        match last_error {
            Some(error) => Err(error),
            None => anyhow::bail!("multi-source has no configured sources"),
        }
    }
}

#[async_trait]
impl BlockSource for MultiSource {
    async fn get_block_hash(&self, height: u64) -> anyhow::Result<[u8; 32]> {
        self.first_ok(&format!("hash {height}"), |src| {
            Box::pin(src.get_block_hash(height))
        })
        .await
    }

    async fn get_block_raw(&self, hash: [u8; 32]) -> anyhow::Result<Bytes> {
        self.first_ok("block fetch", |src| Box::pin(src.get_block_raw(hash)))
            .await
    }

    async fn get_block_spent_txouts(
        &self,
        hash: [u8; 32],
    ) -> anyhow::Result<Option<BlockSpentTxOuts>> {
        self.first_ok("spenttxouts fetch", |src| {
            Box::pin(src.get_block_spent_txouts(hash))
        })
        .await
    }

    async fn get_blocks_spent_txouts(
        &self,
        hashes: &[[u8; 32]],
    ) -> anyhow::Result<Vec<Option<BlockSpentTxOuts>>> {
        self.first_ok("spenttxouts batch fetch", |src| {
            Box::pin(src.get_blocks_spent_txouts(hashes))
        })
        .await
    }

    async fn get_best_height(&self) -> anyhow::Result<u64> {
        self.first_ok("best height", |src| Box::pin(src.get_best_height()))
            .await
    }

    async fn get_block_by_height(&self, height: u64) -> anyhow::Result<RawBlockFrame> {
        self.first_ok(&format!("block height {height}"), |src| {
            Box::pin(src.get_block_by_height(height))
        })
        .await
    }

    async fn get_block_range_by_height(
        &self,
        start_height: u64,
        count: usize,
    ) -> anyhow::Result<Vec<RawBlockFrame>> {
        self.first_ok(
            &format!(
                "block range {}..{}",
                start_height,
                start_height + count.saturating_sub(1) as u64
            ),
            |src| Box::pin(src.get_block_range_by_height(start_height, count)),
        )
        .await
    }

    fn supports_block_range_batches(&self) -> bool {
        self.sources
            .iter()
            .all(|source| source.supports_block_range_batches())
    }

    fn supports_block_spent_txouts(&self) -> bool {
        self.sources
            .iter()
            .all(|source| source.supports_block_spent_txouts())
    }

    fn prefers_height_fetch(&self) -> bool {
        self.sources
            .iter()
            .all(|source| source.prefers_height_fetch())
    }

    fn name(&self) -> &str {
        "multi"
    }
}
