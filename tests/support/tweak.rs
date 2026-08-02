//! Deterministic synthetic compressed tweak bytes for codec and indexing tests.
use btc_data_core::types::TxTweak;

pub(crate) fn tweak(byte: u8) -> TxTweak {
    let mut bytes = [byte; 33];
    bytes[0] = 0x02;
    bytes.into()
}
