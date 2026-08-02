//! Domain-separated (BIP340-style) SHA256 with reusable prepared midstates.
//!
//! Hashing is rust-bitcoin's SHA256 engine; this module only adds the
//! operation-specific salt/prefix reuse the archive lookups need.

use bitcoin::hashes::{sha256, Hash, HashEngine};

#[derive(Clone)]
pub struct TaggedSha256 {
    base: sha256::HashEngine,
}

impl TaggedSha256 {
    /// `SHA256(SHA256(tag) || SHA256(tag) || ...)`, as in BIP340.
    pub fn new(tag: &str) -> Self {
        let tag_hash = sha256::Hash::hash(tag.as_bytes());
        let mut base = sha256::Hash::engine();
        base.input(tag_hash.as_byte_array());
        base.input(tag_hash.as_byte_array());
        Self { base }
    }

    /// Absorb an operation-local prefix; later digests clone this private state.
    pub fn with_prefix(&self, prefix: &[u8]) -> Self {
        let mut base = self.base.clone();
        base.input(prefix);
        Self { base }
    }

    pub fn digest_32(&self, data: impl AsRef<[u8]>) -> [u8; 32] {
        self.digest_slices(&[data.as_ref()])
    }

    /// Hash ordered slices after any prepared prefix, without concatenation.
    /// Slice boundaries add no bytes; callers supply fixed-width or framed fields.
    pub fn digest_slices(&self, slices: &[&[u8]]) -> [u8; 32] {
        let mut engine = self.base.clone();
        for slice in slices {
            engine.input(slice);
        }
        sha256::Hash::from_engine(engine).to_byte_array()
    }

    pub fn digest_16(&self, slices: &[&[u8]]) -> [u8; 16] {
        let digest = self.digest_slices(slices);
        let mut key = [0; 16];
        key.copy_from_slice(&digest[..16]);
        key
    }
}
