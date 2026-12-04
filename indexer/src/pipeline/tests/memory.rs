use super::*;

#[tokio::test]
async fn near_tip_pressure_commits_mature_prefix_before_retry_or_growth() {
    for (best, should_commit, allow_growth) in
        [(143, true, true), (142, false, true), (142, false, false)]
    {
        let source = mock_source(150);
        let limits = PipelineLimits::low_memory().validate().unwrap();
        let dir = crate::test_support::TestDir::new("window-pressure");
        let store = test_store(dir.path(), limits);
        let (_sender, shutdown) = tokio::sync::watch::channel(false);
        let mut indexer = test_indexer(
            source.clone(),
            Archive::new(dir.path().join("archive")),
            store,
            SharedTipBuffer::new(
                TipBuffer::new(BufferLimits {
                    blocks: 160,
                    bytes: 32 * MIB,
                    items: 1_000_000,
                })
                .unwrap(),
            ),
            RuntimeConfig {
                network: ArchiveNetwork::Regtest,
                start_height: 0,
                fetch_blocks: 1,
                reorg_window_blocks: 144,
                tip_commit_blocks: 6,
                commit_interval: Duration::from_secs(3600),
                limits,
                once: false,
            },
            shutdown,
        );
        while indexer.process_commit(best - 1, false).await.unwrap() {}
        assert_eq!(indexer.next_height, best);
        assert!(indexer.store.tip().unwrap().is_none());
        let frame = &source.frames[best as usize];
        let decoded =
            decode_block_frame(best, frame.hash, &frame.bytes, frame.spent_txouts.as_ref())
                .unwrap();
        let (bytes, items) = estimate(&[decoded]).unwrap();
        let old_limit = indexer.ram.admission_bytes(1, bytes, items).unwrap() - 1;
        indexer.ram.set_byte_limit(old_limit).unwrap();
        let growth = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let observed = growth.clone();
        indexer
            .set_window_growth(
                old_limit + if allow_growth { MIB } else { 0 },
                move |bytes| {
                    observed.store(bytes, std::sync::atomic::Ordering::SeqCst);
                },
            )
            .unwrap();
        let result = indexer.process_commit(best, false).await;
        assert_eq!(
            indexer.next_height, best,
            "rejected block must not be applied"
        );
        if !allow_growth {
            let error = result.unwrap_err().to_string();
            assert!(error.contains("minimum delay is never bypassed"));
            assert!(error.contains("required_bytes="));
            assert!(indexer.store.tip().unwrap().is_none());
            assert_eq!(indexer.ram.limits().bytes, old_limit);
            assert_eq!(growth.load(std::sync::atomic::Ordering::SeqCst), 0);
            continue;
        }
        assert!(result.unwrap());
        if should_commit {
            assert_eq!(indexer.store.tip().unwrap().unwrap().height, 0);
            assert_eq!(growth.load(std::sync::atomic::Ordering::SeqCst), 0);
            assert_eq!(indexer.ram.limits().bytes, old_limit);
        } else {
            assert!(indexer.store.tip().unwrap().is_none());
            assert!(indexer.ram.limits().bytes > old_limit);
            assert_eq!(
                growth.load(std::sync::atomic::Ordering::SeqCst),
                indexer.ram.limits().bytes
            );
        }
        while indexer.process_commit(best, false).await.unwrap() {}
        assert_eq!(indexer.next_height, best + 1);
        assert_eq!(
            source
                .fetches
                .lock()
                .unwrap()
                .iter()
                .filter(|&&height| height == best)
                .count(),
            1
        );
        assert_eq!(indexer.store.tip().unwrap().is_some(), should_commit);
        assert_eq!(indexer.ram.pending_len(), 143);
    }
}

#[tokio::test]
async fn running_transition_resizes_limits_once_after_catchup() {
    struct Wait;
    #[async_trait::async_trait]
    impl TipWatcher for Wait {
        async fn wait_for_tip_change(&self, _: Option<[u8; 32]>) -> anyhow::Result<()> {
            std::future::pending().await
        }
        fn name(&self) -> &str {
            "phase-test"
        }
    }
    for blocks in [1, 160] {
        let dir = crate::test_support::TestDir::new("running-phase");
        let limits = PipelineLimits::default();
        let store = test_store(dir.path(), limits);
        let (stop, shutdown) = tokio::sync::watch::channel(false);
        let mut indexer = test_indexer(
            mock_source(blocks),
            Archive::new(dir.path().join("archive")),
            store,
            SharedTipBuffer::new(
                TipBuffer::new(BufferLimits {
                    blocks: 160,
                    bytes: 64 * MIB,
                    items: 1_000_000,
                })
                .unwrap(),
            ),
            RuntimeConfig {
                network: ArchiveNetwork::Regtest,
                start_height: 0,
                fetch_blocks: 16,
                reorg_window_blocks: 144,
                tip_commit_blocks: 6,
                commit_interval: Duration::from_secs(3600),
                limits,
                once: false,
            },
            shutdown,
        );
        indexer.watcher = Arc::new(Wait);
        let mut switched = false;
        indexer
            .run_with_phase_switch(|indexer| {
                assert!(!switched);
                switched = true;
                assert_eq!(indexer.next_height, blocks as u64);
                let durable = if blocks > 144 {
                    let tip = indexer.archive.read_manifest()?.tip;
                    assert_eq!(tip.as_ref().unwrap().height, (blocks - 144) as u64);
                    tip
                } else {
                    assert!(!indexer.archive.manifest_path().exists());
                    None
                };
                let reader = indexer.reader()?;
                assert_eq!(
                    reader.connected_tip(durable.as_ref()).unwrap().height,
                    blocks as u64 - 1
                );
                let (bytes, count, largest) = indexer.window_memory_sample();
                assert!(count <= 144 && bytes > 0 && largest > 0);
                let running = PipelineLimits {
                    working_bytes: 320 * MIB,
                    ..limits
                };
                indexer.apply_running_limits(running, 32 * MIB, 64 * MIB, 32 * MIB)?;
                assert_eq!(indexer.ram.limits().bytes, 32 * MIB);
                assert_eq!(indexer.config.fetch_blocks, 1);
                assert_eq!(indexer.decoder.parallelism, 1);
                assert_eq!(
                    indexer.store.memory_usage()?.configured.cache_bytes,
                    64 * MIB
                );
                stop.send(true)?;
                Ok(())
            })
            .await
            .unwrap();
        assert!(switched);
    }
}
