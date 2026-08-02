//! CLI-neutral block source construction shared by scanners and applications.
#[cfg(feature = "ipc")]
use crate::ipc::IpcSource;
use crate::source::BlockSource;
use crate::{esplora::EsploraSource, multi::MultiSource, rest::RestSource, rpc::RpcSource};
use std::path::PathBuf;
use std::sync::Arc;

#[derive(Clone, Debug, Default)]
pub struct SourceSpec {
    pub rpc_urls: Vec<String>,
    pub rpc_user: String,
    pub rpc_pass: String,
    pub rpc_cookie_file: Option<PathBuf>,
    pub rest_urls: Vec<String>,
    /// Optional REST undo limits (wire bytes, decoded bytes) used by the indexer.
    pub rest_undo_limits: Option<(usize, usize)>,
    pub esplora_urls: Vec<String>,
    pub esplora_min_gap_ms: u64,
    pub ipc_paths: Vec<String>,
    pub ipc_threads: usize,
}

pub fn build(spec: &SourceSpec) -> anyhow::Result<Arc<dyn BlockSource>> {
    let mut sources: Vec<Box<dyn BlockSource>> = Vec::new();
    for url in &spec.rpc_urls {
        sources.push(Box::new(RpcSource::new_auto_auth(
            url.clone(),
            spec.rpc_user.clone(),
            spec.rpc_pass.clone(),
            spec.rpc_cookie_file.clone(),
        )?));
    }
    for base in &spec.esplora_urls {
        sources.push(Box::new(EsploraSource::with_rate_limit(
            base.clone(),
            spec.esplora_min_gap_ms,
        )));
    }
    for base in &spec.rest_urls {
        let mut rest = RestSource::new(base.clone());
        if let Some((wire, owned)) = spec.rest_undo_limits {
            rest = rest.with_undo_limits(wire, owned)?;
        }
        sources.push(Box::new(rest));
    }
    #[cfg(feature = "ipc")]
    for path in &spec.ipc_paths {
        sources.push(Box::new(IpcSource::connect_with_threads(
            path.clone(),
            spec.ipc_threads,
        )?));
    }
    #[cfg(not(feature = "ipc"))]
    if !spec.ipc_paths.is_empty() {
        anyhow::bail!("--ipc requires building with --features ipc");
    }
    match sources.len() {
        0 => anyhow::bail!("supply at least one --rpc-url, --rest-url, --esplora, or --ipc source"),
        1 => Ok(Arc::from(sources.remove(0))),
        _ => Ok(Arc::new(MultiSource::new(sources))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn empty_source_spec_rejected() {
        assert!(build(&SourceSpec::default()).is_err());
    }
    #[test]
    fn configured_rest_source() {
        let spec = SourceSpec {
            rest_urls: vec!["http://localhost:8332".into()],
            ..Default::default()
        };
        assert_eq!(build(&spec).unwrap().name(), "http://localhost:8332");
    }
}
