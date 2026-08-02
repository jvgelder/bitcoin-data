//! Response fingerprint serialization and independent test oracle.
#[cfg(test)]
use bitcoin::hashes::Hash;
#[cfg(test)]
use bitcoin::BlockHash;
#[cfg(test)]
use btc_data_core::hash_domains::truncated_output_hash_hasher;

pub const OUTPUT_FINGERPRINT_BYTES: usize = 4;

#[cfg(test)]
fn packed_truncated_output_hash_len(output_count: usize, bits: u8) -> anyhow::Result<usize> {
    if output_count == 0 || bits == 0 {
        return Ok(0);
    }
    Ok(output_count
        .checked_mul(bits as usize)
        .ok_or_else(|| anyhow::anyhow!("truncated output hash bit length overflow"))?
        .div_ceil(8))
}

#[cfg(test)]
pub fn pack_truncated_output_hash_from_keys<'a>(
    block_hash: BlockHash,
    keys: impl ExactSizeIterator<Item = &'a [u8; 32]>,
    bits: u8,
) -> anyhow::Result<Vec<u8>> {
    if bits == 0 {
        return Ok(Vec::new());
    }
    let mut output = vec![0u8; packed_truncated_output_hash_len(keys.len(), bits)?];
    let block_hasher = truncated_output_hash_hasher().with_prefix(block_hash.as_byte_array());
    for (slot, key) in keys.enumerate() {
        let digest = block_hasher.digest_32(key);
        pack_msb_prefix(&mut output, slot * usize::from(bits), &digest, bits);
    }
    Ok(output)
}

pub fn pack_output_fingerprints<'a>(
    keys: impl ExactSizeIterator<Item = &'a btc_data_archive::model::output_key::OutputKey>,
) -> anyhow::Result<Vec<u8>> {
    let mut output = Vec::new();
    output.try_reserve_exact(keys.len() * OUTPUT_FINGERPRINT_BYTES)?;
    for key in keys {
        output.extend_from_slice(&key.fingerprint());
    }
    Ok(output)
}

#[cfg(test)]
fn pack_msb_prefix(output: &mut [u8], start: usize, hash: &[u8], bits: u8) {
    for bit in 0..usize::from(bits) {
        if hash[bit / 8] & (1 << (7 - bit % 8)) != 0 {
            let pos = start + bit;
            output[pos / 8] |= 1 << (7 - pos % 8);
        }
    }
}
