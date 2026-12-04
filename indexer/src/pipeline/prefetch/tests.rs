use super::*;
use crate::pipeline::{
    tests::fixtures::{mock_source, test_indexer, test_store, MockSource},
    RuntimeConfig,
};
use crate::tip_buffer::{BufferLimits, SharedTipBuffer, TipBuffer};
use bitcoin::{consensus::encode::deserialize, Block};
use btc_data_archive::Archive;
use btc_data_core::archive_network::ArchiveNetwork;

/// The second fetch must run before the first can finish. A sequential wave
/// would time out, and unordered delivery would fail the height checks.
#[tokio::test]
async fn concurrent_fetches_complete_out_of_order_but_decode_in_height_order() {
    struct ReversedSource {
        inner: Arc<MockSource>,
        second_finished: tokio::sync::Notify,
        completion: std::sync::Mutex<Vec<u64>>,
    }
    #[async_trait::async_trait]
    impl BlockSource for ReversedSource {
        async fn get_block_hash(&self, h: u64) -> anyhow::Result<[u8; 32]> {
            self.inner.get_block_hash(h).await
        }
        async fn get_block_raw(&self, hash: [u8; 32]) -> anyhow::Result<bytes::Bytes> {
            self.inner.get_block_raw(hash).await
        }
        async fn get_best_height(&self) -> anyhow::Result<u64> {
            self.inner.get_best_height().await
        }
        async fn get_block_by_height(
            &self,
            h: u64,
        ) -> anyhow::Result<btc_data_sources::block::RawBlockFrame> {
            if h == 0 {
                self.second_finished.notified().await;
            }
            let frame = self.inner.get_block_by_height(h).await?;
            self.completion.lock().unwrap().push(h);
            if h == 1 {
                self.second_finished.notify_one();
            }
            Ok(frame)
        }
        fn name(&self) -> &str {
            "reversed-fetch"
        }
    }
    let source = ReversedSource {
        inner: mock_source(2),
        second_finished: tokio::sync::Notify::new(),
        completion: std::sync::Mutex::new(Vec::new()),
    };
    let pool = DecodePool::with_parallelism(2);
    let chunk = tokio::time::timeout(
        Duration::from_secs(5),
        fetch_and_decode_chunk(&pool, &source, &source, 0, 2, PipelineLimits::default()),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(*source.completion.lock().unwrap(), [1, 0]);
    assert_eq!(
        chunk.blocks.iter().map(|b| b.height).collect::<Vec<_>>(),
        [0, 1]
    );
    validate_decoded_chunk(&chunk.blocks, 0, None).unwrap();
    assert_eq!(
        chunk.raw_bytes,
        source
            .inner
            .frames
            .iter()
            .map(|f| f.bytes.len())
            .sum::<usize>()
    );
}

#[tokio::test]
async fn parallel_decode_returns_budget_prefix_and_recovers_after_error() {
    let pool = DecodePool::with_parallelism(2);
    let mut source = mock_source(4);
    let mut previous = [0; 32];
    for frame in &mut Arc::get_mut(&mut source).unwrap().frames {
        let mut block: Block = deserialize(frame.bytes.as_ref()).unwrap();
        block.txdata[0].output[0].script_pubkey =
            bitcoin::ScriptBuf::from_bytes([vec![0x51, 0x20], vec![7; 32]].concat());
        block.header.merkle_root = block.compute_merkle_root().unwrap();
        block.header.prev_blockhash = bitcoin::BlockHash::from_byte_array(previous);
        frame.hash = block.block_hash().to_byte_array();
        frame.bytes = bitcoin::consensus::encode::serialize(&block).into();
        previous = frame.hash;
    }
    let limits = PipelineLimits {
        items: 18,
        lookup_batch_items: 2,
        ..PipelineLimits::low_memory()
    };
    let mut carry = FetchCarry::default();
    for height in 0..4 {
        let chunk = fetch_chunk_with_carry(
            &pool,
            source.as_ref(),
            source.as_ref(),
            height,
            4 - height as usize,
            limits,
            &mut carry,
        )
        .await
        .unwrap();
        assert_eq!(
            chunk.blocks.iter().map(|b| b.height).collect::<Vec<_>>(),
            vec![height]
        );
    }
    assert!(carry.frames.is_empty());
    assert_eq!(*source.fetches.lock().unwrap(), vec![0, 1, 2, 3]);
    let mut broken = mock_source(4);
    Arc::get_mut(&mut broken).unwrap().frames[1].bytes = bytes::Bytes::from_static(b"malformed");
    assert!(fetch_and_decode_chunk(
        &pool,
        broken.as_ref(),
        broken.as_ref(),
        0,
        4,
        PipelineLimits::default()
    )
    .await
    .is_err());
    let retry = fetch_and_decode_chunk(
        &pool,
        source.as_ref(),
        source.as_ref(),
        0,
        4,
        PipelineLimits::default(),
    )
    .await
    .unwrap();
    assert_eq!(retry.blocks.len(), 4);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn next_chunk_is_prefetched_without_waiting_for_its_result() {
    struct GatedSource {
        inner: Arc<MockSource>,
        started: tokio::sync::Notify,
        release: tokio::sync::Notify,
    }
    #[async_trait::async_trait]
    impl BlockSource for GatedSource {
        async fn get_block_hash(&self, height: u64) -> anyhow::Result<[u8; 32]> {
            self.inner.get_block_hash(height).await
        }
        async fn get_block_raw(&self, hash: [u8; 32]) -> anyhow::Result<bytes::Bytes> {
            self.inner.get_block_raw(hash).await
        }
        async fn get_best_height(&self) -> anyhow::Result<u64> {
            self.inner.get_best_height().await
        }
        async fn get_block_by_height(
            &self,
            height: u64,
        ) -> anyhow::Result<btc_data_sources::block::RawBlockFrame> {
            if height == 2 {
                self.started.notify_one();
                self.release.notified().await;
            }
            self.inner.get_block_by_height(height).await
        }
        fn name(&self) -> &str {
            "gated-prefetch"
        }
    }
    let source = mock_source(4);
    let gated = Arc::new(GatedSource {
        inner: source.clone(),
        started: Default::default(),
        release: Default::default(),
    });
    let dir = crate::test_support::TestDir::new("overlap-prefetch");
    let limits = PipelineLimits {
        working_bytes: 1024 * MIB,
        ..PipelineLimits::default()
    };
    let (_stop, shutdown) = tokio::sync::watch::channel(false);
    let mut indexer = test_indexer(
        source.clone(),
        Archive::new(dir.path().join("archive")),
        test_store(dir.path(), limits),
        SharedTipBuffer::new(TipBuffer::new(BufferLimits::default()).unwrap()),
        RuntimeConfig {
            network: ArchiveNetwork::Regtest,
            start_height: 0,
            fetch_blocks: 2,
            reorg_window_blocks: 144,
            tip_commit_blocks: 6,
            commit_interval: Duration::from_secs(3600),
            limits,
            once: false,
        },
        shutdown,
    );
    indexer.source = gated.clone();
    let mut metrics = BatchMetrics::default();
    tokio::time::timeout(
        Duration::from_secs(5),
        indexer.fetch_into_ram(2, 3, &mut metrics),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(indexer.ram.pending_len(), 2);
    assert!(indexer.prefetch.task.is_some());
    assert!(indexer.prefetch.task_work_bytes < limits.working_bytes);
    tokio::time::timeout(Duration::from_secs(5), gated.started.notified())
        .await
        .unwrap();
    gated.release.notify_one();
    assert!(indexer.fetch_into_ram(2, 3, &mut metrics).await.unwrap());
    assert_eq!(indexer.next_height, 4);
    assert_eq!(indexer.ram.pending_len(), 4);
    assert!(indexer.prefetch.task.is_none());
    let mut heights = source.fetches.lock().unwrap().clone();
    heights.sort_unstable();
    assert_eq!(heights, [0, 1, 2, 3]);
}
