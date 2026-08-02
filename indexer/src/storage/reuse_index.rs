//! Permanent first-seen reuse rows; server-local state, never a wire encoding.
use super::height24;
use super::salted_index::{validate_salt, SaltedKeyHasher};
use crate::p2tr_indexer::ReuseEntry;
use btc_data_core::hash_domains::reuse_index_hasher;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct ReuseHash {
    pub key: [u8; 16],
}

/// Batch-local state with the persisted salt absorbed once.
pub(crate) struct ReuseHasher(SaltedKeyHasher);
impl ReuseHasher {
    pub(crate) fn new(salt: [u8; 32]) -> Self {
        Self(SaltedKeyHasher::new(reuse_index_hasher(), salt))
    }
    pub(crate) fn hash(&self, xonly: [u8; 32]) -> ReuseHash {
        ReuseHash {
            key: self.0.hash(&[&xonly]),
        }
    }
}

/// The salt is written before the first row or tip; a populated index without it is corrupt.
pub(crate) fn validate_metadata(
    salt: Option<&[u8]>,
    has_rows: bool,
    has_tip: bool,
) -> anyhow::Result<Option<[u8; 32]>> {
    validate_salt("reuse", salt, has_rows, has_tip)
}

pub(crate) fn encode_row(entry: ReuseEntry) -> anyhow::Result<[u8; 3]> {
    height24::encode(u32::try_from(entry.first_seen)?)
}

pub(crate) fn read_row(row: &[u8]) -> anyhow::Result<ReuseEntry> {
    anyhow::ensure!(
        row.len() == 3,
        "invalid reuse row length; rebuild the index"
    );
    Ok(ReuseEntry {
        first_seen: u64::from(height24::decode(row)?),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn independent_corpus_preserves_persisted_lookup_bytes() {
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("../../../tests/fixtures/salted-hash-v1.json"))
                .unwrap();
        for case in fixture["cases"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|c| c["domain"] == "reuse")
        {
            let salt = hex::decode(case["salt"].as_str().unwrap())
                .unwrap()
                .try_into()
                .unwrap();
            let xonly = hex::decode(case["fields"][0].as_str().unwrap())
                .unwrap()
                .try_into()
                .unwrap();
            let hash = ReuseHasher::new(salt).hash(xonly);
            assert_eq!(hex::encode(hash.key), case["key"].as_str().unwrap());
            let row = encode_row(ReuseEntry::at(1008)).unwrap();
            assert_eq!(hex::encode(row), case["row"].as_str().unwrap());
            assert_eq!(read_row(&row).unwrap(), ReuseEntry::at(1008));
        }
    }

    #[test]
    fn rows_reject_invalid_lengths_and_height_overflow() {
        for height in [0, 1008, u64::from(height24::MAX_HEIGHT)] {
            let row = encode_row(ReuseEntry::at(height)).unwrap();
            assert_eq!(read_row(&row).unwrap(), ReuseEntry::at(height));
            assert!(read_row(&row[..2]).is_err());
            assert!(read_row(&[0; 11]).is_err());
        }
        assert!(encode_row(ReuseEntry::at(u64::from(height24::MAX_HEIGHT) + 1)).is_err());
    }
    #[test]
    fn salt_and_key_separate_identity() {
        let hash = ReuseHasher::new([1; 32]).hash([2; 32]);
        assert_eq!(hash, ReuseHasher::new([1; 32]).hash([2; 32]));
        assert_ne!(hash, ReuseHasher::new([3; 32]).hash([2; 32]));
        assert_ne!(hash, ReuseHasher::new([1; 32]).hash([3; 32]));
    }
    #[test]
    fn missing_or_malformed_salt_fails_closed() {
        assert_eq!(validate_metadata(None, false, false).unwrap(), None);
        assert!(validate_metadata(None, true, false).is_err());
        assert!(validate_metadata(None, false, true).is_err());
        assert!(validate_metadata(Some(&[1; 31]), false, false).is_err());
        assert_eq!(
            validate_metadata(Some(&[1; 32]), true, true).unwrap(),
            Some([1; 32])
        );
    }
}
