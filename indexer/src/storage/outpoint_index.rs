//! Server-local compact outpoint keys. This is not a wire encoding.
use super::salted_index::{validate_salt, SaltedKeyHasher};
use crate::p2tr_indexer::SpendLookup;
use bitcoin::hashes::Hash;
use bitcoin::OutPoint;
use btc_data_core::bytes::read_array;
use btc_data_core::hash_domains::outpoint_index_hasher;

const OUTPOINT_VALUE_LEN: usize = 4;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct OutpointHash {
    pub key: [u8; 16],
}

/// Batch-local state with the persisted salt absorbed once.
pub(crate) struct OutpointHasher(SaltedKeyHasher);
impl OutpointHasher {
    pub(crate) fn new(salt: [u8; 32]) -> Self {
        Self(SaltedKeyHasher::new(outpoint_index_hasher(), salt))
    }
    pub(crate) fn hash(&self, outpoint: OutPoint) -> OutpointHash {
        // Internal txid byte order and fixed-width big-endian vout are persisted semantics.
        let vout = outpoint.vout.to_be_bytes();
        OutpointHash {
            key: self.0.hash(&[outpoint.txid.as_byte_array(), &vout]),
        }
    }
}

/// The salt is written before the first row or tip; a populated index without it is corrupt.
pub(crate) fn validate_metadata(
    salt: Option<&[u8]>,
    has_rows: bool,
    has_tip: bool,
) -> anyhow::Result<Option<[u8; 32]>> {
    validate_salt("outpoint", salt, has_rows, has_tip)
}

/// The canonical tID is the only persisted value. Eligibility is represented
/// by the column family, not a byte or a second copy of the row.
pub(crate) fn encode_spend_lookup(spend: SpendLookup) -> [u8; OUTPOINT_VALUE_LEN] {
    spend.tid.to_be_bytes()
}

pub(crate) fn read_spend_lookup(bytes: &[u8], eligible: bool) -> anyhow::Result<SpendLookup> {
    Ok(SpendLookup {
        tid: u32::from_be_bytes(read_array(bytes, "outpoint tID")?),
        eligible,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn outpoint(vout: u32) -> OutPoint {
        OutPoint {
            txid: bitcoin::Txid::from_byte_array([7; 32]),
            vout,
        }
    }
    fn spend() -> SpendLookup {
        SpendLookup {
            tid: 42,
            eligible: true,
        }
    }

    #[test]
    fn independent_corpus_preserves_persisted_lookup_bytes() {
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("../../../tests/fixtures/salted-hash-v1.json"))
                .unwrap();
        for case in fixture["cases"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|c| c["domain"] == "outpoint")
        {
            let salt = hex::decode(case["salt"].as_str().unwrap())
                .unwrap()
                .try_into()
                .unwrap();
            let txid: [u8; 32] = hex::decode(case["fields"][0].as_str().unwrap())
                .unwrap()
                .try_into()
                .unwrap();
            let vout = u32::from_be_bytes(
                hex::decode(case["fields"][1].as_str().unwrap())
                    .unwrap()
                    .try_into()
                    .unwrap(),
            );
            let hash = OutpointHasher::new(salt).hash(OutPoint {
                txid: bitcoin::Txid::from_byte_array(txid),
                vout,
            });
            assert_eq!(hex::encode(hash.key), case["key"].as_str().unwrap());
            let row = encode_spend_lookup(spend());
            assert_eq!(hex::encode(row), case["row"].as_str().unwrap());
            assert_eq!(read_spend_lookup(&row, true).unwrap(), spend());
        }
    }

    #[test]
    fn independently_generated_fixture_fixes_hash_order_and_tag() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../../tests/fixtures/outpoint-index-v1.json"
        ))
        .unwrap();
        let salt: [u8; 32] = hex::decode(fixture["salt"].as_str().unwrap())
            .unwrap()
            .try_into()
            .unwrap();
        let txid: [u8; 32] = hex::decode(fixture["txid_internal_bytes"].as_str().unwrap())
            .unwrap()
            .try_into()
            .unwrap();
        let hash = OutpointHasher::new(salt).hash(OutPoint {
            txid: bitcoin::Txid::from_byte_array(txid),
            vout: fixture["vout"].as_u64().unwrap() as u32,
        });
        assert_eq!(hex::encode(hash.key), fixture["key_hex"].as_str().unwrap());
    }

    #[test]
    fn salts_txids_and_all_vout_bytes_change_the_key() {
        let base = OutpointHasher::new([1; 32]).hash(outpoint(1));
        assert_eq!(base, OutpointHasher::new([1; 32]).hash(outpoint(1)));
        assert_ne!(base, OutpointHasher::new([2; 32]).hash(outpoint(1)));
        assert_ne!(
            base,
            OutpointHasher::new([1; 32]).hash(OutPoint {
                txid: bitcoin::Txid::from_byte_array([8; 32]),
                vout: 1
            })
        );
        for vout in [0, 2, 257, 65537, 16777217, u32::MAX] {
            assert_ne!(base, OutpointHasher::new([1; 32]).hash(outpoint(vout)));
        }
    }

    #[test]
    fn checked_rows_roundtrip_both_eligible_and_ineligible_outputs() {
        for expected in [
            spend(),
            SpendLookup {
                eligible: false,

                ..spend()
            },
        ] {
            let bytes = encode_spend_lookup(expected);
            assert_eq!(bytes.len(), 4);
            assert_eq!(
                read_spend_lookup(&bytes, expected.eligible).unwrap(),
                expected
            );
        }
        assert_eq!(OutpointHasher::new([1; 32]).hash(outpoint(1)).key.len(), 16);
    }

    #[test]
    fn corrupt_rows_fail_closed() {
        for len in [0, 1, 2, 3, 5, 8, 9, 20] {
            assert!(read_spend_lookup(&vec![0; len], true).is_err());
        }
        let row = encode_spend_lookup(spend());
        assert_eq!(read_spend_lookup(&row, true).unwrap(), spend());
    }

    #[test]
    fn populated_index_without_salt_fails_closed() {
        assert_eq!(validate_metadata(None, false, false).unwrap(), None);
        assert_eq!(
            validate_metadata(Some(&[3; 32]), true, true).unwrap(),
            Some([3; 32])
        );
        for (rows, tip) in [(true, false), (false, true), (true, true)] {
            assert!(validate_metadata(None, rows, tip).is_err());
        }
        assert!(validate_metadata(Some(&[3; 31]), false, false).is_err());
    }
    #[test]
    fn full_tid_range_roundtrips() {
        for tid in [0, u32::MAX] {
            for eligible in [false, true] {
                let expected = SpendLookup { tid, eligible };
                assert_eq!(
                    read_spend_lookup(&encode_spend_lookup(expected), eligible).unwrap(),
                    expected
                );
            }
        }
    }
}
