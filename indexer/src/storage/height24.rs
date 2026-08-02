//! Fixed-width big-endian heights in local RocksDB indexes (not wire formats).
//! Index files using the older four-byte layout must be rebuilt.

pub(crate) const MAX_HEIGHT: u32 = 0x00ff_ffff;

pub(crate) fn encode(height: u32) -> anyhow::Result<[u8; 3]> {
    anyhow::ensure!(
        height <= MAX_HEIGHT,
        "block height exceeds 24-bit index format"
    );
    let bytes = height.to_be_bytes();
    Ok([bytes[1], bytes[2], bytes[3]])
}

pub(crate) fn decode(bytes: &[u8]) -> anyhow::Result<u32> {
    anyhow::ensure!(bytes.len() == 3, "invalid 24-bit block height");
    Ok(u32::from_be_bytes([0, bytes[0], bytes[1], bytes[2]]))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bounds_and_order() {
        for h in [0, 1, 840_000, MAX_HEIGHT] {
            assert_eq!(decode(&encode(h).unwrap()).unwrap(), h);
        }
        assert!(encode(MAX_HEIGHT + 1).is_err());
        assert!(decode(&[0, 1]).is_err());
        assert!(encode(1).unwrap() < encode(2).unwrap());
    }
}
