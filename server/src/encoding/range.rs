use crate::RANGE_MAGIC;

pub const RANGE_HEADER_LEN: usize = 8;
pub const MAX_FRAMED_RESPONSE_BYTES: usize = 64 * 1024 * 1024;

pub fn frame_range(messages: &[Vec<u8>]) -> anyhow::Result<Vec<u8>> {
    frame_range_slices(&messages.iter().map(|m| m.as_slice()).collect::<Vec<_>>())
}

pub fn frame_range_slices(messages: &[&[u8]]) -> anyhow::Result<Vec<u8>> {
    let count = u32::try_from(messages.len())?;
    let length = messages
        .iter()
        .try_fold(RANGE_HEADER_LEN, |n, m| {
            n.checked_add(4)?.checked_add(m.len())
        })
        .ok_or_else(|| anyhow::anyhow!("range framing overflow"))?;
    anyhow::ensure!(
        length <= MAX_FRAMED_RESPONSE_BYTES,
        "range exceeds hard framing byte limit"
    );
    let mut out = Vec::new();
    out.try_reserve_exact(length)?;
    out.extend_from_slice(RANGE_MAGIC);
    out.extend_from_slice(&count.to_le_bytes());
    for msg in messages {
        let len: u32 = msg.len().try_into()?;
        out.extend_from_slice(&len.to_le_bytes());
        out.extend_from_slice(msg);
    }
    Ok(out)
}
