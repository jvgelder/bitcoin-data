//! Recovery-epoch publication and inspection, owned by archive storage.
//! Odd epochs signal an interrupted recovery. The coordinator decides when
//! recovery starts and finishes; this module only persists its state.
use crate::{layout::ArchiveLayout, limits::read_optional, write_atomic};
use anyhow::{ensure, Context};

pub fn read_epoch(layout: &ArchiveLayout) -> anyhow::Result<u64> {
    let path = layout.recovery_epoch_path();
    let Some(bytes) = read_optional(&path, 8)? else {
        return Ok(0);
    };
    decode_epoch(&bytes)
}

/// Decode the full eight-byte big-endian recovery epoch. Reject malformed lengths.
fn decode_epoch(bytes: &[u8]) -> anyhow::Result<u64> {
    Ok(u64::from_be_bytes(btc_data_core::bytes::read_array(
        bytes,
        "recovery epoch",
    )?))
}

pub fn begin(layout: &ArchiveLayout) -> anyhow::Result<()> {
    change_epoch(layout, false)
}

pub fn finish(layout: &ArchiveLayout) -> anyhow::Result<()> {
    change_epoch(layout, true)
}

fn change_epoch(layout: &ArchiveLayout, expected_odd: bool) -> anyhow::Result<()> {
    let epoch = read_epoch(layout)?;
    if (epoch % 2 == 1) == expected_odd {
        let next = epoch.checked_add(1).context("recovery epoch overflow")?;
        write_atomic(
            &layout.recovery_epoch_path(),
            "epoch.tmp",
            &next.to_be_bytes(),
        )?;
    }
    Ok(())
}

/// Reject an odd recovery epoch without treating a missing epoch as corruption.
pub fn ensure_idle(epoch: u64) -> anyhow::Result<()> {
    ensure!(epoch % 2 == 0, "archive recovery in progress");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn epoch_round_trip_and_idempotent_transitions() {
        let dir = crate::test_support::TestDir::new("btc-archive-epoch");
        let root = dir.path();
        let layout = ArchiveLayout::new(root);
        assert_eq!(read_epoch(&layout).unwrap(), 0);
        begin(&layout).unwrap();
        begin(&layout).unwrap();
        assert_eq!(read_epoch(&layout).unwrap(), 1);
        assert!(ensure_idle(1).is_err());
        finish(&layout).unwrap();
        finish(&layout).unwrap();
        assert_eq!(read_epoch(&layout).unwrap(), 2);
        ensure_idle(2).unwrap();
    }

    #[test]
    fn decode_epoch_requires_exactly_eight_bytes() {
        assert_eq!(decode_epoch(&42u64.to_be_bytes()).unwrap(), 42);
        assert!(decode_epoch(&[0; 7]).is_err());
        assert!(decode_epoch(&[0; 9]).is_err());
    }

    #[test]
    fn invalid_epoch_is_rejected() {
        let dir = crate::test_support::TestDir::new("btc-bad-epoch");
        let root = dir.path();
        let layout = ArchiveLayout::new(root);

        std::fs::write(layout.recovery_epoch_path(), [1, 2, 3]).unwrap();
        assert!(read_epoch(&layout).is_err());
    }
}
