//! Shared pure Bitcoin transaction processing and BIP352 scan-point derivation.

pub mod sp_tweak;

pub mod script_classify;

/// Shared Taproot witness classification and inscription detection.
pub mod taproot;
