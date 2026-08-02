//! Transport-independent mempool scan snapshot and its selected transactions.
use btc_data_core::types::TxTweak;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MempoolOutput {
    pub vout: u32,
    pub value_sat: u64,
    pub fingerprint: [u8; 16],
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MempoolScanGroup {
    pub scan_point: TxTweak,
    pub outputs: Vec<MempoolOutput>,
}
