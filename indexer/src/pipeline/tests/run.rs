use super::*;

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
