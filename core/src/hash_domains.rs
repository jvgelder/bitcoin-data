use crate::tagged_hash::TaggedSha256;
use std::sync::OnceLock;

pub const OUTPOINT_INDEX_KEY_TAG: &str = "bitcoindata/outpoint-index-key/v1";
pub const REUSE_INDEX_KEY_TAG: &str = "bitcoindata/reuse-index-key/v1";
pub const TRUNCATED_OUTPUT_HASH_TAG: &str = "bitcoindata/light-truncated-output-hash/v1";
pub const MEMPOOL_OUTPUT_TAG: &str = "bitcoindata/mempool-output/v1";

pub fn outpoint_index_hasher() -> &'static TaggedSha256 {
    static HASHER: OnceLock<TaggedSha256> = OnceLock::new();
    HASHER.get_or_init(|| TaggedSha256::new(OUTPOINT_INDEX_KEY_TAG))
}

pub fn reuse_index_hasher() -> &'static TaggedSha256 {
    static HASHER: OnceLock<TaggedSha256> = OnceLock::new();
    HASHER.get_or_init(|| TaggedSha256::new(REUSE_INDEX_KEY_TAG))
}

pub fn truncated_output_hash_hasher() -> &'static TaggedSha256 {
    static HASHER: OnceLock<TaggedSha256> = OnceLock::new();
    HASHER.get_or_init(|| TaggedSha256::new(TRUNCATED_OUTPUT_HASH_TAG))
}

pub fn mempool_output_hasher() -> &'static TaggedSha256 {
    static HASHER: OnceLock<TaggedSha256> = OnceLock::new();
    HASHER.get_or_init(|| TaggedSha256::new(MEMPOOL_OUTPUT_TAG))
}

#[cfg(test)]
mod tests {
    use super::*;
    use bitcoin::hashes::{sha256, Hash};

    #[test]
    fn independent_full_digest_vectors_preserve_domain_salt_and_field_order() {
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("../../tests/fixtures/salted-hash-v1.json")).unwrap();
        for case in fixture["cases"].as_array().unwrap() {
            let hasher = match case["domain"].as_str().unwrap() {
                "outpoint" => outpoint_index_hasher(),
                "reuse" => reuse_index_hasher(),
                _ => panic!("unexpected fixture domain"),
            };
            let salt: [u8; 32] = hex::decode(case["salt"].as_str().unwrap())
                .unwrap()
                .try_into()
                .unwrap();
            let fields: Vec<Vec<u8>> = case["fields"]
                .as_array()
                .unwrap()
                .iter()
                .map(|field| hex::decode(field.as_str().unwrap()).unwrap())
                .collect();
            let slices: Vec<&[u8]> = fields.iter().map(Vec::as_slice).collect();
            let digest = hasher.with_prefix(&salt).digest_slices(&slices);
            assert_eq!(hex::encode(digest), case["digest"].as_str().unwrap());
            let hash = hasher.with_prefix(&salt).digest_16(&slices);
            assert_eq!(hex::encode(hash), case["key"].as_str().unwrap());
        }
    }

    #[test]
    fn tag_midstates_match_previously_pinned_tag_hashes() {
        // Former hard-coded SHA256(tag) constants; changing a tag breaks archives.
        for (tag, expected) in [
            (
                OUTPOINT_INDEX_KEY_TAG,
                "2b45d7c962de5a85a8002c9153583c2c8705857bf17f45ad922b83202b3f6c83",
            ),
            (
                REUSE_INDEX_KEY_TAG,
                "a08928996c9868bb01d20a86eecd4d33b505611c4e00ad73cf0e3ae5899d2b32",
            ),
        ] {
            let tag_hash = hex::decode(expected).unwrap();
            let reference =
                sha256::Hash::hash(&[tag_hash.as_slice(), tag_hash.as_slice(), b"x"].concat())
                    .to_byte_array();
            assert_eq!(TaggedSha256::new(tag).digest_32(b"x"), reference, "{tag}");
        }
    }

    #[test]
    fn domains_salts_order_and_empty_slices_have_explicit_semantics() {
        let salt = [42; 32];
        let a = [1; 32];
        let b = [2; 4];
        let h = outpoint_index_hasher();
        let expected = h.with_prefix(&salt).digest_slices(&[&a, &b]);
        assert_ne!(
            expected,
            reuse_index_hasher()
                .with_prefix(&salt)
                .digest_slices(&[&a, &b])
        );
        assert_ne!(expected, h.with_prefix(&[43; 32]).digest_slices(&[&a, &b]));
        assert_ne!(expected, h.with_prefix(&salt).digest_slices(&[&b, &a]));
        assert_eq!(
            expected,
            h.with_prefix(&salt).digest_slices(&[&[], &a, &[], &b])
        );
        assert_eq!(h.with_prefix(&salt).digest_slices(&[]), h.digest_32(salt));
        // Slice boundaries deliberately add no framing bytes.
        assert_eq!(
            expected,
            h.with_prefix(&salt)
                .digest_slices(&[&a[..17], &a[17..], &b])
        );
    }

    #[test]
    fn prepared_state_is_shared_but_each_digest_is_independent() {
        let expected = reuse_index_hasher()
            .with_prefix(&[1; 32])
            .digest_slices(&[&[2; 32]]);
        let prepared = reuse_index_hasher().with_prefix(&[1; 32]);
        std::thread::scope(|scope| {
            for _ in 0..8 {
                scope.spawn(|| {
                    assert!(std::ptr::eq(reuse_index_hasher(), reuse_index_hasher()));
                    for n in 0..64 {
                        let other = reuse_index_hasher().with_prefix(&[n; 32]);
                        assert_eq!(
                            other.digest_32([3; 32]),
                            reuse_index_hasher()
                                .with_prefix(&[n; 32])
                                .digest_slices(&[&[3; 32]])
                        );
                        let _ = prepared.digest_32([n; 32]);
                        assert_eq!(expected, prepared.digest_32([2; 32]));
                    }
                });
            }
        });
    }
}
