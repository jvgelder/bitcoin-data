//! Inspect a committed archive block and its spentness bitmaps without server/indexer dependencies.
use btc_data_archive::Archive;

fn main() -> anyhow::Result<()> {
    let mut arguments = std::env::args().skip(1);
    let archive_directory = arguments
        .next()
        .ok_or_else(|| anyhow::anyhow!("usage: read_block <archive-directory> <height>"))?;
    let height: u64 = arguments
        .next()
        .ok_or_else(|| anyhow::anyhow!("missing block height"))?
        .parse()?;
    anyhow::ensure!(
        arguments.next().is_none(),
        "unexpected additional arguments"
    );
    let archive = Archive::new(archive_directory);
    let manifest = archive.read_manifest()?;
    let tip = manifest
        .tip
        .ok_or_else(|| anyhow::anyhow!("archive has no tip"))?
        .height;
    let block = archive.read_block(height)?;
    let statuses = archive.read_snapshot_states(&block, tip, tip)?;
    println!(
        "block {} has {} outputs (committed tip {})",
        block.height,
        block.outputs.len(),
        tip
    );
    println!("committed statuses: {statuses:?}");
    Ok(())
}
