use super::*;

#[tokio::test]
async fn historical_sync_checkpoints_at_1008_blocks_without_a_ram_successor_window() {
    let source = mock_source(2020);
    let limits = PipelineLimits::low_memory().validate().unwrap();
    let dir = crate::test_support::TestDir::new("historical-batches");
    let root = dir.path();
    let store = test_store(root, limits);
    let (_sender, shutdown) = tokio::sync::watch::channel(false);
    let mut indexer = test_indexer(
        source,
        Archive::new(root.join("archive")),
        store,
        SharedTipBuffer::new(
            TipBuffer::new(BufferLimits {
                blocks: 1024,
                bytes: 64 * MIB,
                items: 1_000_000,
            })
            .unwrap(),
        ),
        RuntimeConfig {
            network: ArchiveNetwork::Regtest,
            start_height: 0,
            fetch_blocks: 16,
            reorg_window_blocks: 1008,
            tip_commit_blocks: 6,
            commit_interval: Duration::from_secs(3600),
            limits,
            once: false,
        },
        shutdown,
    );
    // Blocks 0..=1011 are already mature on the best chain; no 1008-block
    // successor tail must be staged before the first durable checkpoint.
    while indexer.next_height <= 1011 {
        assert!(indexer.process_historical_batch(1011).await.unwrap());
        assert!(indexer.ram.pending_len() <= 1008);
        if indexer.next_height == 1008 {
            assert_eq!(indexer.store.tip().unwrap().unwrap().height, 1007);
            assert_eq!(indexer.ram.pending_len(), 0);
        }
    }
    assert_eq!(indexer.store.tip().unwrap().unwrap().height, 1011);
    assert_eq!(indexer.ram.pending_len(), 0);
    assert_eq!(
        indexer.archive.read_manifest().unwrap().tip.unwrap().height,
        1011
    );
    // Process a new chunk without reaching a checkpoint, then simulate a crash.
    // Those sixteen blocks are deliberately replayable after restart.
    assert!(indexer.process_historical_batch(1100).await.unwrap());
    assert_eq!(indexer.ram.pending_len(), 16);
    assert_eq!(indexer.next_height, 1028);
    assert_eq!(indexer.store.tip().unwrap().unwrap().height, 1011);
    assert!(!indexer.archive.block_path(1012).exists());
    drop(indexer);
    // Crash/restart reopens at the durable checkpoint, not at the unpublished height.
    let recovered = RocksIndexStore::open(root.join("db")).unwrap();
    assert_eq!(recovered.tip().unwrap().unwrap().height, 1011);
    drop(recovered);
}

#[tokio::test]
async fn tip_commits_wait_for_block_count_or_interval_and_once_forces() {
    let source = mock_source(1020);
    let limits = PipelineLimits::low_memory().validate().unwrap();
    let dir = crate::test_support::TestDir::new("indexer-cadence");
    let root = dir.path();
    let store = test_store(root, limits);
    let (_sender, shutdown) = tokio::sync::watch::channel(false);
    let mut indexer = test_indexer(
        source,
        Archive::new(root.join("archive")),
        store,
        SharedTipBuffer::new(
            TipBuffer::new(BufferLimits {
                blocks: 1008 + 8 + 128,
                bytes: 32 * MIB,
                items: 1_000_000,
            })
            .unwrap(),
        ),
        RuntimeConfig {
            network: ArchiveNetwork::Regtest,
            start_height: 0,
            fetch_blocks: 8,
            reorg_window_blocks: 1008,
            tip_commit_blocks: 6,
            commit_interval: Duration::from_secs(3600),
            limits,
            once: false,
        },
        shutdown,
    );
    // Five blocks have 1,008 confirmations at best height 1011.
    while indexer.process_commit(1011, false).await.unwrap() {}
    assert_eq!(indexer.ram.pending_len(), 1012);
    assert!(indexer.store.tip().unwrap().is_none());
    assert!(indexer.mature_since.is_some());
    // One more block makes six mature: committed together.
    while indexer.process_commit(1012, false).await.unwrap() {}
    assert_eq!(indexer.store.tip().unwrap().unwrap().height, 5);
    assert_eq!(indexer.ram.pending_len(), 1007);
    assert!(indexer.mature_since.is_none());
    // A single mature block waits for the interval...
    while indexer.process_commit(1013, false).await.unwrap() {}
    assert_eq!(indexer.store.tip().unwrap().unwrap().height, 5);
    indexer.mature_since = Some(Instant::now() - Duration::from_secs(3601));
    assert!(indexer.process_commit(1013, false).await.unwrap());
    assert_eq!(indexer.store.tip().unwrap().unwrap().height, 6);
    // ...or a forced flush (--once); the young tail itself is never written.
    while indexer.process_commit(1015, false).await.unwrap() {}
    assert_eq!(indexer.store.tip().unwrap().unwrap().height, 6);
    assert!(indexer.process_commit(1015, true).await.unwrap());
    assert!(!indexer.process_commit(1015, true).await.unwrap());
    assert_eq!(indexer.store.tip().unwrap().unwrap().height, 8);
    assert_eq!(indexer.ram.pending_len(), 1007);
    drop(indexer);
}

