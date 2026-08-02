#[derive(Default)]
struct BitWriter {
    bytes: Vec<u8>,
    bit_len: usize,
}

impl BitWriter {
    fn push_bit(&mut self, bit: bool) {
        if self.bit_len % 8 == 0 {
            self.bytes.push(0);
        }
        if bit {
            let byte = self.bit_len / 8;
            let shift = 7 - (self.bit_len % 8);
            self.bytes[byte] |= 1 << shift;
        }
        self.bit_len += 1;
    }

    fn push_bits(&mut self, value: u64, bits: u32) {
        for i in (0..bits).rev() {
            self.push_bit(((value >> i) & 1) == 1);
        }
    }

    fn into_bytes(self) -> Vec<u8> {
        self.bytes
    }
}

struct BitReader<'a> {
    bytes: &'a [u8],
    bit_pos: usize,
}

impl<'a> BitReader<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, bit_pos: 0 }
    }

    fn read_bit(&mut self) -> Option<bool> {
        if self.bit_pos >= self.bytes.len() * 8 {
            return None;
        }
        let byte = self.bit_pos / 8;
        let shift = 7 - (self.bit_pos % 8);
        self.bit_pos += 1;
        Some(((self.bytes[byte] >> shift) & 1) == 1)
    }

    fn read_bits(&mut self, bits: u32) -> Option<u64> {
        let mut v = 0u64;
        for _ in 0..bits {
            v = (v << 1) | u64::from(self.read_bit()?);
        }
        Some(v)
    }
}

#[cfg(test)]
fn encode_elias_delta_values(values: &[u64]) -> anyhow::Result<Vec<u8>> {
    let mut w = BitWriter::default();
    for &value in values {
        encode_one(value, &mut w)?;
    }
    Ok(w.into_bytes())
}

fn encode_one(value: u64, w: &mut BitWriter) -> anyhow::Result<()> {
    anyhow::ensure!(value >= 1, "Elias-delta only encodes positive integers");
    let n_bits = 64 - value.leading_zeros();
    let len_bits = 32 - n_bits.leading_zeros();
    for _ in 0..(len_bits - 1) {
        w.push_bit(false);
    }
    w.push_bits(n_bits as u64, len_bits);
    if n_bits > 1 {
        w.push_bits(value ^ (1u64 << (n_bits - 1)), n_bits - 1);
    }
    Ok(())
}

#[cfg(test)]
fn decode_elias_delta_values(bytes: &[u8], count: usize) -> anyhow::Result<Vec<u64>> {
    let mut r = BitReader::new(bytes);
    let mut out = Vec::with_capacity(count);
    for _ in 0..count {
        out.push(decode_one(&mut r)?);
    }
    Ok(out)
}

fn decode_one(r: &mut BitReader<'_>) -> anyhow::Result<u64> {
    let mut zeros = 0u32;
    loop {
        match r.read_bit() {
            Some(false) => {
                zeros += 1;
                anyhow::ensure!(zeros <= 6, "invalid Elias-delta prefix");
            }
            Some(true) => break,
            None => anyhow::bail!("truncated Elias-delta prefix"),
        }
    }
    let mut n_bits = 1u64 << zeros;
    if zeros > 0 {
        n_bits |= r
            .read_bits(zeros)
            .ok_or_else(|| anyhow::anyhow!("truncated Elias-delta length"))?;
    }
    anyhow::ensure!((1..=64).contains(&n_bits), "invalid Elias-delta length");
    let tail_bits = (n_bits - 1) as u32;
    let tail = if tail_bits == 0 {
        0
    } else {
        r.read_bits(tail_bits)
            .ok_or_else(|| anyhow::anyhow!("truncated Elias-delta value"))?
    };
    Ok((1u64 << tail_bits) | tail)
}

/// Canonical count-prefixed stream; no allocation for a block without spends.
pub fn encode_spent_tids(ids: impl IntoIterator<Item = u32>) -> anyhow::Result<Box<[u8]>> {
    let mut ids: Vec<_> = ids.into_iter().collect();
    ids.sort_unstable();
    if ids.is_empty() {
        return Ok(Box::default());
    }
    let mut writer = BitWriter::default();
    let mut previous = None;
    for &tid in &ids {
        let delta = previous.map_or(u64::from(tid) + 1, |last| u64::from(tid - last));
        anyhow::ensure!(delta != 0, "duplicate spent tID {tid}");
        encode_one(delta, &mut writer)?;
        previous = Some(tid);
    }
    let mut bytes = Vec::with_capacity(4 + writer.bytes.len());
    bytes.extend_from_slice(&u32::try_from(ids.len())?.to_le_bytes());
    bytes.extend(writer.into_bytes());
    Ok(bytes.into_boxed_slice())
}

/// Read the declared count without allocating decoded items.
pub fn spent_tid_count(bytes: &[u8]) -> anyhow::Result<usize> {
    if bytes.is_empty() {
        return Ok(0);
    }
    let header = bytes
        .get(..4)
        .ok_or_else(|| anyhow::anyhow!("truncated spent tID count"))?;
    let count = usize::try_from(u32::from_le_bytes(
        header.try_into().expect("four-byte header"),
    ))?;
    anyhow::ensure!(
        count > 0 && count <= (bytes.len() - 4).saturating_mul(8),
        "invalid spent tID count"
    );
    Ok(count)
}

