//! Compact in-memory spend status for the volatile indexer window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(transparent)]
pub struct OutputStatus(u32);

impl OutputStatus {
    pub const UNSPENT: Self = Self(u32::MAX);
    pub const MAX_SPENDING_HEIGHT: u32 = (u32::MAX >> 1) - 1;
    pub const fn spent(height: u32, key_path: bool) -> Self {
        assert!(
            height <= Self::MAX_SPENDING_HEIGHT,
            "spending height out of range"
        );
        Self((height << 1) | key_path as u32)
    }
    pub const fn is_unspent(self) -> bool {
        self.0 == u32::MAX
    }
    pub const fn spent_height(self) -> u32 {
        if self.is_unspent() {
            u32::MAX
        } else {
            self.0 >> 1
        }
    }
    pub const fn spent_via_key_path(self) -> bool {
        !self.is_unspent() && self.0 & 1 != 0
    }
    pub const fn is_script_path_spent(self) -> bool {
        !self.is_unspent() && !self.spent_via_key_path()
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn compact_status_preserves_height_and_path() {
        assert_eq!(std::mem::size_of::<OutputStatus>(), 4);
        assert!(OutputStatus::UNSPENT.is_unspent());
        assert!(!OutputStatus::UNSPENT.spent_via_key_path());
        assert!(!OutputStatus::UNSPENT.is_script_path_spent());
        for height in [0, 1, 900_000, OutputStatus::MAX_SPENDING_HEIGHT] {
            for key in [false, true] {
                let status = OutputStatus::spent(height, key);
                assert!(!status.is_unspent());
                assert_eq!(status.is_script_path_spent(), !key);
                assert_eq!(status.spent_height(), height);
                assert_eq!(status.spent_via_key_path(), key);
            }
        }
    }
}