#[test]
fn mature_prefix_excludes_younger_spends_and_keeps_tail_for_later_commit() {
    let dir = crate::test_support::TestDir::new("prefix-replay");
    let root = dir.path();
    let limits = PipelineLimits {
        batch_bytes: 16384,
        ..PipelineLimits::low_memory()
    }
    .validate()
    .unwrap();
    let store = test_store(root, limits);
    let point = OutPoint {
        txid: bitcoin::Txid::from_byte_array([8; 32]),
        vout: 0,
    };
    let mut tweak = [1; 33];
    tweak[0] = 2;
    let first = BlockScanInput {
        height: 0,
        block_hash: bitcoin::BlockHash::from_byte_array([1; 32]),
        previous_block_hash: bitcoin::BlockHash::from_byte_array([0; 32]),
        txs: vec![TxScanInput {
            txid: point.txid,
            inputs: vec![],
            outputs: vec![TxOutputScan {
                vout: 0,
                xonly_key: [4; 32],
            }],
            silent_payment_tweak: Some(tweak.into()),
            deferred_tweak_inputs: None,
        }],
    };
    let tail = BlockScanInput {
        height: 1,
        block_hash: bitcoin::BlockHash::from_byte_array([2; 32]),
        previous_block_hash: bitcoin::BlockHash::from_byte_array([1; 32]),
        txs: vec![TxScanInput {
            txid: bitcoin::Txid::from_byte_array([9; 32]),
            inputs: vec![TxInputScan {
                previous_output: point,
                spends_script_path: false,
            }],
            outputs: vec![TxOutputScan {
                vout: 0,
                xonly_key: [5; 32],
            }],
            silent_payment_tweak: Some(tweak.into()),
            deferred_tweak_inputs: None,
        }],
    };
    let mut state = P2trIndexerState::new();
    let mut lookups = ChunkLookups::default();
    let a = state.apply_block(first, &mut lookups).unwrap();
    let b = state.apply_block(tail.clone(), &mut lookups).unwrap();
    let mut ram = TipBuffer::new(BufferLimits {
        blocks: 1072,
        bytes: 32 * MIB,
        items: 1_000_000,
    })
    .unwrap();
    ram.stage(a).unwrap();
    ram.stage(b).unwrap();
    assert_eq!(
        ram.spend_state(0, None),
        btc_data_archive::bitmap::SpendState::KeyPath
    );
    let pending = ram.take_prefix(1);
    let source = mock_source(2);
    let (_sender, shutdown) = tokio::sync::watch::channel(false);
    let mut indexer = test_indexer(
        source,
        Archive::new(root.join("archive")),
        store,
        SharedTipBuffer::new(ram),
        RuntimeConfig {
            network: ArchiveNetwork::Regtest,
            start_height: 0,
            fetch_blocks: 8,
            reorg_window_blocks: 1,
            tip_commit_blocks: 6,
            commit_interval: Duration::from_secs(3600),
            limits,
            once: true,
        },
        shutdown,
    );
    indexer.state = state;
    indexer.next_height = 2;
    indexer.previous_hash = Some(bitcoin::BlockHash::from_byte_array([2; 32]));
    indexer
        .commit_batch(0, pending, BatchMetrics::default(), Instant::now())
        .unwrap();
    assert_eq!(indexer.next_height, 2);
    assert_eq!(indexer.state.next_tid(), 2);
    assert_eq!(indexer.ram.pending_len(), 1);
    assert!(
        indexer
            .archive
            .read_spend_range(0, 1)
            .unwrap()
            .get(0)
            .unwrap()
            == btc_data_archive::bitmap::SpendState::Unspent
    );
    assert_eq!(indexer.store.lookup_outpoints(&[point]).unwrap().len(), 1);
    let replay = indexer.ram.take_pending();
    assert_eq!(replay[0].storage_block.first_tid, 1);
    // Crash after block 1's archive writes (including the spend of block 0's
    // output) but before its RocksDB batch: repair drops the unpublished file only.
    indexer
        .store
        .begin_commit(&indexer.archive, &replay)
        .unwrap();
    stage_archive_for_test(&indexer.archive, &replay);
    // (Synthetic hashes are not on the mock chain, so call the dirty repair directly.)
    assert!(indexer.store.is_dirty().unwrap());
    indexer.store.discard_uncommitted(&indexer.archive).unwrap();
    assert!(!indexer.store.is_dirty().unwrap());
    assert_eq!(indexer.store.tip().unwrap().unwrap().height, 0);
    assert!(!indexer.archive.block_path(1).exists());
    // Recovery must trim uncommitted spentness; the replay then publishes it.
    assert!(
        indexer
            .archive
            .read_spend_range(0, 1)
            .unwrap()
            .get(0)
            .unwrap()
            == btc_data_archive::bitmap::SpendState::Unspent
    );
    assert_eq!(indexer.store.lookup_outpoints(&[point]).unwrap().len(), 1);
    indexer
        .commit_batch(1, replay, BatchMetrics::default(), Instant::now())
        .unwrap();
    assert_eq!(
        indexer
            .archive
            .read_spend_range(0, 1)
            .unwrap()
            .get(0)
            .unwrap(),
        btc_data_archive::bitmap::SpendState::KeyPath
    );
    // Committed spends retire their outpoint lookup in the same RocksDB batch.
    assert!(indexer.store.lookup_outpoints(&[point]).unwrap().is_empty());
    assert_eq!(indexer.store.tip().unwrap().unwrap().height, 1);
    drop(indexer);
}

