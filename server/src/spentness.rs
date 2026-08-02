//! Raw canonical tID bitmap pages; advisory, not spend proofs.
use anyhow::ensure;

pub const MAX_BITMAP_BYTES: usize = 4 * 1024 * 1024;

#[derive(Debug)]
pub struct BitmapStartOutsideRange;
impl std::fmt::Display for BitmapStartOutsideRange {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("start tID exceeds served output boundary")
    }
}
impl std::error::Error for BitmapStartOutsideRange {}

#[derive(Debug)]
pub struct BitmapPage {
    pub bits: Vec<u8>,
    pub count: u32,
    pub remaining: u32,
}
impl BitmapPage {
    pub(crate) fn new(
        start: u32,
        next: u32,
        max_bits: u32,
        mut bits: Vec<u8>,
    ) -> anyhow::Result<Self> {
        let available = next.checked_sub(start).ok_or(BitmapStartOutsideRange)?;
        let count = available.min(max_bits);
        ensure!(
            max_bits > 0 && max_bits % 8 == 0 && max_bits as usize <= MAX_BITMAP_BYTES * 8,
            "invalid bitmap page limit"
        );
        ensure!(
            bits.len() <= count.div_ceil(8) as usize,
            "bitmap exceeds page boundary"
        );
        bits.resize(count.div_ceil(8) as usize, 0);
        Ok(Self {
            bits,
            count,
            remaining: available - count,
        })
    }
    #[cfg(feature = "indexer")]
    pub(crate) fn mark_spent(&mut self, offset: u32) {
        debug_assert!(offset < self.count);
        self.bits[(offset / 8) as usize] |= 1 << (7 - offset % 8);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn raw_page_bounds_and_empty_terminal_page() {
        let page = BitmapPage::new(8, 19, 8, vec![0x80]).unwrap();
        assert_eq!((page.count, page.remaining, page.bits), (8, 3, vec![0x80]));
        let page = BitmapPage::new(19, 19, 8, Vec::new()).unwrap();
        assert_eq!((page.count, page.remaining, page.bits), (0, 0, vec![]));
        assert!(BitmapPage::new(20, 19, 8, Vec::new()).is_err());
    }

    #[cfg(feature = "indexer")]
    #[test]
    fn live_spends_extend_partial_committed_byte() {
        // Committed tIDs 0..5 with tID 1 spent; live tIDs 5..12.
        let mut page = BitmapPage::new(0, 12, 16, vec![0x40]).unwrap();
        for offset in [2, 5, 11] {
            page.mark_spent(offset);
        }
        assert_eq!(page.bits, vec![0x64, 0x10]);
        assert_eq!(page.count, 12);
    }
}
