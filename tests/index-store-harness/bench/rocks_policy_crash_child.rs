//! Subprocess fixture: the parent forcibly terminates us at a durable boundary.
#[path = "../support/crash_config.rs"]
mod crash_config;
#[path = "../support/record.rs"]
mod test_record;
use bitcoindata_index_store_checks::{
    p2tr_indexer::{AppliedBlock, SpentUtxo},
    storage::index_store::RocksIndexStore,
};
use btc_data_archive::{
    manifest::{ChainTip, Manifest},
    Archive,
};
use btc_data_core::output_status::OutputStatus;
use std::{io::Write, path::PathBuf};

fn prepare(
    store: &RocksIndexStore,
    archive: &Archive,
    blocks: &[AppliedBlock],
) -> anyhow::Result<()> {
    store.begin_commit(archive, blocks)?;
    let mut batch = btc_data_archive::write_batch::ArchiveWriteBatch::new();
    for block in blocks {
        archive.stage_block(&block.storage_block, &mut batch)?;
    }
    batch.sync_all()?;
    archive.append_spentness(blocks.iter().map(|block| &block.storage_block))?;
    Ok(())
}
fn commit(store: &mut RocksIndexStore, blocks: &[AppliedBlock]) -> anyhow::Result<()> {
    let last = &blocks.last().expect("nonempty commit").storage_block;
    store.commit_applied_blocks(blocks, last.height, last.block_hash)
}
fn spend_previous(previous: &AppliedBlock, spending: &mut AppliedBlock) -> anyhow::Result<()> {
    for (index, created) in previous.created_utxos.iter().enumerate() {
        spending.spent_utxos.push(SpentUtxo {
            outpoint: created.outpoint,
            tid: created.lookup.tid,
            eligible: created.lookup.eligible,
            status: OutputStatus::spent(spending.storage_block.height as u32, index == 0),
        });
    }
    spending.storage_block.spent_tids =
        btc_data_archive::elias_delta::encode_spent_tids([previous.created_utxos[0].lookup.tid])?;
    spending.storage_block.script_spent_tids =
        btc_data_archive::elias_delta::encode_spent_tids([previous.created_utxos[1].lookup.tid])?;
    Ok(())
}
fn publish(archive: &Archive, block: &AppliedBlock) -> anyhow::Result<()> {
    archive.write_manifest(&Manifest {
        network: "regtest".into(),
        start_height: 1,

        tip: Some(ChainTip {
            height: block.storage_block.height,
            block_hash: block.storage_block.block_hash.to_string(),
        }),
    })
}
fn main() -> anyhow::Result<()> {
    let mut args = std::env::args().skip(1);
    let root = PathBuf::from(args.next().expect("root"));
    let phase = args.next().expect("phase");
    let mut store =
        RocksIndexStore::open_with_config(root.join("db"), crash_config::crash_config())?;
    store.ensure_meta("regtest", 1)?;
    store.ensure_reuse_hash_salt()?;
    store.ensure_outpoint_hash_salt()?;
    let archive = Archive::new(root.join("archive"));
    let first = test_record::record(1);
    prepare(&store, &archive, std::slice::from_ref(&first))?;
    commit(&mut store, std::slice::from_ref(&first))?;
    publish(&archive, &first)?;
    std::fs::copy(
        archive.block_path(1),
        root.join("first-block-before-spend.capnp"),
    )?;
    let mut second = test_record::record(2);
    spend_previous(&first, &mut second)?;
    let mut third = test_record::record(3);
    // Both outpoints created in block 2 are spent inside this commit batch.
    spend_previous(&second, &mut third)?;
    let blocks = [second, third];
    // Interrupt a direct write with the final file name visible and the
    // write handle still open. One preceding file in the batch is complete.
    let _partial = if phase == "partial" {
        store.begin_commit(&archive, &blocks)?;
        let mut batch = btc_data_archive::write_batch::ArchiveWriteBatch::new();
        archive.stage_block(&blocks[0].storage_block, &mut batch)?;
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(archive.block_path(3))?;
        file.write_all(&[0x10])?;
        Some(file)
    } else {
        prepare(&store, &archive, &blocks)?;
        None
    };
    match phase.as_str() {
        "partial" | "prepared" => {}
        "database" => commit(&mut store, &blocks)?,
        "committed" => {
            commit(&mut store, &blocks)?;
            publish(&archive, &blocks[1])?;
        }
        _ => anyhow::bail!("unknown crash phase"),
    }
    println!("READY");
    std::io::stdout().flush()?;
    loop {
        std::thread::park();
    }
}
