pub(crate) fn split_tweak_points(compressed: &[u8]) -> (Vec<u8>, Vec<u8>) {
    let count = compressed.len() / 33;
    let mut x = Vec::with_capacity(count * 32);
    let mut parity = vec![0; count.div_ceil(8)];
    for (i, point) in compressed.chunks_exact(33).enumerate() {
        x.extend_from_slice(&point[1..]);
        if point[0] == 3 {
            parity[i / 8] |= 1 << (7 - i % 8);
        }
    }
    (x, parity)
}
