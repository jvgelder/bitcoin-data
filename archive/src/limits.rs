//! Bounds are operational ceilings, not a process RSS guarantee.
use std::fs::File;
use std::io::{Read, Result};
use std::path::Path;

#[derive(Debug, Clone, Copy)]
pub struct ArchiveReadLimits {
    pub block_bytes: usize,
    pub unpacked_bytes: usize,
    pub manifest_bytes: usize,
    pub record_items: usize,
    pub workers: usize,
}
impl Default for ArchiveReadLimits {
    fn default() -> Self {
        Self {
            block_bytes: 16 * 1024 * 1024,
            unpacked_bytes: 32 * 1024 * 1024,
            manifest_bytes: 64 * 1024,
            record_items: 1_000_000,
            workers: 4,
        }
    }
}
fn worker_max() -> usize {
    std::thread::available_parallelism().map_or(32, |n| n.get().max(32))
}
impl ArchiveReadLimits {
    pub fn validate(self) -> anyhow::Result<Self> {
        anyhow::ensure!(
            (1..=64 * 1024 * 1024).contains(&self.block_bytes),
            "archive block bytes must be 1..64 MiB"
        );
        anyhow::ensure!(
            (8..=64 * 1024 * 1024).contains(&self.unpacked_bytes),
            "archive unpacked bytes must be 8..64 MiB"
        );
        anyhow::ensure!(
            (1..=64 * 1024).contains(&self.manifest_bytes),
            "manifest bytes must be 1..64 KiB"
        );
        anyhow::ensure!(
            (1..=1_000_000).contains(&self.record_items),
            "archive items must be 1..1000000"
        );
        anyhow::ensure!(
            (1..=worker_max()).contains(&self.workers),
            "archive workers must be positive and no greater than the CPU worker ceiling"
        );
        Ok(self)
    }
}
fn invalid(message: &str) -> std::io::Error {
    std::io::Error::new(std::io::ErrorKind::InvalidData, message)
}
fn checked_file(path: &Path, limit: usize) -> Result<(File, usize)> {
    let file = File::open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(invalid("archive path is not a regular file"));
    }
    let len = usize::try_from(meta.len()).map_err(|_| invalid("archive length overflow"))?;
    if len > limit {
        return Err(invalid("archive file exceeds byte limit"));
    }
    Ok((file, len))
}
/// Open one inode and validate its size before reserving. Replacement leaves this
/// reader on the complete old inode; truncation/growth is an error.
pub(crate) fn read_bounded(path: &Path, limit: usize) -> Result<Vec<u8>> {
    let (mut file, len) = checked_file(path, limit)?;
    let mut bytes = Vec::new();
    bytes
        .try_reserve_exact(len)
        .map_err(std::io::Error::other)?;
    bytes.resize(len, 0);
    file.read_exact(&mut bytes)?;
    let mut extra = [0u8; 1];
    if file.read(&mut extra)? != 0 {
        return Err(invalid("archive file grew during read"));
    }
    Ok(bytes)
}
/// Read a bounded file, returning `None` only when it does not exist.
/// All other errors (including invalid size and permissions) remain errors.
pub(crate) fn read_optional(path: &Path, limit: usize) -> Result<Option<Vec<u8>>> {
    match read_bounded(path, limit) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sparse_oversize_is_rejected_before_reserving_and_exact_limit_works() {
        let dir = crate::test_support::TestDir::new("archive-limits");
        let p = dir.path().join("file");
        let f = File::create(&p).unwrap();
        f.set_len(1024 * 1024 * 1024).unwrap();
        assert!(read_bounded(&p, 1024).is_err());
        drop(f);
        std::fs::write(&p, b"exact").unwrap();
        assert_eq!(read_bounded(&p, 5).unwrap(), b"exact");
        assert!(read_bounded(&p, 4).is_err());
        assert_eq!(read_optional(&p, 5).unwrap(), Some(b"exact".to_vec()));
        assert!(read_optional(&p, 4).is_err());
        std::fs::remove_file(&p).unwrap();
        assert_eq!(read_optional(&p, 5).unwrap(), None);
    }
}
