use super::*;
use bitcoin::hashes::Hash;

fn observation(key: [u8; 32], entry: ReuseEntry) -> AppliedBlock {
    AppliedBlock {
        storage_block: btc_data_archive::model::StoredLightBlock {
            height: entry.first_seen,
            block_hash: bitcoin::BlockHash::from_byte_array([1; 32]),
            previous_block_hash: bitcoin::BlockHash::from_byte_array([0; 32]),
            first_tid: 0,
            p2tr_output_count: 0,
            tweaks: vec![],
            outputs: vec![],
            spent_tids: Box::default(),
            script_spent_tids: Box::default(),
        },
        reuse_updates: vec![(key, entry)],
        created_utxos: vec![],
        spent_utxos: vec![],
    }
}
#[test]
fn reuse_first_seen_is_permanent_across_restart_and_later_blocks() {
    let dir = crate::test_support::TestDir::new("permanent-reuse");
    let p = dir.path().join("db");
    let mut store = RocksIndexStore::open(&p).unwrap();
    store.ensure_meta("regtest", 100).unwrap();
    store.ensure_reuse_hash_salt().unwrap();
    store.ensure_outpoint_hash_salt().unwrap();
    let key = [3; 32];
    let entry = ReuseEntry::at(100);
    store
        .commit_applied_blocks(
            &[observation(key, entry)],
            100,
            bitcoin::BlockHash::from_byte_array([1; 32]),
        )
        .unwrap();
    let mut same = observation(key, entry);
    same.storage_block.height = 2116;
    store
        .commit_applied_blocks(&[same], 2116, bitcoin::BlockHash::from_byte_array([1; 32]))
        .unwrap();
    drop(store);
    let store = RocksIndexStore::open(&p).unwrap();
    assert_eq!(store.lookup_reuse(&[key]).unwrap(), vec![(key, entry)]);
    drop(store);
}
#[test]
fn reuse_first_seen_cannot_be_reset_after_window() {
    let dir = crate::test_support::TestDir::new("reuse-reset-rejected");
    let p = dir.path().join("db");
    let mut store = RocksIndexStore::open(&p).unwrap();
    store.ensure_meta("regtest", 100).unwrap();
    store.ensure_reuse_hash_salt().unwrap();
    store.ensure_outpoint_hash_salt().unwrap();
    let key = [3; 32];
    store
        .commit_applied_blocks(
            &[observation(key, ReuseEntry::at(100))],
            100,
            bitcoin::BlockHash::from_byte_array([1; 32]),
        )
        .unwrap();
    assert!(store
        .commit_applied_blocks(
            &[observation(key, ReuseEntry::at(1110))],
            1110,
            bitcoin::BlockHash::from_byte_array([1; 32])
        )
        .is_err());
    assert_eq!(
        store.lookup_reuse(&[key]).unwrap(),
        vec![(key, ReuseEntry::at(100))]
    );
    drop(store);
}
#[test]
fn interrupted_commit_discards_only_unpublished_files() {
    let dir = crate::test_support::TestDir::new("discard");
    let p = dir.path().join("db");
    let archive = Archive::new(p.with_extension("archive"));
    let mut store = RocksIndexStore::open(&p).unwrap();
    store.ensure_meta("regtest", 100).unwrap();
    store.ensure_reuse_hash_salt().unwrap();
    store.ensure_outpoint_hash_salt().unwrap();
    let durable = observation([1; 32], ReuseEntry::at(100));
    archive_fixture::publish(&archive, &durable.storage_block, 0, &[]).unwrap();
    store
        .commit_applied_blocks(&[], 100, bitcoin::BlockHash::from_byte_array([1; 32]))
        .unwrap();
    // A commit of block 101 writes its files, then dies before the RocksDB batch.
    let mut lost = observation([2; 32], ReuseEntry::at(101));
    lost.storage_block.block_hash = bitcoin::BlockHash::from_byte_array([2; 32]);
    lost.storage_block.previous_block_hash = bitcoin::BlockHash::from_byte_array([1; 32]);
    store
        .begin_commit(&archive, std::slice::from_ref(&lost))
        .unwrap();
    archive_fixture::stage(&archive, &lost.storage_block, &[]).unwrap();
    drop(store);
    let store = RocksIndexStore::open(&p).unwrap();
    assert!(store.is_dirty().unwrap());
    for expected in [true, false] {
        assert_eq!(store.discard_uncommitted(&archive).unwrap(), expected);
        assert!(!store.is_dirty().unwrap());
        assert_eq!(store.tip().unwrap().unwrap().height, 100);
        assert!(archive.read_block(100).is_ok());
        assert!(archive.read_block(101).is_err());
    }
    drop(store);
}

