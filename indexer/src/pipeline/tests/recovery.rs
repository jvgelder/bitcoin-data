use super::*;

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
