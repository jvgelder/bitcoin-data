use super::*;
use crate::pipeline_limits::MIB;
use crate::tip_buffer::RamLookup;
use bitcoin::hashes::Hash;
mod fixtures;
use fixtures::*;
#[test]
fn block_decoder_requires_complete_undo_even_without_taproot_outputs() {
    let mut block = bitcoin::blockdata::constants::genesis_block(bitcoin::Network::Regtest);
    let mut spend = block.txdata[0].clone();
    spend.input[0].previous_output = bitcoin::OutPoint::new(block.txdata[0].compute_txid(), 0);
    block.txdata.push(spend);
    block.header.merkle_root = block.compute_merkle_root().unwrap();
    let bytes = bitcoin::consensus::encode::serialize(&block);
    let hash = block.block_hash().to_byte_array();
    assert!(decode_block_frame(1, hash, &bytes, None).is_err());
    for txs in [vec![vec![]], vec![vec![], vec![]]] {
        assert!(decode_block_frame(1, hash, &bytes, Some(&BlockSpentTxOuts { txs })).is_err());
    }
    let undo = BlockSpentTxOuts {
        txs: vec![
            vec![],
            vec![SpentTxOut {
                value_sat: block.txdata[0].output[0].value.to_sat(),
                script_pubkey: block.txdata[0].output[0].script_pubkey.to_bytes(),
            }],
        ],
    };
    assert!(decode_block_frame(1, hash, &bytes, Some(&undo))
        .unwrap()
        .txs
        .is_empty());
}