// Native startup adapter coverage. Run with the normal IPC/native dependencies;

#[test]
fn status_updates_for_outputs_created_in_same_batch_stay_in_memory() {
    let dir = crate::test_support::TestDir::new("light-indexer-batch-status");
    let root = dir.path();
    let archive = Archive::new(root);
    let created_outpoint = OutPoint {
        txid: bitcoin::Txid::from_byte_array([11; 32]),
        vout: 0,
    };
    let mut tweak = [0; 33];
    tweak[0] = 2;
    let creation = BlockScanInput {
        height: 0,
        block_hash: bitcoin::BlockHash::from_byte_array([1; 32]),
        previous_block_hash: bitcoin::BlockHash::from_byte_array([0; 32]),
        txs: vec![TxScanInput {
            txid: created_outpoint.txid,
            inputs: vec![],
            outputs: vec![TxOutputScan {
                vout: 0,
                xonly_key: [4; 32],
            }],
            silent_payment_tweak: Some(tweak.into()),
            deferred_tweak_inputs: None,
        }],
    };
    let spend = BlockScanInput {
        height: 1,
        block_hash: bitcoin::BlockHash::from_byte_array([2; 32]),
        previous_block_hash: bitcoin::BlockHash::from_byte_array([1; 32]),
        txs: vec![TxScanInput {
            txid: bitcoin::Txid::from_byte_array([12; 32]),
            inputs: vec![TxInputScan {
                previous_output: created_outpoint,
                spends_script_path: true,
            }],
            outputs: vec![],
            silent_payment_tweak: None,
            deferred_tweak_inputs: None,
        }],
    };
    let mut state = P2trIndexerState::new();
    let mut lookups = ChunkLookups::default();
    let pending = vec![
        state.apply_block(creation, &mut lookups).unwrap(),
        state.apply_block(spend, &mut lookups).unwrap(),
    ];
    stage_archive_for_test(&archive, &pending);
    archive.refresh_spentness(0, 1).unwrap();
    assert_eq!(
        archive.read_spend_range(0, 1).unwrap().get(0).unwrap(),
        btc_data_archive::bitmap::SpendState::ScriptPath
    );
}

#[tokio::test]
async fn historical_batch_limit_is_independent_of_reorg_window() {
    let dir = crate::test_support::TestDir::new("configured-window");
    let limits = PipelineLimits::default();
    let (_stop, shutdown) = tokio::sync::watch::channel(false);
    let mut indexer = test_indexer(
        mock_source(1500),
        Archive::new(dir.path().join("archive")),
        test_store(dir.path(), limits),
        SharedTipBuffer::new(
            TipBuffer::new(BufferLimits {
                blocks: 1024,
                bytes: 64 * MIB,
                items: 1_000_000,
            })
            .unwrap(),
        ),
        RuntimeConfig {
            network: ArchiveNetwork::Regtest,
            start_height: 0,
            fetch_blocks: 64,
            reorg_window_blocks: 144,
            tip_commit_blocks: 6,
            commit_interval: Duration::from_secs(3600),
            limits,
            once: false,
        },
        shutdown,
    );
    while indexer.next_height < 1101 {
        indexer.process_historical_batch(1100).await.unwrap();
        assert!(indexer.ram.pending_len() <= HISTORICAL_COMMIT_BLOCKS);
        if indexer.next_height == HISTORICAL_COMMIT_BLOCKS as u64 {
            assert_eq!(indexer.store.tip().unwrap().unwrap().height, 1007);
        }
        if indexer.next_height > 144 && indexer.next_height < 1008 {
            assert!(indexer.store.tip().unwrap().is_none());
        }
    }
    assert_eq!(indexer.store.tip().unwrap().unwrap().height, 1100);
}

