//! Repair an interrupted publication, never roll back finalized chain history.
use super::*;

impl RocksIndexStore {
    /// Return whether an interrupted commit was discarded. A clean database
    /// needs no tip lookup or archive filesystem operations.
    pub fn discard_uncommitted(&self, archive: &Archive) -> anyhow::Result<bool> {
        if !self.is_dirty()? {
            return Ok(false);
        }
        let tip = self.tip()?.map(|tip| tip.height);
        archive.begin_recovery()?;
        archive.remove_files_above(tip)?;
        let mut batch = WriteBatch::default();
        batch.delete(KEY_DIRTY);
        self.write_synced(batch)?;
        Ok(true)
    }
}