#[test]
fn outpoints_created_and_spent_in_one_batch_have_no_native_operations() {
    use crate::p2tr_indexer::{CreatedUtxo, SpentUtxo};
    use btc_data_core::output_status::OutputStatus;

    let dir = crate::test_support::TestDir::new("intra-batch-spend");
    let directory = dir.path().join("db");
    let mut store = RocksIndexStore::open(&directory).unwrap();
    store.ensure_meta("regtest", 100).unwrap();
    let reuse_hasher = ReuseHasher::new(store.ensure_reuse_hash_salt().unwrap());
    let outpoint_hasher = OutpointHasher::new(store.ensure_outpoint_hash_salt().unwrap());

    let mut creation = observation([1; 32], ReuseEntry::at(100));
    let mut spending = observation([2; 32], ReuseEntry::at(101));
    for (tid, eligible) in [(0, true), (1, false), (2, true)] {
        let outpoint = OutPoint {
            txid: bitcoin::Txid::from_byte_array([9; 32]),
            vout: tid,
        };
        let lookup = SpendLookup { tid, eligible };
        creation
            .created_utxos
            .push(CreatedUtxo { outpoint, lookup });
        if tid < 2 {
            let block = if tid == 0 {
                &mut creation
            } else {
                &mut spending
            };
            block.spent_utxos.push(SpentUtxo {
                outpoint,
                tid,
                eligible,
                status: OutputStatus::spent(block.storage_block.height as u32, eligible),
            });
        }
    }
    let points: Vec<_> = creation.created_utxos.iter().map(|c| c.outpoint).collect();
    let surviving = creation.created_utxos[2];
    let tip = BlockHash::from_byte_array([2; 32]);
    let blocks = [creation, spending];
    let (batch, deletes, netted) = store
        .build_commit_batch(&blocks, 101, tip, &reuse_hasher, &outpoint_hasher)
        .unwrap();
    assert_eq!((deletes, netted), (0, 2));

    // Compare the actual serialized native batch, not merely the final DB state:
    // exactly one surviving outpoint put, two reuse puts, and tip/dirty metadata.
    let mut expected = WriteBatch::default();
    expected.put_cf(
        store.cf(CF_OUTPOINTS).unwrap(),
        outpoint_hasher.hash(surviving.outpoint).key,
        encode_spend_lookup(surviving.lookup),
    );
    for block in &blocks {
        for (key, entry) in &block.reuse_updates {
            expected.put_cf(
                store.cf(CF_REUSE).unwrap(),
                reuse_hasher.hash(*key).key,
                encode_reuse_row(*entry).unwrap(),
            );
        }
    }
    expected.delete(KEY_DIRTY);
    expected.put(KEY_TIP_HEIGHT, 101u64.to_be_bytes());
    expected.put(KEY_TIP_HASH, tip.as_byte_array());
    assert_eq!(batch.len(), 6);
    assert_eq!(batch.data(), expected.data());
    store.commit_applied_blocks(&blocks, 101, tip).unwrap();
    let expected = vec![(surviving.outpoint, surviving.lookup)];
    assert_eq!(store.lookup_outpoints(&points).unwrap(), expected);
    drop(store);
    let store = RocksIndexStore::open(&directory).unwrap();
    assert_eq!(store.lookup_outpoints(&points).unwrap(), expected);
    for block in &blocks {
        let keys: Vec<_> = block.reuse_updates.iter().map(|(key, _)| *key).collect();
        assert_eq!(store.lookup_reuse(&keys).unwrap(), block.reuse_updates);
    }
}

#[test]
fn netted_spends_still_validate_metadata_and_creation_height() {
    use crate::p2tr_indexer::{CreatedUtxo, SpentUtxo};
    use btc_data_core::output_status::OutputStatus;
    let dir = crate::test_support::TestDir::new("netted-validation");
    let mut store = RocksIndexStore::open(dir.path().join("db")).unwrap();
    store.ensure_reuse_hash_salt().unwrap();
    store.ensure_outpoint_hash_salt().unwrap();
    let outpoint = OutPoint {
        txid: bitcoin::Txid::from_byte_array([9; 32]),
        vout: 0,
    };
    let lookup = SpendLookup {
        tid: 4,
        eligible: true,
    };
    for (tid, eligible, height, creation_height, duplicate) in [
        (5, true, 101, 100, false),
        (4, false, 101, 100, false),
        (4, true, 102, 100, false),
        (4, true, 101, 102, false),
        (4, true, 101, 100, true),
    ] {
        let mut creation = observation([1; 32], ReuseEntry::at(creation_height));
        creation
            .created_utxos
            .push(CreatedUtxo { outpoint, lookup });
        let mut spending = observation([2; 32], ReuseEntry::at(101));
        let spend = SpentUtxo {
            outpoint,
            tid,
            eligible,
            status: OutputStatus::spent(height, true),
        };
        spending.spent_utxos.push(spend);
        if duplicate {
            spending.spent_utxos.push(spend);
        }
        assert!(store
            .commit_applied_blocks(&[creation, spending], 101, BlockHash::all_zeros())
            .is_err());
        assert!(store.tip().unwrap().is_none());
        assert!(store.lookup_outpoints(&[outpoint]).unwrap().is_empty());
        assert!(store.lookup_reuse(&[[1; 32], [2; 32]]).unwrap().is_empty());
    }
}

