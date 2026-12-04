use super::*;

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
