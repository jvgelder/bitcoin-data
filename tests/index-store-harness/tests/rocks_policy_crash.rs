#[path = "../support/crash_config.rs"]
mod crash_config;
#[path = "../support/record.rs"]
mod test_record;
#[path = "../../support/test_dir.rs"]
mod test_support;
use bitcoindata_index_store_checks::storage::index_store::RocksIndexStore;
use btc_data_archive::Archive;
use btc_data_archive::{
    bitmap::SpendState,
    manifest::{ChainTip, Manifest},
};
use std::{
    io::{BufRead, BufReader},
    process::{Child, Command, Stdio},
    time::Duration,
};
struct ChildGuard(Child);
impl Drop for ChildGuard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}
fn run(phase: &str) {
    let dir = test_support::TestDir::new(phase);
    let root = dir.path();
    let mut child = ChildGuard(
        Command::new(env!("CARGO_BIN_EXE_rocks-policy-crash-child"))
            .arg(root)
            .arg(phase)
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .unwrap(),
    );
    let stdout = child.0.stdout.take().unwrap();
    let (send, receive) = std::sync::mpsc::channel();
    let reader = std::thread::spawn(move || {
        let line = BufReader::new(stdout).lines().next();
        let _ = send.send(line);
    });
    let line = receive
        .recv_timeout(Duration::from_secs(30))
        .expect("child readiness timeout")
        .expect("child exited before readiness")
        .unwrap();
    assert_eq!(line, "READY");
    child.0.kill().unwrap();
    let status = child.0.wait().unwrap();
    assert!(!status.success());
    reader.join().unwrap();
    let store =
        RocksIndexStore::open_with_config(root.join("db"), crash_config::crash_config()).unwrap();
    store.ensure_meta("regtest", 1).unwrap();
    let archive = Archive::new(root.join("archive"));
    if phase == "partial" {
        assert!(store.is_dirty().unwrap());
        assert!(archive.block_path(2).exists());
        assert_eq!(std::fs::read(archive.block_path(3)).unwrap(), [0x10]);
        assert!(archive.read_block(3).is_err());
        assert!(archive.read_publication().is_err());
    }
    if store.is_dirty().unwrap() {
        store.discard_uncommitted(&archive).unwrap();
    }
    let first = test_record::record(1);
    let points = first
        .created_utxos
        .iter()
        .map(|created| created.outpoint)
        .collect::<Vec<_>>();
    let tip = store.tip().unwrap().unwrap();
    let committed = matches!(phase, "database" | "committed");
    assert_eq!(tip.height, if committed { 3 } else { 1 });
    assert_eq!(archive.block_path(2).exists(), committed);
    assert_eq!(archive.block_path(3).exists(), committed);
    assert_eq!(
        std::fs::read(archive.block_path(1)).unwrap(),
        std::fs::read(root.join("first-block-before-spend.capnp")).unwrap()
    );
    let reuse_keys = first
        .reuse_updates
        .iter()
        .map(|(key, _)| *key)
        .collect::<Vec<_>>();
    assert_eq!(
        store.lookup_reuse(&reuse_keys).unwrap(),
        first.reuse_updates
    );
    assert_eq!(
        store.lookup_outpoints(&points).unwrap().len(),
        if committed { 0 } else { 2 }
    );
    let second = test_record::record(2);
    let third = test_record::record(3);
    let second_points: Vec<_> = second.created_utxos.iter().map(|c| c.outpoint).collect();
    let third_points: Vec<_> = third.created_utxos.iter().map(|c| c.outpoint).collect();
    // Netted outpoints are absent both before publication and after recovery of a synced batch.
    assert!(store.lookup_outpoints(&second_points).unwrap().is_empty());
    assert_eq!(
        store.lookup_outpoints(&third_points).unwrap().len(),
        if committed { 2 } else { 0 }
    );
    let second_keys: Vec<_> = second.reuse_updates.iter().map(|(key, _)| *key).collect();
    assert_eq!(
        store.lookup_reuse(&second_keys).unwrap().len(),
        if committed { 2 } else { 0 }
    );
    if phase == "committed" {
        assert_eq!(archive.read_recovery_epoch().unwrap() % 2, 0);
    } else {
        assert!(archive.read_publication().is_err());
    }
    // Republish the durable tip as startup does, then rebuild from immutable blocks.
    archive
        .write_manifest(&Manifest {
            network: "regtest".into(),
            start_height: 1,

            tip: Some(ChainTip {
                height: tip.height,
                block_hash: tip.block_hash.to_string(),
            }),
        })
        .unwrap();
    archive.initialize_spentness().unwrap();
    let range = archive.read_spend_range(0, 2).unwrap();
    let states = [range.get(0).unwrap(), range.get(1).unwrap()];
    assert_eq!(
        states,
        if committed {
            [SpendState::KeyPath, SpendState::ScriptPath]
        } else {
            [SpendState::Unspent; 2]
        }
    );
    // Stage 134: a snapshot behind the committed tip is no longer reconstructed.
    let first_snapshot = archive.read_snapshot_states(&first.storage_block, 1, tip.height);
    if committed {
        assert!(first_snapshot
            .unwrap_err()
            .to_string()
            .contains("historical spentness is not supported"));
    } else {
        assert_eq!(first_snapshot.unwrap(), [SpendState::Unspent; 2]);
    }
    if committed {
        let range = archive.read_spend_range(2, 4).unwrap();
        assert_eq!(range.get(2).unwrap(), SpendState::KeyPath);
        assert_eq!(range.get(3).unwrap(), SpendState::ScriptPath);
        assert_eq!(range.get(4).unwrap(), SpendState::Unspent);
        assert_eq!(range.get(5).unwrap(), SpendState::Unspent);
        assert!(archive
            .read_snapshot_states(&second.storage_block, 2, tip.height)
            .unwrap_err()
            .to_string()
            .contains("historical spentness is not supported"));
    }
    if phase == "partial" {
        // Exclusive creation succeeds again after recovery removes both files.
        let replay = [second, third];
        store.begin_commit(&archive, &replay).unwrap();
        let mut batch = btc_data_archive::write_batch::ArchiveWriteBatch::new();
        for block in &replay {
            archive
                .stage_block(&block.storage_block, &mut batch)
                .unwrap();
        }
        batch.sync_all().unwrap();
        store.discard_uncommitted(&archive).unwrap();
        assert!(!archive.block_path(2).exists());
        assert!(!archive.block_path(3).exists());
    }
    drop(store);
}
#[test]
fn kill_during_direct_block_write_recovers_partial_file() {
    run("partial");
}
#[test]
fn kill_before_database_commit_recovers_prepared_files() {
    run("prepared");
}
#[test]
fn kill_after_synced_commit_replays_wal_without_clean_close_or_db_flush() {
    run("committed");
}

#[test]
fn kill_after_database_commit_before_manifest_rebuilds_both_maps() {
    run("database");
}
