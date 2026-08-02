//! Full output keys paired with the precomputed four-byte wire fingerprint.
use bitcoin::hashes::Hash;
use bitcoin::BlockHash;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OutputKey {
    hash: [u8; 4],
    original: [u8; 32],
}

impl OutputKey {
    pub fn new(block: BlockHash, original: [u8; 32]) -> Self {
        Self {
            hash: fingerprint(block, original),
            original,
        }
    }

    pub(crate) fn from_stored(hash: [u8; 4], original: [u8; 32]) -> Self {
        Self { hash, original }
    }

    pub fn fingerprint(self) -> [u8; 4] {
        self.hash
    }

    pub fn original(self) -> [u8; 32] {
        self.original
    }
}

pub fn fingerprint(block: BlockHash, key: [u8; 32]) -> [u8; 4] {
    let digest = btc_data_core::hash_domains::truncated_output_hash_hasher()
        .digest_16(&[block.as_byte_array(), &key]);
    [digest[0], digest[1], digest[2], digest[3]]
}

#[cfg(test)]
mod tests {
    #[test]
    fn output_key_has_no_variant_or_padding_overhead() {
        assert_eq!(std::mem::size_of::<super::OutputKey>(), 36);
    }
}