#[test]
fn historical_maturity_uses_best_chain_confirmations() {
    assert_eq!(archive_eligible_height(430, 432), None);
    assert_eq!(archive_eligible_height(431, 432), Some(0));
    assert_eq!(archive_eligible_height(1006, 1008), None);
    assert_eq!(archive_eligible_height(1007, 1008), Some(0));
    assert_eq!(archive_eligible_height(1008, 1008), Some(1));
    assert_eq!(archive_eligible_height(2014, 1008), Some(1007));
    assert_eq!(archive_eligible_height(1008, 2016), None);
    assert_eq!(archive_eligible_height(0, 0), None);
}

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
async fn volatile_fork_replays_spends_from_durable_outpoints() {
    use btc_data_archive::bitmap::SpendState;
    use btc_data_core::output_status::OutputStatus;

    let source = mock_source(2);
    let creation_hash = BlockHash::from_byte_array(source.frames[0].hash);
    let replacement_hash = BlockHash::from_byte_array(source.frames[1].hash);
    let dir = crate::test_support::TestDir::new("volatile-spend-reorg");
    let limits = PipelineLimits::low_memory();
    let store = test_store(dir.path(), limits);
    let (_sender, shutdown) = tokio::sync::watch::channel(false);
    let mut indexer = test_indexer(
        source,
        Archive::new(dir.path().join("archive")),
        store,
        SharedTipBuffer::new(TipBuffer::new(BufferLimits::default()).unwrap()),
        RuntimeConfig {
            network: ArchiveNetwork::Regtest,
            start_height: 0,
            fetch_blocks: 1,
            reorg_window_blocks: 432,
            tip_commit_blocks: 6,
            commit_interval: Duration::from_secs(3600),
            limits,
            once: true,
        },
        shutdown,
    );
    let point = OutPoint::new(bitcoin::Txid::from_byte_array([7; 32]), 0);
    let first = indexer
        .state
        .apply_block(
            BlockScanInput {
                height: 0,
                block_hash: creation_hash,
                previous_block_hash: BlockHash::all_zeros(),
                txs: vec![TxScanInput {
                    txid: point.txid,
                    inputs: vec![],
                    outputs: vec![TxOutputScan {
                        vout: 0,
                        xonly_key: [3; 32],
                    }],
                    silent_payment_tweak: None,
                    deferred_tweak_inputs: None,
                }],
            },
            &mut ChunkLookups::default(),
        )
        .unwrap();
    let lookup = first.created_utxos[0].lookup;
    indexer
        .commit_batch(0, vec![first], BatchMetrics::default(), Instant::now())
        .unwrap();
    indexer.next_height = 1;
    indexer.previous_hash = Some(creation_hash);
    let creation_bytes = std::fs::read(indexer.archive.block_path(0)).unwrap();
    let manifest_bytes = std::fs::read(indexer.archive.manifest_path()).unwrap();
    let reader = indexer.reader().unwrap();

    let spend = |hash, script_path, new_key| BlockScanInput {
        height: 1,
        block_hash: hash,
        previous_block_hash: creation_hash,
        txs: vec![TxScanInput {
            txid: bitcoin::Txid::from_byte_array(new_key),
            inputs: vec![TxInputScan {
                previous_output: point,
                spends_script_path: script_path,
            }],
            outputs: vec![TxOutputScan {
                vout: 0,
                xonly_key: new_key,
            }],
            silent_payment_tweak: None,
            deferred_tweak_inputs: None,
        }],
    };
    let abandoned_hash = BlockHash::from_byte_array([99; 32]);
    let mut lookups = ChunkLookups::new(indexer.store.lookup_outpoints(&[point]).unwrap(), []);
    let abandoned = indexer
        .state
        .apply_block(spend(abandoned_hash, false, [4; 32]), &mut lookups)
        .unwrap();
    indexer
        .state
        .absorb_pending_outpoints(lookups.into_spends());
    indexer.stage_block(abandoned).unwrap();
    indexer.next_height = 2;
    indexer.previous_hash = Some(abandoned_hash);
    assert_eq!(
        reader.recent_spends(0, 1, 1),
        RamLookup::Found(vec![(0, OutputStatus::spent(1, true))])
    );
    assert_eq!(
        indexer.store.lookup_outpoints(&[point]).unwrap(),
        vec![(point, lookup)]
    );
    assert!(indexer.store.lookup_reuse(&[[4; 32]]).unwrap().is_empty());

    // The source has a replacement block at height 1. Reconcile through the
    // real pipeline, clearing only volatile records and restoring the tID cursor.
    indexer.reconcile_chain(1).await.unwrap();
    assert_eq!(indexer.next_height, 1);
    assert_eq!(indexer.state.next_tid(), 1);
    assert_eq!(indexer.ram.pending_len(), 0);
    assert_eq!(reader.recent_spends(0, 1, 1), RamLookup::Found(vec![]));
    assert!(!indexer.state.has_recent_reuse_knowledge(&[4; 32]));
    assert!(indexer
        .state
        .take_pending_outpoints([OutPoint::new(bitcoin::Txid::from_byte_array([4; 32]), 0)])
        .is_empty());
    assert_eq!(
        indexer.store.lookup_outpoints(&[point]).unwrap(),
        vec![(point, lookup)]
    );
    assert_eq!(
        std::fs::read(indexer.archive.manifest_path()).unwrap(),
        manifest_bytes
    );
    assert_eq!(
        indexer
            .archive
            .read_spend_range(0, 1)
            .unwrap()
            .get(0)
            .unwrap(),
        SpendState::Unspent
    );

    let mut lookups = ChunkLookups::new(indexer.store.lookup_outpoints(&[point]).unwrap(), []);
    let replacement = indexer
        .state
        .apply_block(spend(replacement_hash, true, [5; 32]), &mut lookups)
        .unwrap();
    assert_eq!(replacement.created_utxos[0].lookup.tid, 1);
    indexer
        .state
        .absorb_pending_outpoints(lookups.into_spends());
    indexer.stage_block(replacement).unwrap();
    indexer.next_height = 2;
    indexer.previous_hash = Some(replacement_hash);
    assert_eq!(
        reader.recent_spends(0, 1, 1),
        RamLookup::Found(vec![(0, OutputStatus::spent(1, false))])
    );
    let pending = indexer.ram.take_pending();
    indexer
        .commit_batch(1, pending, BatchMetrics::default(), Instant::now())
        .unwrap();
    indexer.ram.finish_commit();
    assert!(indexer.store.lookup_outpoints(&[point]).unwrap().is_empty());
    assert_eq!(
        indexer
            .archive
            .read_spend_range(0, 2)
            .unwrap()
            .get(0)
            .unwrap(),
        SpendState::ScriptPath
    );
    assert_eq!(
        std::fs::read(indexer.archive.block_path(0)).unwrap(),
        creation_bytes
    );
    assert!(indexer.store.lookup_reuse(&[[4; 32]]).unwrap().is_empty());
}

