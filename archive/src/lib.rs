//! RocksDB-independent archive I/O primitives and global spentness bitmaps.
pub mod bitmap;
pub mod elias_delta;
pub mod encoding;
pub mod model;
mod stored_light_capnp {
    include!(concat!(env!("OUT_DIR"), "/stored_light_capnp.rs"));
}
mod layout;
pub mod limits;
pub mod manifest;
mod recovery;
mod store;
pub use store::{Archive, SpentnessSnapshot};
pub mod write_batch;

#[cfg(test)]
#[path = "../../tests/support/test_dir.rs"]
mod test_support;

use std::{fs, io::Write, path::Path};

/// Make a directory entry durable on Unix after publishing or removing a file.
pub(crate) fn sync_dir(path: &Path) -> anyhow::Result<()> {
    #[cfg(unix)]
    fs::File::open(path)?.sync_all()?;
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

/// Atomically replace mutable archive metadata. Block files use exclusive creation.
pub(crate) fn write_atomic(
    path: &Path,
    temporary_extension: &str,
    bytes: &[u8],
) -> anyhow::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let temporary = path.with_extension(temporary_extension);
    let mut file = fs::File::create(&temporary)?;
    file.write_all(bytes)?;
    if let Ok(metadata) = fs::metadata(path) {
        fs::set_permissions(&temporary, metadata.permissions())?;
    }
    file.sync_all()?;
    drop(file);
    fs::rename(&temporary, path)?;
    if let Some(parent) = path.parent() {
        sync_dir(parent)?;
    }
    Ok(())
}

#[cfg(test)]
mod io_tests {
    use super::*;
    use crate::test_support::TestDir;

    #[test]
    fn atomic_replace_preserves_latest_bytes() {
        let root = TestDir::new("atomic-io");
        let file = root.path().join("archive").join("manifest.json");
        write_atomic(&file, "tmp", b"original").unwrap();
        write_atomic(&file, "tmp", b"replacement").unwrap();
        assert_eq!(limits::read_bounded(&file, 11).unwrap(), b"replacement");
        assert!(!file.with_extension("tmp").exists());
    }
}

#[cfg(test)]
#[path = "../../tests/support/tweak.rs"]
mod test_tweak;
