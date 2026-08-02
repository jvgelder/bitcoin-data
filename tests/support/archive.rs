//! Synthetic archive publication without an index database.
use btc_data_archive::{
    bitmap::Spend, elias_delta::encode_spent_tids, model::StoredLightBlock,
    write_batch::ArchiveWriteBatch, Archive,
};

pub(crate) fn stage(
    archive: &Archive,
    block: &StoredLightBlock,
    spends: &[Spend],
) -> anyhow::Result<usize> {
    let mut block = block.clone();
    block.spent_tids = encode_spent_tids(
        spends
            .iter()
            .filter(|spend| !spend.script_path)
            .map(|spend| spend.tid),
    )?;
    block.script_spent_tids = encode_spent_tids(
        spends
            .iter()
            .filter(|spend| spend.script_path)
            .map(|spend| spend.tid),
    )?;
    let mut batch = ArchiveWriteBatch::new();
    let bytes = archive.stage_block(&block, &mut batch)?;
    batch.sync_all()?;
    Ok(bytes)
}

pub(crate) fn publish(
    archive: &Archive,
    block: &StoredLightBlock,
    previous_next_tid: u32,
    spends: &[Spend],
) -> anyhow::Result<()> {
    anyhow::ensure!(
        previous_next_tid == block.first_tid || previous_next_tid == 0,
        "noncontiguous test block"
    );
    archive.begin_recovery()?;
    stage(archive, block, spends)?;
    archive.finish_recovery()
}