#[tokio::test]
async fn bounded_decode_is_ordered_and_once_finishes_after_short_commits() {
    let source = mock_source(1038);
    let limits = PipelineLimits {
        batch_bytes: 16384,
        ..PipelineLimits::low_memory()
    }
    .validate()
    .unwrap();
    let chunk = fetch_and_decode_chunk(
        &DecodePool::with_parallelism(4),
        source.as_ref(),
        source.as_ref(),
        0,
        8,
        limits,
    )
    .await
    .unwrap();
    assert_eq!(chunk.blocks.len(), 8);
    validate_decoded_chunk(&chunk.blocks, 0, None).unwrap();
    let dir = crate::test_support::TestDir::new("indexer-budget");
    let root = dir.path();
    let store = test_store(root, limits);
    let archive = Archive::new(root.join("archive"));
    let (_sender, shutdown) = tokio::sync::watch::channel(false);
    let mut indexer = test_indexer(
        source,
        archive,
        store,
        SharedTipBuffer::new(
            TipBuffer::new(BufferLimits {
                blocks: 1072,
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
            once: true,
        },
        shutdown,
    );
    indexer.run().await.unwrap();
    assert_eq!(indexer.store.tip().unwrap().unwrap().height, 30);
    assert_eq!(indexer.next_height, 1038);
    assert_eq!(
        indexer.archive.read_manifest().unwrap().tip.unwrap().height,
        30
    );
    assert_eq!(indexer.ram.pending_len(), 1007);
    let reader = indexer.reader().unwrap();
    assert!(matches!(reader.read_block(500), RamLookup::Found(block) if block.height == 500));
    assert!(matches!(reader.read_block(10), RamLookup::Missing));
    let committed = indexer.archive.read_manifest().unwrap().tip.unwrap();
    assert_eq!(reader.connected_tip(Some(&committed)).unwrap().height, 1037);
    let revision = reader.revision();

    // A missing publication manifest is repaired from the durable tip without
    // discarding the valid RAM tail or rewriting archived blocks.
    let manifest_path = indexer.archive.manifest_path();
    let archived_block = std::fs::read(indexer.archive.block_path(29)).unwrap();
    std::fs::remove_file(&manifest_path).unwrap();
    indexer.reconcile_chain(1037).await.unwrap();
    assert_eq!(indexer.ram.pending_len(), 1007);
    assert_eq!(indexer.next_height, 1038);
    assert_eq!(indexer.store.tip().unwrap().unwrap().height, 30);
    assert_eq!(
        indexer.archive.read_manifest().unwrap().tip.unwrap().height,
        30
    );
    assert_eq!(
        std::fs::read(indexer.archive.block_path(29)).unwrap(),
        archived_block
    );
    // Reconciliation on an already-repaired chain must not publish again.
    let repaired_manifest = std::fs::metadata(&manifest_path).unwrap();
    indexer.reconcile_chain(1037).await.unwrap();
    assert_eq!(indexer.ram.pending_len(), 1007);
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        assert_eq!(
            std::fs::metadata(&manifest_path).unwrap().ino(),
            repaired_manifest.ino()
        );
    }

    // A volatile fork discards only RAM. Inode identity detects even an identical
    // atomic rewrite of the manifest; no filesystem timestamp sleeps are needed.
    let manifest_path = indexer.archive.manifest_path();
    let before = std::fs::metadata(&manifest_path).unwrap();
    let manifest_bytes = std::fs::read(&manifest_path).unwrap();
    let block_bytes = std::fs::read(indexer.archive.block_path(29)).unwrap();
    indexer.previous_hash = Some(bitcoin::BlockHash::from_byte_array([97; 32]));
    indexer.reconcile_chain(1037).await.unwrap();
    assert_eq!(indexer.ram.pending_len(), 0);
    assert_eq!(indexer.next_height, 31);
    assert_eq!(indexer.store.tip().unwrap().unwrap().height, 30);
    assert!(!indexer.store.is_dirty().unwrap());
    assert_eq!(std::fs::read(&manifest_path).unwrap(), manifest_bytes);
    assert_eq!(
        std::fs::read(indexer.archive.block_path(29)).unwrap(),
        block_bytes
    );
    let after = std::fs::metadata(&manifest_path).unwrap();
    assert_eq!(before.modified().unwrap(), after.modified().unwrap());
    assert!(reader.revision() > revision);
    assert!(matches!(reader.read_block(500), RamLookup::Missing));
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        assert_eq!(before.ino(), after.ino());
    }

    // A durable fork must fail closed without mutating committed files.
    let mut fork = mock_source(1038);
    Arc::get_mut(&mut fork).unwrap().frames[30].hash = [99; 32];
    let err = recover_to_source(&indexer.store, &indexer.archive, fork.as_ref(), 1037, 1008)
        .await
        .unwrap_err();
    assert!(err.to_string().contains("fatal deep reorg"));
    assert!(err.downcast_ref::<ResyncRequired>().is_some());
    assert!(err.to_string().contains("archive delay 1008 blocks"));
    assert!(err
        .to_string()
        .contains(&btc_data_core::hash::to_display_hex([99; 32])));
    assert_eq!(indexer.store.tip().unwrap().unwrap().height, 30);
    assert_eq!(std::fs::read(&manifest_path).unwrap(), manifest_bytes);
    assert_eq!(
        std::fs::read(indexer.archive.block_path(29)).unwrap(),
        block_bytes
    );
    assert!(!indexer.store.is_dirty().unwrap());
    drop(indexer);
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
// the smaller serving harness tests the source-readiness state machine separately.
fn bootstrap_test_source() -> Arc<MockSource> {
    let mut block = bitcoin::blockdata::constants::genesis_block(bitcoin::Network::Regtest);
    let mut frames = Vec::new();
    for height in 0..3 {
        if height > 0 {
            let previous: &btc_data_sources::block::RawBlockFrame = frames.last().unwrap();
            block.header.prev_blockhash = bitcoin::BlockHash::from_byte_array(previous.hash);
            block.header.nonce = height as u32;
        }
        frames.push(btc_data_sources::block::RawBlockFrame {
            height,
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

fn test_source_bundle(source: Arc<MockSource>) -> SourceBundle {
    SourceBundle {
        source: source.clone(),
        undo_source: source,
        watcher: Arc::new(NoWatch),
    }
}

#[tokio::test]
async fn bootstrap_adapter_checks_genesis_and_actual_block_undo_decoder() {
    let bundle = test_source_bundle(bootstrap_test_source());
    let report = check_bootstrap(
        &bundle,
        ArchiveNetwork::Regtest,
        2,
        PipelineLimits::low_memory(),
    )
    .await
    .unwrap();
    assert_eq!(report.first_height, 2);
    assert!(report.checked_block_hash.is_some());
    assert!(check_bootstrap(
        &bundle,
        ArchiveNetwork::Mainnet,
        2,
        PipelineLimits::low_memory()
    )
    .await
    .is_err());
}

#[tokio::test]
async fn startup_republishes_durable_tip_before_run_and_fails_closed_on_bad_readiness() {
    use btc_data_archive::bitmap::SpendState;
    let dir = crate::test_support::TestDir::new("startup-publication");
    let root = dir.path();
    let config = || IndexerConfig {
        archive_dir: root.join("archive"),
        index_db_dir: root.join("db"),
        network: ArchiveNetwork::Regtest,
        start_height: Some(0),
        bootstrap_check_only: false,

        fetch_blocks: 1,
        reorg_window_blocks: 432,
        work_limits: PipelineLimits::low_memory(),
        ram_bytes: 64 * MIB,
        spentness_bytes: 128 * MIB,
        ram_items: 1_000_000,
        rocks_memory: RocksMemoryConfig::default(),
        once: true,
    };
    let source = bootstrap_test_source();
    let (_sender, shutdown) = tokio::sync::watch::channel(false);
    let mut indexer = Indexer::new(
        config(),
        test_source_bundle(source.clone()),
        shutdown.clone(),
    )
    .await
    .unwrap();
    assert!(!indexer.archive.manifest_path().exists());
    assert_eq!(indexer.archive.read_recovery_epoch().unwrap() % 2, 0);
    let creation_hash = BlockHash::from_byte_array(source.frames[0].hash);
    let spend_hash = BlockHash::from_byte_array(source.frames[1].hash);
    let point = OutPoint::new(bitcoin::Txid::from_byte_array([7; 32]), 0);
    let creation = indexer
        .state
        .apply_block(
            BlockScanInput {
                height: 0,
                block_hash: creation_hash,
                previous_block_hash: BlockHash::all_zeros(),
                txs: vec![TxScanInput {
                    txid: point.txid,
                    inputs: vec![],
                    outputs: vec![TxOutputScan {
                        vout: 0,
                        xonly_key: [3; 32],
                    }],
                    silent_payment_tweak: None,
                    deferred_tweak_inputs: None,
                }],
            },
            &mut ChunkLookups::default(),
        )
        .unwrap();
    indexer
        .commit_batch(0, vec![creation], BatchMetrics::default(), Instant::now())
        .unwrap();
    let original = std::fs::read(indexer.archive.block_path(0)).unwrap();
    let lookup = indexer.store.lookup_outpoints(&[point]).unwrap();
    let spend = indexer
        .state
        .apply_block(
            BlockScanInput {
                height: 1,
                block_hash: spend_hash,
                previous_block_hash: creation_hash,
                txs: vec![TxScanInput {
                    txid: bitcoin::Txid::from_byte_array([8; 32]),
                    inputs: vec![TxInputScan {
                        previous_output: point,
                        spends_script_path: true,
                    }],
                    outputs: vec![],
                    silent_payment_tweak: None,
                    deferred_tweak_inputs: None,
                }],
            },
            &mut ChunkLookups::new(lookup, []),
        )
        .unwrap();
    // Crash window: durable batch committed, old manifest and odd epoch remain.
    let pending = [spend];
    indexer
        .store
        .begin_commit(&indexer.archive, &pending)
        .unwrap();
    let mut files = btc_data_archive::write_batch::ArchiveWriteBatch::new();
    indexer
        .archive
        .stage_block(&pending[0].storage_block, &mut files)
        .unwrap();
    files.sync_all().unwrap();
    indexer
        .store
        .commit_applied_blocks(&pending, 1, spend_hash)
        .unwrap();
    assert!(!indexer.store.is_dirty().unwrap());
    assert_eq!(
        indexer.archive.read_manifest().unwrap().tip.unwrap().height,
        0
    );
    assert_eq!(indexer.archive.read_recovery_epoch().unwrap() % 2, 1);
    drop(indexer);

    let mut bad = bootstrap_test_source();
    Arc::get_mut(&mut bad).unwrap().frames[2].spent_txouts = None;
    assert!(
        Indexer::new(config(), test_source_bundle(bad), shutdown.clone())
            .await
            .is_err()
    );
    let archive = Archive::new(root.join("archive"));
    assert!(!archive.manifest_path().exists());
    assert_eq!(archive.read_recovery_epoch().unwrap() % 2, 1);
    assert!(archive.read_publication().is_err());

    let recovered = Indexer::new(config(), test_source_bundle(source), shutdown)
        .await
        .unwrap();
    let publication = recovered.archive.read_publication().unwrap();
    assert_eq!(publication.epoch % 2, 0);
    assert_eq!(publication.manifest.tip.unwrap().height, 1);
    assert_eq!(recovered.next_height, 2);
    assert_eq!(recovered.state.next_tid(), 1);
    assert_eq!(
        recovered
            .archive
            .read_spend_range(0, 1)
            .unwrap()
            .get(0)
            .unwrap(),
        SpendState::ScriptPath
    );
    assert_eq!(
        std::fs::read(recovered.archive.block_path(0)).unwrap(),
        original
    );
}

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

#[test]
fn parallel_chunk_lookups_match_sequential_results() {
    let dir = crate::test_support::TestDir::new("parallel-lookups");
    let root = dir.path();
    let mut store = RocksIndexStore::open(root.join("db")).unwrap();
    store.ensure_meta("regtest", 0).unwrap();
    store.ensure_reuse_hash_salt().unwrap();
    store.ensure_outpoint_hash_salt().unwrap();
    store
        .set_work_limits(PipelineLimits::low_memory().validate().unwrap())
        .unwrap();
    let state = P2trIndexerState::new();
    let outpoint = OutPoint {
        txid: bitcoin::Txid::from_byte_array([7; 32]),
        vout: 3,
    };
    let blocks = vec![BlockScanInput {
        height: 1,
        block_hash: bitcoin::BlockHash::from_byte_array([1; 32]),
        previous_block_hash: bitcoin::BlockHash::from_byte_array([0; 32]),
        txs: vec![TxScanInput {
            txid: bitcoin::Txid::from_byte_array([2; 32]),
            inputs: vec![TxInputScan {
                previous_output: outpoint,
                spends_script_path: false,
            }],
            outputs: vec![TxOutputScan {
                vout: 0,
                xonly_key: [3; 32],
            }],
            silent_payment_tweak: None,
            deferred_tweak_inputs: None,
        }],
    }];
    let pending = HashSet::new();
    let expected_spends = lookup_spends(&store, &blocks, vec![outpoint], &pending).unwrap();
    let expected_reuse = lookup_reuse(&store, &state, &blocks).unwrap();
    let (spends, reuse) =
        lookup_chunk_inputs(&store, &state, &blocks, vec![outpoint], &pending).unwrap();
    assert_eq!(spends.len(), expected_spends.len());
    assert_eq!(reuse, expected_reuse);
    drop(store);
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

fn stage_archive_for_test(archive: &Archive, blocks: &[AppliedBlock]) {
    let mut batch = btc_data_archive::write_batch::ArchiveWriteBatch::new();
    for block in blocks {
        archive
            .stage_block(&block.storage_block, &mut batch)
            .unwrap();
    }
    batch.sync_all().unwrap();
}