#[test]
fn durable_spends_validate_both_families_in_bounded_batches() {
    use crate::p2tr_indexer::{CreatedUtxo, SpentUtxo};
    use btc_data_core::output_status::OutputStatus;
    let dir = crate::test_support::TestDir::new("durable-spend-batches");
    let mut store = RocksIndexStore::open(dir.path().join("db")).unwrap();
    store.ensure_reuse_hash_salt().unwrap();
    store.ensure_outpoint_hash_salt().unwrap();
    store
        .set_work_limits(PipelineLimits {
            lookup_batch_items: 1,
            ..PipelineLimits::low_memory()
        })
        .unwrap();
    let mut creation = observation([1; 32], ReuseEntry::at(100));
    let mut spending = observation([2; 32], ReuseEntry::at(101));
    for tid in 0..4 {
        let outpoint = OutPoint {
            txid: bitcoin::Txid::from_byte_array([9; 32]),
            vout: tid,
        };
        let eligible = tid % 2 == 0;
        creation.created_utxos.push(CreatedUtxo {
            outpoint,
            lookup: SpendLookup { tid, eligible },
        });
        spending.spent_utxos.push(SpentUtxo {
            outpoint,
            tid,
            eligible,
            status: OutputStatus::spent(101, true),
        });
    }
    let points: Vec<_> = creation.created_utxos.iter().map(|c| c.outpoint).collect();
    let tip = BlockHash::all_zeros();
    store.commit_applied_blocks(&[creation], 100, tip).unwrap();
    // A bad final row must reject the entire batch, even after earlier chunks were checked.
    spending.spent_utxos[3].tid = 99;
    assert!(store
        .commit_applied_blocks(std::slice::from_ref(&spending), 101, tip)
        .is_err());
    spending.spent_utxos[3].tid = 3;
    spending.spent_utxos[3].eligible = true;
    assert!(store
        .commit_applied_blocks(std::slice::from_ref(&spending), 101, tip)
        .is_err());
    spending.spent_utxos[3].eligible = false;
    assert_eq!(store.tip().unwrap().unwrap().height, 100);
    assert_eq!(store.lookup_outpoints(&points).unwrap().len(), 4);
    store.commit_applied_blocks(&[spending], 101, tip).unwrap();
    assert!(store.lookup_outpoints(&points).unwrap().is_empty());
}

#[test]
fn committed_spends_retire_outpoint_lookups_atomically() {
    use crate::p2tr_indexer::{CreatedUtxo, SpentUtxo};
    use btc_data_core::output_status::OutputStatus;
    let dir = crate::test_support::TestDir::new("spent-retention");
    let p = dir.path().join("db");
    let mut store = RocksIndexStore::open(&p).unwrap();
    store.ensure_meta("regtest", 100).unwrap();
    store.ensure_reuse_hash_salt().unwrap();
    store.ensure_outpoint_hash_salt().unwrap();
    let point = OutPoint {
        txid: bitcoin::Txid::from_byte_array([7; 32]),
        vout: 0,
    };
    let lookup = SpendLookup {
        tid: 0,
        eligible: false,
    };
    let mut first = observation([1; 32], ReuseEntry::at(100));
    first.created_utxos.push(CreatedUtxo {
        outpoint: point,
        lookup,
    });
    store
        .commit_applied_blocks(&[first], 100, bitcoin::BlockHash::from_byte_array([1; 32]))
        .unwrap();
    let spending_block = |key_path| {
        let mut block = observation([2; 32], ReuseEntry::at(200));
        block.spent_utxos.push(SpentUtxo {
            outpoint: point,
            tid: 0,
            eligible: false,
            status: OutputStatus::spent(200, key_path),
        });
        block.storage_block.height = 200;
        block.storage_block.block_hash = bitcoin::BlockHash::from_byte_array([2; 32]);
        block
    };
    use btc_data_archive::bitmap::SpendState;
    // The abandoned key-path spend must not mutate the durable mapping.
    let mut buffer = crate::tip_buffer::TipBuffer::new(Default::default()).unwrap();
    buffer.stage(spending_block(true)).unwrap();
    assert_eq!(buffer.spend_state(0, None), SpendState::KeyPath);
    assert_eq!(
        store.lookup_outpoints(&[point]).unwrap(),
        vec![(point, lookup)]
    );
    buffer.clear();
    assert_eq!(buffer.spend_state(0, None), SpendState::Unspent);
    assert_eq!(
        store.lookup_outpoints(&[point]).unwrap(),
        vec![(point, lookup)]
    );
    // The replacement branch can spend the same outpoint via the script path.
    buffer.stage(spending_block(false)).unwrap();
    assert_eq!(buffer.spend_state(0, None), SpendState::ScriptPath);
    let pending = buffer.take_pending();
    store
        .commit_applied_blocks(&pending, 200, bitcoin::BlockHash::from_byte_array([2; 32]))
        .unwrap();
    assert_eq!(store.lookup_outpoints(&[point]).unwrap(), vec![]);
    drop(store);
    let store = RocksIndexStore::open(&p).unwrap();
    // Confirmed spends retire the outpoint permanently.
    assert!(store.lookup_outpoints(&[point]).unwrap().is_empty());
    drop(store);
}

#[path = "../../../tests/support/archive.rs"]
mod archive_fixture;
