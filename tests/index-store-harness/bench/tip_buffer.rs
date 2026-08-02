#[path = "../support/record.rs"]
mod test_record;
use bitcoin::hashes::Hash;
use bitcoin::OutPoint;
use bitcoindata_index_store_checks::{
    p2tr_indexer::{AppliedBlock, SpentUtxo},
    storage::index_store::RocksIndexStore,
    tip_buffer::{BufferLimits, TipBuffer},
};
use btc_data_archive::Archive;
use btc_data_core::output_status::OutputStatus;
use std::{collections::BTreeSet, time::Instant};
use test_record::id;
fn record(h: u64, spent: Option<u64>) -> AppliedBlock {
    let mut a = test_record::record(h);
    if let Some(c) = spent {
        a.spent_utxos.push(SpentUtxo {
            outpoint: OutPoint {
                txid: bitcoin::Txid::from_byte_array(id(c)),
                vout: 0,
            },
            tid: ((c - 1) * 2) as u32,
            eligible: true,
            status: OutputStatus::spent(h as u32, true),
        });
        a.storage_block.spent_tids =
            btc_data_archive::elias_delta::encode_spent_tids([((c - 1) * 2) as u32]).unwrap();
    }
    a
}
fn flush(
    s: &mut RocksIndexStore,
    a: &Archive,
    p: &mut [AppliedBlock],
) -> anyhow::Result<(usize, usize)> {
    s.begin_commit(a, p)?;
    let mut batch = btc_data_archive::write_batch::ArchiveWriteBatch::new();
    let mut bytes = 0;
    let mut spends = 0;
    for block in p.iter() {
        bytes += a.stage_block(&block.storage_block, &mut batch)?;
        spends += block.spent_utxos.len();
    }
    batch.sync_all()?;
    let last = &p.last().unwrap().storage_block;
    s.commit_applied_blocks(p, last.height, last.block_hash)?;
    a.append_spentness(p.iter().map(|block| &block.storage_block))?;
    a.finish_recovery()?;
    s.flush()?;
    Ok((bytes, spends))
}
fn run(
    mode: &str,
    base: &std::path::Path,
    limits: Option<BufferLimits>,
) -> anyhow::Result<serde_json::Value> {
    let dir = base.join(mode);
    std::fs::create_dir_all(&dir)?;
    let archive = Archive::new(dir.join("archive"));
    let mut store = RocksIndexStore::open(dir.join("db"))?;
    store.ensure_meta("regtest", 1)?;
    store.ensure_reuse_hash_salt()?;
    store.ensure_outpoint_hash_salt()?;
    let mut ram = limits.map(TipBuffer::new).transpose()?;
    let mut reference = Vec::new();
    let mut available = BTreeSet::new();
    let mut commits = 0;
    let mut archive_bytes = 0;
    let mut spend_events = 0;
    let mut peak = 0;
    let started = Instant::now();
    for h in 1..=1201u64 {
        let spent = if h > 600 {
            let index = ((h * 7919) as usize) % available.len();
            let c = *available.iter().nth(index).unwrap();
            available.remove(&c);
            Some(c)
        } else {
            None
        };
        available.insert(h);
        let b = record(h, spent);
        if let Some(r) = &mut ram {
            // Exact retained-record admission is a model of staged work; CLI also preflights decoded chunks.
            if !r.admit(1, 16384, 32) && r.pending_len() > 0 {
                let mut p = r.take_pending();
                let result = flush(&mut store, &archive, &mut p)?;

                archive_bytes += result.0;
                spend_events += result.1;
                commits += 1;
            }
            r.stage(b)?;
            peak = peak.max(r.accounted_bytes());
            if r.pending_len() == 128.min(r.limits().blocks) {
                let mut p = r.take_pending();
                let result = flush(&mut store, &archive, &mut p)?;

                archive_bytes += result.0;
                spend_events += result.1;
                commits += 1;
            }
        } else {
            reference.push(b);
            if reference.len() == 128 {
                let mut p = std::mem::take(&mut reference);
                let result = flush(&mut store, &archive, &mut p)?;
                archive_bytes += result.0;
                spend_events += result.1;
                commits += 1;
            }
        }
    }
    let mut tail = if let Some(r) = &mut ram {
        r.take_pending()
    } else {
        reference
    };
    if !tail.is_empty() {
        let result = flush(&mut store, &archive, &mut tail)?;
        if let Some(r) = &mut ram {
            peak = peak.max(r.accounted_bytes());
        }
        archive_bytes += result.0;
        spend_events += result.1;
        commits += 1;
    }
    let elapsed = started.elapsed().as_millis();
    let mut fingerprint = String::new();
    use sha2::{Digest, Sha256};
    let mut hash = Sha256::new();
    for h in 1..=1201 {
        hash.update(std::fs::read(archive.block_path(h))?);
    }
    fingerprint.push_str(&hex::encode(hash.finalize()));
    Ok(
        serde_json::json!({"mode":mode,"blocks":1201,"commits":commits,"archive_bytes":archive_bytes,"spend_events":spend_events,"peak_accounted_ram_bytes":peak,"catchup_ms":elapsed,"archive_sha256":fingerprint}),
    )
}
fn main() -> anyhow::Result<()> {
    let base = std::path::PathBuf::from(
        std::env::args()
            .nth(1)
            .ok_or_else(|| anyhow::anyhow!("output directory required"))?,
    );
    anyhow::ensure!(!base.exists(), "use a fresh output directory");
    std::fs::create_dir_all(&base)?;
    let results = vec![
        run("reference-128", &base, None)?,
        run("bounded-default", &base, Some(BufferLimits::default()))?,
        run(
            "bounded-small",
            &base,
            Some(BufferLimits {
                blocks: 16,
                bytes: 65536,
                items: 128,
            }),
        )?,
    ];
    for v in &results {
        anyhow::ensure!(
            v["archive_sha256"] == results[0]["archive_sha256"],
            "buffer changed archive bytes"
        );
    }
    let report = serde_json::json!({"note":"Synthetic real RocksDB/archive writes; warm host-dependent timing. Counters exclude RocksDB and file-system physical I/O; spend event count is logical. RAM accounting is not RSS. Bounded rolling/catch-up model; no live Core or serving claims.","results":results});
    let body = serde_json::to_string_pretty(&report)?;
    std::fs::write(base.join("report.json"), &body)?;
    println!("{body}");
    Ok(())
}
