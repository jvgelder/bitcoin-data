#[path = "../support/record.rs"]
mod test_record;
use test_record::record;
#[path = "../../support/test_dir.rs"]
mod test_support;
use bitcoindata_index_store_checks::{
    p2tr_indexer::{AppliedBlock, SpentUtxo},
    storage::index_store::RocksIndexStore,
};
use btc_data_archive::{
    bitmap::SpendState,
    manifest::{ChainTip, Manifest},
    Archive,
};
use btc_data_core::output_status::OutputStatus;

fn setup(label: &str) -> (test_support::TestDir, RocksIndexStore, Archive) {
    let root = test_support::TestDir::new(label);
    let mut store = RocksIndexStore::open(root.path().join("db")).unwrap();
    store.ensure_meta("regtest", 1).unwrap();
    store.ensure_reuse_hash_salt().unwrap();
    store.ensure_outpoint_hash_salt().unwrap();
    let archive = Archive::new(root.path().join("archive"));
    (root, store, archive)
}
fn prepare(store: &RocksIndexStore, archive: &Archive, block: &AppliedBlock) {
    store
        .begin_commit(archive, std::slice::from_ref(block))
        .unwrap();
    let mut batch = btc_data_archive::write_batch::ArchiveWriteBatch::new();
    archive
        .stage_block(&block.storage_block, &mut batch)
        .unwrap();
    batch.sync_all().unwrap();
}
fn publish_tip(archive: &Archive, block: &AppliedBlock) {
    archive
        .write_manifest(&Manifest {
            network: "regtest".into(),
            start_height: 1,

            tip: Some(ChainTip {
                height: block.storage_block.height,
                block_hash: block.storage_block.block_hash.to_string(),
            }),
        })
        .unwrap();
}
fn commit_db(store: &mut RocksIndexStore, block: &AppliedBlock) {
    store
        .commit_applied_blocks(
            std::slice::from_ref(block),
            block.storage_block.height,
            block.storage_block.block_hash,
        )
        .unwrap();
}
fn commit(store: &mut RocksIndexStore, archive: &Archive, block: &AppliedBlock) {
    prepare(store, archive, block);
    commit_db(store, block);
    publish_tip(archive, block);
}
fn spending_block(
    first: &AppliedBlock,
    height: u64,
    index: usize,
    script_path: bool,
) -> AppliedBlock {
    let mut block = record(height);
    let created = &first.created_utxos[index];
    block.spent_utxos.push(SpentUtxo {
        outpoint: created.outpoint,
        tid: created.lookup.tid,
        eligible: true,
        status: OutputStatus::spent(height as u32, !script_path),
    });
    let stream = btc_data_archive::elias_delta::encode_spent_tids([created.lookup.tid]).unwrap();
    if script_path {
        block.storage_block.script_spent_tids = stream;
    } else {
        block.storage_block.spent_tids = stream;
    }
    block
}
fn statuses(archive: &Archive) -> Vec<SpendState> {
    let manifest = archive.read_manifest().unwrap();
    archive
        .refresh_spentness(manifest.start_height, manifest.tip.unwrap().height)
        .unwrap();
    let range = archive.read_spend_range(0, 2).unwrap();
    (0..2).map(|tid| range.get(tid).unwrap()).collect()
}
#[test]
fn interrupted_commit_keeps_durable_lookups_and_replay_is_identical() {
    let (root, mut store, archive) = setup("discard");
    let first = record(1);
    commit(&mut store, &archive, &first);
    let point = first.created_utxos[0].outpoint;
    let second = spending_block(&first, 2, 0, true);
    prepare(&store, &archive, &second);
    assert_eq!(statuses(&archive), [SpendState::Unspent; 2]);
    assert!(archive.read_publication().is_err());
    drop(store);
    let mut store = RocksIndexStore::open(root.path().join("db")).unwrap();
    store.ensure_meta("regtest", 1).unwrap();
    store.ensure_reuse_hash_salt().unwrap();
    store.ensure_outpoint_hash_salt().unwrap();
    for _ in 0..2 {
        store.discard_uncommitted(&archive).unwrap();
        assert!(!store.is_dirty().unwrap());
        assert_eq!(store.tip().unwrap().unwrap().height, 1);
        assert_eq!(store.lookup_outpoints(&[point]).unwrap().len(), 1);
        assert!(!archive.block_path(2).exists());
    }
    publish_tip(&archive, &first);
    commit(&mut store, &archive, &second);
    assert_eq!(
        statuses(&archive),
        [SpendState::ScriptPath, SpendState::Unspent]
    );
    assert!(store.lookup_outpoints(&[point]).unwrap().is_empty());
}
#[test]
fn discard_without_dirty_marker_preserves_committed_index_and_archive() {
    let (_root, mut store, archive) = setup("preserve");
    let first = record(1);
    commit(&mut store, &archive, &first);
    let bytes = std::fs::read(archive.block_path(1)).unwrap();
    let point = first.created_utxos[0].outpoint;
    store.discard_uncommitted(&archive).unwrap();
    assert_eq!(store.tip().unwrap().unwrap().height, 1);
    assert_eq!(store.lookup_outpoints(&[point]).unwrap().len(), 1);
    assert_eq!(std::fs::read(archive.block_path(1)).unwrap(), bytes);
}
#[test]
fn durable_db_commit_reconstructs_spentness_without_losing_earlier_spends() {
    let (root, mut store, archive) = setup("redo");
    let first = record(1);
    commit(&mut store, &archive, &first);
    let bytes = std::fs::read(archive.block_path(1)).unwrap();
    let second = spending_block(&first, 2, 0, true);
    commit(&mut store, &archive, &second);
    let third = spending_block(&first, 3, 1, false);
    prepare(&store, &archive, &third);
    commit_db(&mut store, &third);
    assert!(archive.read_publication().is_err());
    // A restart loses all RAM state after the durable DB commit.
    drop(archive);
    let archive = Archive::new(root.path().join("archive"));
    drop(store);
    let store = RocksIndexStore::open(root.path().join("db")).unwrap();
    assert!(!store.is_dirty().unwrap());
    for _ in 0..2 {
        store.discard_uncommitted(&archive).unwrap();
    }
    assert_eq!(store.tip().unwrap().unwrap().height, 3);
    publish_tip(&archive, &third);
    archive.initialize_spentness().unwrap();
    assert_eq!(
        statuses(&archive),
        [SpendState::ScriptPath, SpendState::KeyPath]
    );
    assert_eq!(std::fs::read(archive.block_path(1)).unwrap(), bytes);
    assert!(archive.read_publication().is_ok());
    // Stage 134: snapshots behind the committed tip are no longer reconstructed.
    assert!(archive
        .read_snapshot_states(&first.storage_block, 2, 3)
        .unwrap_err()
        .to_string()
        .contains("historical spentness is not supported"));
}
