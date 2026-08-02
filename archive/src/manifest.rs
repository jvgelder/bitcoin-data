//! The single committed archive manifest format. No migration or fallback readers.
use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChainTip {
    pub height: u64,
    pub block_hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Manifest {
    pub network: String,
    pub start_height: u64,
    pub tip: Option<ChainTip>,
}

/// Read only a bounded, fully published archive manifest.
pub(crate) fn read_manifest(path: &Path, limit: usize) -> anyhow::Result<Manifest> {
    Ok(serde_json::from_slice(&crate::limits::read_bounded(
        path, limit,
    )?)?)
}

/// Atomically publish the exact current manifest representation.
pub(crate) fn write_manifest(path: &Path, manifest: &Manifest) -> anyhow::Result<()> {
    crate::write_atomic(path, "json.tmp", &serde_json::to_vec_pretty(manifest)?)
}

/// Identifies a complete, idle archive publication. Committed block contents
/// are immutable; only the manifest and recovery epoch can change.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Publication {
    pub manifest: Manifest,
    pub epoch: u64,
}
