//! Shared salted-key construction and metadata checks; domains remain distinct.
use btc_data_core::bytes::read_array;
use btc_data_core::tagged_hash::TaggedSha256;

pub(crate) struct SaltedKeyHasher(TaggedSha256);

impl SaltedKeyHasher {
    pub(crate) fn new(domain: &TaggedSha256, salt: [u8; 32]) -> Self {
        Self(domain.with_prefix(&salt))
    }

    pub(crate) fn hash(&self, slices: &[&[u8]]) -> [u8; 16] {
        self.0.digest_16(slices)
    }
}

pub(crate) fn validate_salt(
    label: &str,
    salt: Option<&[u8]>,
    has_rows: bool,
    has_tip: bool,
) -> anyhow::Result<Option<[u8; 32]>> {
    match salt {
        None => {
            anyhow::ensure!(
                !has_rows && !has_tip,
                "{label} index has rows but no hash salt; rebuild the index"
            );
            Ok(None)
        }
        Some(salt) => Ok(Some(read_array(salt, &format!("{label} hash salt"))?)),
    }
}
