//! Cross-module pipeline regressions and shared test fixtures.
use super::bootstrap::check_bootstrap;
use super::decode::{decode_block_frame, validate_decoded_chunk};
use super::lookups::{collect_spend_outpoints, lookup_chunk_inputs};
use super::prefetch::fetch_and_decode_chunk;
use super::recovery::recover_to_source;
use super::*;
use crate::config::{IndexerConfig, SourceBundle};
use crate::p2tr_indexer::{
    AppliedBlock, BlockScanInput, ChunkLookups, TxInputScan, TxOutputScan, TxScanInput,
};
use crate::pipeline_limits::MIB;
use crate::storage::rocks_policy::RocksMemoryConfig;
use crate::tip_buffer::{estimate, BufferLimits, RamLookup, TipBuffer};
use bitcoin::hashes::Hash;
use bitcoin::OutPoint;
use btc_data_sources::block::BlockSpentTxOuts;

pub(super) mod fixtures;
use fixtures::*;
mod bootstrap;
mod commit;
mod memory;
mod recovery;
mod run;
mod workload;

fn stage_archive_for_test(archive: &Archive, blocks: &[AppliedBlock]) {
    let mut batch = btc_data_archive::write_batch::ArchiveWriteBatch::new();
    for block in blocks {
        archive
            .stage_block(&block.storage_block, &mut batch)
            .unwrap();
    }
    batch.sync_all().unwrap();
}
