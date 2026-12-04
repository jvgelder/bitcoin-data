//! Shared pipeline test setup; keeps production constructors private.
use crate::decode_pool::DecodePool;
use crate::p2tr_indexer::P2trIndexerState;
use crate::pipeline::{prefetch::Prefetch, Indexer, RuntimeConfig};
use crate::pipeline_limits::PipelineLimits;
use crate::storage::index_store::RocksIndexStore;
use crate::tip_buffer::SharedTipBuffer;
use bitcoin::hashes::Hash;
use btc_data_archive::Archive;
use btc_data_sources::{
    block::BlockSpentTxOuts,
    source::{BlockSource, TipWatcher},
};
use std::sync::Arc;
use std::time::Instant;
pub(in crate::pipeline) struct MockSource {
    pub(in crate::pipeline) frames: Vec<btc_data_sources::block::RawBlockFrame>,
    pub(in crate::pipeline) fetches: std::sync::Mutex<Vec<u64>>,
}
#[async_trait::async_trait]
impl BlockSource for MockSource {
    async fn get_block_hash(&self, h: u64) -> anyhow::Result<[u8; 32]> {
        Ok(self.frames[usize::try_from(h)?].hash)
    }
    async fn get_block_raw(&self, hash: [u8; 32]) -> anyhow::Result<bytes::Bytes> {
        Ok(self
            .frames
            .iter()
            .find(|f| f.hash == hash)
            .ok_or_else(|| anyhow::anyhow!("missing block"))?
            .bytes
            .clone())
    }
    async fn get_block_by_height(
        &self,
        h: u64,
    ) -> anyhow::Result<btc_data_sources::block::RawBlockFrame> {
        self.fetches.lock().unwrap().push(h);
        Ok(self.frames[usize::try_from(h)?].clone())
    }
    async fn get_best_height(&self) -> anyhow::Result<u64> {
        Ok(self.frames.len() as u64 - 1)
    }
    fn name(&self) -> &str {
        "bounded-test-source"
    }
    fn supports_block_spent_txouts(&self) -> bool {
        true
    }
}
pub(in crate::pipeline) struct NoWatch;
#[async_trait::async_trait]
impl TipWatcher for NoWatch {
    async fn wait_for_tip_change(&self, _: Option<[u8; 32]>) -> anyhow::Result<()> {
        anyhow::bail!("--once must not watch")
    }
    fn name(&self) -> &str {
        "no-watch"
    }
}
pub(in crate::pipeline) fn mock_source(count: usize) -> Arc<MockSource> {
    let mut block = bitcoin::blockdata::constants::genesis_block(bitcoin::Network::Regtest);
    let mut frames = Vec::new();
    for h in 0..count {
        if let Some(previous) = frames.last() {
            let previous: &btc_data_sources::block::RawBlockFrame = previous;
            block.header.prev_blockhash = bitcoin::BlockHash::from_byte_array(previous.hash);
        }
        block.header.nonce = h as u32;
        frames.push(btc_data_sources::block::RawBlockFrame {
            height: h as u64,
            hash: block.block_hash().to_byte_array(),
            bytes: bitcoin::consensus::encode::serialize(&block).into(),
            spent_txouts: Some(BlockSpentTxOuts { txs: vec![vec![]] }),
        });
    }
    Arc::new(MockSource {
        frames,
        fetches: Default::default(),
    })
}
pub(in crate::pipeline) fn test_store(
    root: &std::path::Path,
    limits: PipelineLimits,
) -> RocksIndexStore {
    let mut store = RocksIndexStore::open(root.join("db")).unwrap();
    store.set_work_limits(limits).unwrap();
    store.ensure_meta("regtest", 0).unwrap();
    store.ensure_reuse_hash_salt().unwrap();
    store.ensure_outpoint_hash_salt().unwrap();
    store
}

pub(in crate::pipeline) fn test_indexer(
    source: Arc<MockSource>,
    archive: Archive,
    store: RocksIndexStore,
    ram: SharedTipBuffer,
    config: RuntimeConfig,
    shutdown: tokio::sync::watch::Receiver<bool>,
) -> Indexer {
    Indexer {
        decoder: DecodePool::default(),
        prefetch: Prefetch::default(),
        sync_started: Instant::now(),
        sync_blocks: 0,
        sync_committed_blocks: 0,
        ram,
        shutdown,
        source: source.clone(),
        watcher: Arc::new(NoWatch),
        undo_source: source,
        archive,
        store,
        state: P2trIndexerState::new(),
        config,
        next_height: 0,
        previous_hash: None,
        mature_since: None,
        window_growth: None,
        window_ceiling: 0,
    }
}