#[test]
fn reuse_and_spends_are_independent_of_archive_batch_window() {
    // Identical deterministic scan input, compared at the same durable tip.
    // This exercises the real indexer/DB/archive path, not Bitcoin Core transport.
    fn build(window: usize) -> (crate::test_support::TestDir, Archive) {
        let dir = crate::test_support::TestDir::new("window-reuse-parity");
        let limits = PipelineLimits::default();
        let source = mock_source(1201);
        let archive = Archive::new(dir.path().join("archive"));
        let (_stop, shutdown) = tokio::sync::watch::channel(false);
        let mut indexer = test_indexer(
            source.clone(),
            archive.clone(),
            test_store(dir.path(), limits),
            SharedTipBuffer::new(
                TipBuffer::new(BufferLimits {
                    blocks: window,
                    bytes: 64 * MIB,
                    items: 1_000_000,
                })
                .unwrap(),
            ),
            RuntimeConfig {
                network: ArchiveNetwork::Regtest,
                start_height: 0,
                fetch_blocks: 16,
                reorg_window_blocks: window,
                tip_commit_blocks: 6,
                commit_interval: Duration::from_secs(3600),
                limits,
                once: false,
            },
            shutdown,
        );
        let key = [4; 32];
        let mut tweak = [1; 33];
        tweak[0] = 2;
        let txid = |height: u64| {
            let mut hash = [0; 32];
            hash[..8].copy_from_slice(&height.to_le_bytes());
            bitcoin::Txid::from_byte_array(hash)
        };
        for height in 0..1201u64 {
            let mut txs = Vec::new();
            if [0, 500, 1007, 1008, 1200].contains(&height) {
                txs.push(TxScanInput {
                    txid: txid(height),
                    inputs: vec![],
                    outputs: vec![TxOutputScan {
                        vout: 0,
                        xonly_key: key,
                    }],
                    silent_payment_tweak: Some(tweak.into()),
                    deferred_tweak_inputs: None,
                });
            }
            if height == 700 || height == 1100 {
                txs.push(TxScanInput {
                    txid: txid(height),
                    inputs: vec![TxInputScan {
                        previous_output: OutPoint {
                            txid: txid(if height == 700 { 0 } else { 500 }),
                            vout: 0,
                        },
                        spends_script_path: height == 1100,
                    }],
                    outputs: vec![],
                    silent_payment_tweak: None,
                    deferred_tweak_inputs: None,
                });
            }
            let block = BlockScanInput {
                height,
                block_hash: BlockHash::from_byte_array(source.frames[height as usize].hash),
                previous_block_hash: if height == 0 {
                    BlockHash::all_zeros()
                } else {
                    BlockHash::from_byte_array(source.frames[height as usize - 1].hash)
                },
                txs,
            };
            let spends = collect_spend_outpoints(std::slice::from_ref(&block));
            let pending = indexer.state.take_pending_outpoints(spends.iter().copied());
            let pending_keys = pending.iter().map(|(point, _)| *point).collect();
            let (historical, reuse) = lookup_chunk_inputs(
                &indexer.store,
                &indexer.state,
                std::slice::from_ref(&block),
                spends,
                &pending_keys,
            )
            .unwrap();
            let mut lookups = ChunkLookups::new(pending.into_iter().chain(historical), reuse);
            let applied = indexer.state.apply_block(block, &mut lookups).unwrap();
            if [0, 500, 1007, 1008, 1200].contains(&height) {
                assert_eq!(
                    applied.storage_block.outputs.len(),
                    usize::from(height < 1008)
                );
            }
            indexer
                .state
                .absorb_pending_outpoints(lookups.into_spends());
            indexer.ram.stage(applied).unwrap();
            if indexer.ram.pending_len() == window || height == 1200 {
                let pending = indexer.ram.take_pending();
                let first = pending[0].storage_block.height;
                indexer
                    .commit_batch(first, pending, BatchMetrics::default(), Instant::now())
                    .unwrap();
                indexer.ram.finish_commit();
            }
        }
        (dir, archive)
    }
    let (_dir_a, a) = build(432);
    let (_dir_b, b) = build(1008);
    for height in 0..1201 {
        assert_eq!(
            std::fs::read(a.block_path(height)).unwrap(),
            std::fs::read(b.block_path(height)).unwrap(),
            "height {height}"
        );
    }
    assert_eq!(
        std::fs::read(a.manifest_path()).unwrap(),
        std::fs::read(b.manifest_path()).unwrap()
    );
}
