//! Logical pipeline admission limits; allocator, engine and transport RSS are separate.
use crate::p2tr_indexer::{AppliedBlock, BlockScanInput};
use crate::tip_buffer::estimate;

pub const MIB: usize = 1024 * 1024;
pub const MAX_RAW_BYTES: usize = 4_000_000;
/// Raw response capacity, including source-side growth slack.
pub const RAW_SOURCE_RESERVE: usize = 8 * MIB;
#[derive(Debug, Clone, Copy)]
pub struct PipelineLimits {
    pub working_bytes: usize,
    pub items: usize,
    pub lookup_batch_items: usize,
    pub batch_bytes: usize,
    pub undo_wire_bytes: usize,
    pub undo_owned_bytes: usize,
}
impl Default for PipelineLimits {
    fn default() -> Self {
        Self {
            working_bytes: 512 * MIB,
            items: 1_000_000,
            lookup_batch_items: 4096,
            batch_bytes: 64 * MIB,
            undo_wire_bytes: 32 * MIB,
            undo_owned_bytes: 64 * MIB,
        }
    }
}
impl PipelineLimits {
    #[cfg(test)]
    pub(crate) fn low_memory() -> Self {
        Self {
            working_bytes: 384 * MIB,
            items: 250_000,
            lookup_batch_items: 1024,
            batch_bytes: 16 * MIB,
            ..Self::default()
        }
    }
    pub fn validate(self) -> anyhow::Result<Self> {
        anyhow::ensure!(
            (320 * MIB..=32 * 1024 * MIB).contains(&self.working_bytes),
            "pipeline bytes must be 320 MiB..32 GiB"
        );
        anyhow::ensure!(
            (1..=1_000_000).contains(&self.items),
            "pipeline items must be 1..1000000"
        );
        anyhow::ensure!(
            (1..=65536).contains(&self.lookup_batch_items) && self.lookup_batch_items <= self.items,
            "invalid lookup batch limit"
        );
        anyhow::ensure!(
            (1..=128 * MIB).contains(&self.batch_bytes),
            "invalid batch byte limit"
        );
        anyhow::ensure!(
            (1..=256 * MIB).contains(&self.undo_wire_bytes)
                && (1..=512 * MIB).contains(&self.undo_owned_bytes),
            "invalid undo byte limit"
        );
        anyhow::ensure!(
            self.source_reserve()? <= self.working_bytes,
            "undo reservations exceed pipeline budget"
        );
        self.admit_decode(0, MAX_RAW_BYTES, self.undo_owned_bytes)?;
        Ok(self)
    }
    pub fn source_reserve(self) -> anyhow::Result<usize> {
        self.undo_wire_bytes
            .checked_mul(3)
            .and_then(|n| n.checked_add(self.undo_owned_bytes))
            .and_then(|n| n.checked_add(RAW_SOURCE_RESERVE))
            .ok_or_else(|| anyhow::anyhow!("source reserve overflow"))
    }
    pub fn decode_reservation(self, raw: usize, undo: usize) -> anyhow::Result<usize> {
        anyhow::ensure!(raw <= MAX_RAW_BYTES, "oversized raw block");
        raw.checked_mul(64)
            .and_then(|n| n.checked_add(undo))
            .ok_or_else(|| anyhow::anyhow!("decode reservation overflow"))
    }
    /// Compact scan items cost at most raw/4: P2TR outputs need 43 wire bytes
    /// for eight charged items, inputs need at least 41 for four, and a tx
    /// needs at least ten for its one item. Cap at the single-worker item
    /// budget; oversized estimates run alone and still undergo exact admission.
    pub fn decode_item_reservation(self, raw: usize) -> usize {
        raw.div_ceil(4).max(1).min(self.items)
    }
    pub fn admit_decode(self, retained: usize, raw: usize, undo: usize) -> anyhow::Result<usize> {
        let reservation = self.decode_reservation(raw, undo)?;
        anyhow::ensure!(
            retained
                .checked_add(reservation)
                .is_some_and(|n| n <= self.working_bytes),
            "decode reservation exceeds pipeline budget"
        );
        Ok(reservation)
    }
    pub fn charge(self, blocks: &[BlockScanInput]) -> anyhow::Result<(usize, usize)> {
        let (bytes, items) = estimate(blocks)?;
        anyhow::ensure!(
            bytes <= self.working_bytes && items <= self.items,
            "decoded pipeline budget exceeded"
        );
        Ok((bytes, items))
    }
    pub fn estimated_commit_rows(self, blocks: &[AppliedBlock]) -> anyhow::Result<usize> {
        let mut total = 2usize;
        for b in blocks {
            for n in [
                b.created_utxos.len(),
                b.spent_utxos.len(),
                b.reuse_updates.len(),
            ] {
                total = total
                    .checked_add(n)
                    .ok_or_else(|| anyhow::anyhow!("commit row overflow"))?;
            }
        }
        Ok(total)
    }
    pub fn admit_query(self, n: usize) -> anyhow::Result<()> {
        anyhow::ensure!(
            n <= self.items && n.checked_mul(512).is_some_and(|v| v <= self.working_bytes),
            "lookup query exceeds byte/item budget"
        );
        Ok(())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn profiles_and_undo_reservations() {
        assert!(PipelineLimits::default().validate().is_ok());
        assert!(PipelineLimits::low_memory().validate().is_ok());
        let mut l = PipelineLimits::low_memory();
        l.undo_wire_bytes = 240 * MIB;
        l.undo_owned_bytes = 256 * MIB;
        assert!(l.validate().is_err());
        l.working_bytes = 1024 * MIB;
        assert!(l.validate().is_ok());
        l.lookup_batch_items = l.items + 1;
        assert!(l.validate().is_err());
    }
    #[test]
    fn checked_admission() {
        let l = PipelineLimits::default();
        assert!(l.admit_decode(usize::MAX, 1, 0).is_err());
        assert!(l.admit_decode(0, MAX_RAW_BYTES + 1, 0).is_err());
        let maximum = l
            .decode_reservation(MAX_RAW_BYTES, l.undo_owned_bytes)
            .unwrap();
        assert!(l
            .admit_decode(maximum, MAX_RAW_BYTES, l.undo_owned_bytes)
            .is_err());
        assert!(l.decode_reservation(1, usize::MAX).is_err());
        let small = l.decode_reservation(1000, 1000).unwrap();
        assert!(l.admit_decode(small, 1000, 1000).is_ok());
        assert!(l.admit_query(l.items + 1).is_err());
        assert!(l.admit_query(1).is_ok());
    }
}