/// A bounded cursor over a canonical count-prefixed stream. The final item
/// validates the padding and end of the stream before being returned.
struct SpentTidReader<'a> {
    reader: BitReader<'a>,
    remaining: usize,
    previous: Option<u32>,
}

impl<'a> SpentTidReader<'a> {
    fn new(bytes: &'a [u8], max_items: usize) -> anyhow::Result<Self> {
        let count = spent_tid_count(bytes)?;
        anyhow::ensure!(count <= max_items, "stored spend item limit exceeded");
        Ok(Self {
            reader: BitReader::new(bytes.get(4..).unwrap_or_default()),
            remaining: count,
            previous: None,
        })
    }

    fn next_tid(&mut self) -> anyhow::Result<Option<u32>> {
        if self.remaining == 0 {
            return Ok(None);
        }
        let delta = decode_one(&mut self.reader)?;
        let tid = match self.previous {
            None => u32::try_from(delta - 1)?,
            Some(last) => u32::try_from(
                u64::from(last)
                    .checked_add(delta)
                    .ok_or_else(|| anyhow::anyhow!("spent tID overflow"))?,
            )?,
        };
        self.previous = Some(tid);
        self.remaining -= 1;
        if self.remaining == 0 {
            anyhow::ensure!(
                self.reader.bit_pos.div_ceil(8) == self.reader.bytes.len(),
                "trailing spent tID bytes"
            );
            while let Some(bit) = self.reader.read_bit() {
                anyhow::ensure!(!bit, "nonzero spent tID padding");
            }
        }
        Ok(Some(tid))
    }
}

/// Validate the entire stream with no decoded-ID allocation.
pub fn visit_spent_tids(
    bytes: &[u8],
    max_items: usize,
    mut visit: impl FnMut(u32) -> anyhow::Result<()>,
) -> anyhow::Result<()> {
    let mut reader = SpentTidReader::new(bytes, max_items)?;
    while let Some(tid) = reader.next_tid()? {
        visit(tid)?;
    }
    Ok(())
}

/// Merge the two sorted streams without allocating, rejecting any overlap.
pub(crate) fn visit_spend_streams(
    key_path: &[u8],
    script_path: &[u8],
    next_tid: u32,
    max_items: usize,
    mut visit: impl FnMut(crate::bitmap::Spend) -> anyhow::Result<()>,
) -> anyhow::Result<()> {
    let mut key = SpentTidReader::new(key_path, max_items)?;
    let mut script = SpentTidReader::new(script_path, max_items)?;
    anyhow::ensure!(
        key.remaining + script.remaining <= max_items,
        "stored spend item limit exceeded"
    );
    let mut k = key.next_tid()?;
    let mut s = script.next_tid()?;
    loop {
        let (tid, script_path) = match (k, s) {
            (None, None) => break,
            (Some(a), Some(b)) if a == b => anyhow::bail!("tID {a} in both spend paths"),
            (Some(a), Some(b)) if a < b => (a, false),
            (Some(a), None) => (a, false),
            (_, Some(b)) => (b, true),
        };
        anyhow::ensure!(tid < next_tid, "spend outside canonical tID boundary");
        visit(crate::bitmap::Spend { tid, script_path })?;
        if script_path {
            s = script.next_tid()?;
        } else {
            k = key.next_tid()?;
        }
    }
    Ok(())
}

pub fn decode_spent_tids(bytes: &[u8], max_items: usize) -> anyhow::Result<Vec<u32>> {
    let count = spent_tid_count(bytes)?;
    anyhow::ensure!(count <= max_items, "stored spend item limit exceeded");
    let mut ids = Vec::new();
    ids.try_reserve_exact(count)?;
    visit_spent_tids(bytes, max_items, |tid| {
        ids.push(tid);
        Ok(())
    })?;
    Ok(ids)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spent_stream_is_canonical_and_bounded() {
        let encoded = encode_spent_tids([u32::MAX, 0, 9, 10]).unwrap();
        assert_eq!(
            decode_spent_tids(&encoded, 4).unwrap(),
            [0, 9, 10, u32::MAX]
        );
        assert!(decode_spent_tids(&encoded, 3).is_err());
        assert!(decode_spent_tids(&encoded[..encoded.len() - 1], 4).is_err());
        let mut trailing = encoded.to_vec();
        trailing.push(0);
        assert!(decode_spent_tids(&trailing, 4).is_err());
        assert!(encode_spent_tids([5, 5]).is_err());
        assert!(encode_spent_tids([]).unwrap().is_empty());
        assert!(decode_spent_tids(&[0; 4], 4).is_err());
        let mut padding = encode_spent_tids([0]).unwrap();
        padding[4] |= 1;
        assert!(decode_spent_tids(&padding, 4).is_err());
    }

    #[test]
    fn roundtrip_elias_delta() {
        let values = [
            1,
            2,
            3,
            4,
            5,
            17,
            255,
            256,
            257,
            65_535,
            1_000_000,
            u32::MAX as u64,
        ];
        let bytes = encode_elias_delta_values(&values).unwrap();
        let decoded = decode_elias_delta_values(&bytes, values.len()).unwrap();
        assert_eq!(decoded, values);
    }
}
