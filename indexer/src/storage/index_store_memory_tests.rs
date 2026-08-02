use super::*;
use bitcoin::hashes::Hash;
use serde_json::json;
use std::time::Instant;

fn small() -> RocksMemoryConfig {
    RocksMemoryConfig {
        cache_bytes: 1024 * 1024,
        memtable_total_bytes: 4 * 1024 * 1024,
        memtable_bytes: 1024 * 1024,
        compaction_input_bytes: 4 * 1024 * 1024,
        ..Default::default()
    }
}
fn point(i: u32) -> OutPoint {
    let mut txid = [0; 32];
    txid[..4].copy_from_slice(&i.to_be_bytes());
    OutPoint {
        txid: bitcoin::Txid::from_byte_array(txid),
        vout: i % 7,
    }
}
fn key(i: u32) -> [u8; 32] {
    let mut key = [42; 32];
    key[..4].copy_from_slice(&i.to_be_bytes());
    key
}
fn lookup(i: u32) -> SpendLookup {
    SpendLookup {
        tid: i,
        eligible: true,
    }
}

#[test]
fn memory_policy_validates_before_creating_a_database_and_metadata_is_atomic() {
    let dir = crate::test_support::TestDir::new("invalid");
    let p = dir.path().join("db");
    let invalid = RocksMemoryConfig {
        cache_bytes: 0,
        ..Default::default()
    };
    assert!(RocksIndexStore::open_with_config(&p, invalid).is_err());
    assert!(!p.exists());
    let store = RocksIndexStore::open_with_config(&p, small()).unwrap();
    // An inconsistent preexisting half-pair must not cause the other half to be written.
    let mut batch = WriteBatch::default();
    batch.put(KEY_START_HEIGHT, 100u64.to_be_bytes());
    store.write_synced(batch).unwrap();
    let sequence = store.db.latest_sequence_number();
    assert!(store.ensure_meta("regtest", 101).is_err());
    assert_eq!(store.db.latest_sequence_number(), sequence);
    assert!(store.db.get(KEY_NETWORK).unwrap().is_none());
    store.ensure_meta("regtest", 100).unwrap();
    let sequence = store.db.latest_sequence_number();
    store.ensure_meta("regtest", 100).unwrap();
    assert_eq!(store.db.latest_sequence_number(), sequence);
    drop(store);
    let store = RocksIndexStore::open_with_config(&p, small()).unwrap();
    store.ensure_meta("regtest", 100).unwrap();
    assert!(store.ensure_meta("mainnet", 100).is_err());
    drop(store);
    DB::destroy(&Options::default(), p).unwrap();
}

