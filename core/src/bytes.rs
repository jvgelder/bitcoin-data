//! Small shared fixed-width binary decoding helper.

pub fn read_array<const N: usize>(bytes: &[u8], label: &str) -> anyhow::Result<[u8; N]> {
    bytes
        .try_into()
        .map_err(|_| anyhow::anyhow!("invalid {label} length {}; expected {N}", bytes.len()))
}
