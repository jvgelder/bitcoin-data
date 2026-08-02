//! Immutable block creation with one durability barrier per committed block batch.
//!
//! Call `sync_all` before committing the corresponding RocksDB batch. The
//! manifest is published separately, after RocksDB's durable commit. An
//! interrupted batch is recovered using the durable index tip and publication epoch.

use crate::sync_dir;
use anyhow::Context;
use std::{
    collections::BTreeSet,
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
};

/// Tracks touched files and directories until the batch durability barrier.
#[derive(Default)]
pub struct ArchiveWriteBatch {
    files: Vec<PathBuf>,
    directories: BTreeSet<PathBuf>,
}

impl ArchiveWriteBatch {
    pub fn new() -> Self {
        Self::default()
    }

    /// Create a new, unpublished block at its final path. Never overwrite an
    /// existing file, even within the same batch. A failed write leaves a file
    /// above the durable tip for dirty-commit recovery to remove.
    pub(crate) fn create_block(&mut self, path: &Path, bytes: &[u8]) -> anyhow::Result<()> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(path)
            .with_context(|| format!("creating immutable block {}", path.display()))?;
        file.write_all(bytes)
            .with_context(|| format!("writing immutable block {}", path.display()))?;
        self.files.push(path.to_owned());
        if let Some(parent) = path.parent() {
            self.track_directory(parent);
        }
        Ok(())
    }

    fn track_directory(&mut self, path: &Path) {
        self.directories.insert(path.to_owned());
        if let Some(parent) = path.parent() {
            self.directories.insert(parent.to_owned());
        }
    }

    /// Make all new file contents durable, followed by their directory entries.
    /// Return the number of actual file and directory fsync calls.
    pub fn sync_all(self) -> anyhow::Result<(usize, usize)> {
        self.sync_all_with_workers(1)
    }

    pub fn sync_all_with_workers(self, workers: usize) -> anyhow::Result<(usize, usize)> {
        anyhow::ensure!(workers > 0, "file sync workers must be positive");
        let file_count = self.files.len();
        let directory_count = self.directories.len();
        let workers = workers.min(file_count.max(1));
        tracing::debug_span!(target: "btc_data_profile", "sync_files", file_count, workers)
            .in_scope(|| {
                if workers == 1 {
                    return self.files.iter().try_for_each(|path| sync_file(path));
                }
                std::thread::scope(|scope| {
                    let mut handles = Vec::new();
                    for paths in self.files.chunks(file_count.div_ceil(workers)) {
                        handles.push(
                            scope.spawn(move || paths.iter().try_for_each(|path| sync_file(path))),
                        );
                    }
                    let mut result = Ok(());
                    for handle in handles {
                        let next = handle
                            .join()
                            .map_err(|_| anyhow::anyhow!("archive sync worker panicked"))
                            .and_then(|value| value);
                        if result.is_ok() {
                            result = next;
                        }
                    }
                    result
                })
            })?;
        // Parent directories are synchronized only after every file is durable.
        tracing::debug_span!(target: "btc_data_profile", "sync_directories", directory_count)
            .in_scope(|| {
                for directory in &self.directories {
                    sync_dir(directory).with_context(|| {
                        format!("syncing archive directory {}", directory.display())
                    })?;
                }
                Ok::<_, anyhow::Error>(())
            })?;
        Ok((file_count, directory_count))
    }
}

fn sync_file(path: &Path) -> anyhow::Result<()> {
    OpenOptions::new()
        .read(true)
        .open(path)
        .with_context(|| format!("opening archive batch file {}", path.display()))?
        .sync_all()
        .with_context(|| format!("syncing archive batch file {}", path.display()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::TestDir;
    #[test]
    fn create_multiple_files_with_one_directory_barrier() {
        let root = TestDir::new("batch");
        let mut batch = ArchiveWriteBatch::new();
        let first = root.path().join("blocks/1.capnp");
        let second = root.path().join("blocks/2.capnp");
        batch.create_block(&first, b"first").unwrap();
        batch.create_block(&second, b"second").unwrap();
        assert_eq!(batch.sync_all_with_workers(4).unwrap(), (2, 2));
        assert_eq!(fs::read_dir(root.path().join("blocks")).unwrap().count(), 2);
        assert_eq!(std::fs::read(first).unwrap(), b"first");
        assert_eq!(std::fs::read(second).unwrap(), b"second");
    }
    #[test]
    fn parallel_sync_fails_if_any_file_is_missing() {
        let root = TestDir::new("batch-sync-error");
        let mut batch = ArchiveWriteBatch::new();
        for id in 0..8 {
            batch
                .create_block(&root.path().join(format!("blocks/{id}.capnp")), b"test")
                .unwrap();
        }
        fs::remove_file(root.path().join("blocks/5.capnp")).unwrap();
        assert!(batch.sync_all_with_workers(4).is_err());
    }
    #[test]
    fn block_files_are_bounded_and_never_overwritten() {
        let root = TestDir::new("block-file");
        let layout = crate::layout::ArchiveLayout::new(root.path());
        let path = layout.block_path(42);
        let mut batch = ArchiveWriteBatch::new();
        batch.create_block(&path, b"first").unwrap();
        assert_eq!(crate::limits::read_bounded(&path, 5).unwrap(), b"first");
        assert!(crate::limits::read_bounded(&path, 4).is_err());
        let error = batch.create_block(&path, b"second").unwrap_err();
        assert_eq!(
            error.downcast_ref::<std::io::Error>().unwrap().kind(),
            std::io::ErrorKind::AlreadyExists
        );
        assert_eq!(batch.sync_all().unwrap(), (1, 2));
        let mut next_batch = ArchiveWriteBatch::new();
        assert!(next_batch.create_block(&path, b"second").is_err());
        assert_eq!(next_batch.sync_all().unwrap(), (0, 0));
        assert_eq!(crate::limits::read_bounded(&path, 5).unwrap(), b"first");
        assert_eq!(std::fs::read_dir(layout.blocks_dir()).unwrap().count(), 1);
    }
}