#[test]
fn populated_memory_policy_workload_preserves_lookups_across_compaction_and_reopen() {
    let mut reports = Vec::new();
    for (label, config) in [
        ("default", RocksMemoryConfig::default()),
        ("small", small()),
    ] {
        let dir = crate::test_support::TestDir::new(label);
        let p = dir.path().join("db");
        let started = Instant::now();
        let mut store = RocksIndexStore::open_with_config(&p, config).unwrap();
        store.ensure_meta("regtest", 100).unwrap();
        let reuse_salt = store.ensure_reuse_hash_salt().unwrap();
        let outpoint_salt = store.ensure_outpoint_hash_salt().unwrap();
        let mut samples = vec![store.memory_usage().unwrap()];
        for start in (0..60_000u32).step_by(3000) {
            let mut batch = WriteBatch::default();
            for i in start..start + 3000 {
                let hash = OutpointHasher::new(outpoint_salt).hash(point(i));
                batch.put_cf(
                    store.db.cf_handle(CF_OUTPOINTS).unwrap(),
                    hash.key,
                    encode_spend_lookup(lookup(i)),
                );
                let hash = ReuseHasher::new(reuse_salt).hash(key(i));
                batch.put_cf(
                    store.db.cf_handle(CF_REUSE).unwrap(),
                    hash.key,
                    encode_reuse_row(ReuseEntry::at(100)).unwrap(),
                );
            }
            store.write_synced(batch).unwrap();
            samples.push(store.memory_usage().unwrap());
        }
        let files_before_final_flush = store.db.live_files().unwrap().len();
        if label == "small" {
            assert!(
                files_before_final_flush > 0,
                "small policy must trigger engine flushes before the manual flush"
            );
        }
        store.flush().unwrap();
        let files_before = store.db.live_files().unwrap().len();
        for name in ["default", CF_OUTPOINTS, CF_REUSE, CF_UNSCANNABLE] {
            let cf = store.db.cf_handle(name).unwrap();
            store.db.compact_range_cf(cf, None::<&[u8]>, None::<&[u8]>);
        }
        let files_after = store.db.live_files().unwrap();
        assert!(!files_after.is_empty());
        assert!(files_after.iter().any(|file| file.level > 0));
        let mut digest = sha2::Sha256::new();
        use sha2::Digest;
        for start in (0..60_000u32).step_by(1000) {
            let points = (start..start + 1000).map(point).collect::<Vec<_>>();
            let keys = (start..start + 1000).map(key).collect::<Vec<_>>();
            let found = store.lookup_outpoints(&points).unwrap();
            assert_eq!(found.len(), 1000);
            for (offset, (point, actual)) in found.iter().enumerate() {
                let i = start + offset as u32;
                assert_eq!(*point, points[offset]);
                assert_eq!(actual.tid, i);
                assert!(actual.eligible);

                digest.update(actual.tid.to_be_bytes());
            }
            assert_eq!(
                store.lookup_reuse(&keys).unwrap(),
                keys.into_iter()
                    .map(|key| (key, ReuseEntry::at(100)))
                    .collect::<Vec<_>>()
            );
            samples.push(store.memory_usage().unwrap());
        }
        // Every family observes the same live cache, not an independent implicit cache.
        for name in ["default", CF_OUTPOINTS, CF_REUSE, CF_UNSCANNABLE] {
            let observed = store
                .db
                .property_int_value_cf(
                    store.db.cf_handle(name).unwrap(),
                    "rocksdb.block-cache-usage",
                )
                .unwrap()
                .unwrap();
            assert_eq!(observed, store.block_cache.get_usage() as u64);
        }
        assert!(samples.iter().any(|s| s.cache_usage_bytes > 0));
        assert!(samples.iter().any(|s| s.write_buffer_manager_bytes > 0));
        assert!(samples
            .iter()
            .all(|s| s.cache_pinned_bytes <= s.cache_usage_bytes));
        assert!(samples.iter().all(|s| !s.cache_capacity_is_strict));
        let summary = json!({
            "mode": label, "configured": config, "rows_per_lookup_family": 60000,
            "cache_capacity_is_strict": false,
            "peak_sampled_cache_bytes": samples.iter().map(|s| s.cache_usage_bytes).max().unwrap(),
            "cache_samples_over_target": samples.iter().filter(|s| s.cache_usage_bytes > config.cache_bytes).count(),
            "memtable_manager_samples_over_threshold": samples.iter().filter(|s| s.write_buffer_manager_bytes > config.memtable_total_bytes).count(),
            "peak_sampled_pinned_bytes": samples.iter().map(|s| s.cache_pinned_bytes).max().unwrap(),
            "peak_sampled_write_buffer_manager_bytes": samples.iter().map(|s| s.write_buffer_manager_bytes).max().unwrap(),
            "peak_sampled_memtable_bytes": samples.iter().map(|s| s.memtable_bytes).max().unwrap(),
            "peak_sampled_table_reader_bytes": samples.iter().map(|s| s.table_reader_bytes).max().unwrap(),
            "files_before_final_flush": files_before_final_flush,
            "files_before_manual_compaction": files_before, "files_after_manual_compaction": files_after.len(),
            "lookup_tid_sha256": hex::encode(digest.finalize()), "elapsed_ms": started.elapsed().as_millis(),
            "last_sample": samples.last().unwrap(),
        });
        drop(store);
        // Settings may change on reopen; identities are not a memory-policy format.
        let mut reopened = RocksIndexStore::open_with_config(
            &p,
            if label == "small" {
                RocksMemoryConfig::default()
            } else {
                small()
            },
        )
        .unwrap();
        assert_eq!(reopened.ensure_reuse_hash_salt().unwrap(), reuse_salt);
        assert_eq!(reopened.ensure_outpoint_hash_salt().unwrap(), outpoint_salt);
        for i in [0, 1, 3000, 30_000, 59_999] {
            assert_eq!(reopened.lookup_outpoints(&[point(i)]).unwrap()[0].1.tid, i);
            assert_eq!(
                reopened.lookup_reuse(&[key(i)]).unwrap(),
                vec![(key(i), ReuseEntry::at(100))]
            );
        }
        drop(reopened);
        DB::destroy(&Options::default(), p).unwrap();
        reports.push(summary);
    }
    assert_eq!(
        reports[0]["lookup_tid_sha256"],
        reports[1]["lookup_tid_sha256"]
    );
    let report = json!({"scope": "synthetic 120000 checked lookup rows per mode; sampled engine counters are not RSS or hard caps", "modes": reports});
    println!("ROCKSDB_MEMORY_REPORT={report}");
    if let Ok(path) = std::env::var("BTC_DATA_MEMORY_REPORT") {
        std::fs::write(path, serde_json::to_vec_pretty(&report).unwrap()).unwrap();
    }
}
