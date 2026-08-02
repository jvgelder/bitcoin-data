//! File-system layout shared by archive readers and confirmed index writers.
use std::path::{Path, PathBuf};

#[derive(Debug, Clone)]
pub struct ArchiveLayout {
    root: PathBuf,
}

impl ArchiveLayout {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn blocks_dir(&self) -> PathBuf {
        self.root.join("blocks")
    }

    pub fn manifest_path(&self) -> PathBuf {
        self.root.join("manifest.json")
    }

    pub fn recovery_epoch_path(&self) -> PathBuf {
        self.root.join("recovery.epoch")
    }

    pub fn block_path(&self, height: u64) -> PathBuf {
        self.blocks_dir().join(format!("{height:010}.capnp"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn layout_names_are_stable() {
        let layout = ArchiveLayout::new("archive");
        assert_eq!(
            layout.block_path(12),
            PathBuf::from("archive/blocks/0000000012.capnp")
        );
        assert_eq!(
            layout.manifest_path(),
            PathBuf::from("archive/manifest.json")
        );
    }
}
