//! Public confirmed light-block response model.

use bitcoin::BlockHash;
use btc_data_core::types::TxTweak;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TweakBucket {
    pub output_count: u16,
    pub tweaks: Vec<TxTweak>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LightBlock {
    pub height: u64,
    pub block_hash: BlockHash,
    pub previous_block_hash: BlockHash,
    pub first_tid: u32,
    pub p2tr_output_count: u32,
    pub tweak_buckets: Vec<TweakBucket>,
    pub truncated_output_hashes: Vec<u8>,
    pub full_output_keys: Vec<u8>,
    /// Canonical count-prefixed stream; empty when omitted or no spends.
    pub spent_tids: Box<[u8]>,
}
