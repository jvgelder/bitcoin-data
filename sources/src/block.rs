//! Minimal in-memory shapes for blocks at the source-pipeline boundary.
//!
//! These are intentionally tiny — just enough metadata to route a block
//! through the system. Decoded block contents are produced by the shared `sources::parse` module.
//! Sources never decode blocks themselves; they only hand raw consensus bytes
//! to the core pipeline.

use bitcoin::consensus::encode::{Decodable, VarInt};
use bitcoin::TxOut;
use bytes::Bytes;

/// A spent previous output decoded from Bitcoin Core's `/rest/spenttxouts` undo payload.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SpentTxOut {
    pub value_sat: u64,
    pub script_pubkey: Vec<u8>,
}

/// Per-block undo data aligned with `block.txdata[1..]` and each transaction's inputs.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct BlockSpentTxOuts {
    pub txs: Vec<Vec<SpentTxOut>>,
}

/// A raw, consensus-encoded block plus the metadata needed to route it.
///
/// The block payload is stored as [`Bytes`] instead of `Vec<u8>` so sources
/// that already receive shared byte buffers, such as HTTP clients, can hand
/// them through the pipeline without copying. Sources that naturally produce
/// owned `Vec<u8>` can convert with `Bytes::from(vec)`.
#[derive(Clone, Debug)]
pub struct RawBlockFrame {
    pub height: u64,
    pub hash: [u8; 32],
    pub bytes: Bytes,
    pub spent_txouts: Option<BlockSpentTxOuts>,
}

/// Decode Bitcoin Core REST `/rest/spenttxouts/<blockhash>.bin` bytes.
///
/// The project endpoint returns a block-level undo payload as:
///
/// ```text
/// CompactSize tx_count
/// repeat tx_count times:
///   CompactSize input_count
///   repeat input_count times:
///     CTxOut(value, scriptPubKey)
/// ```
///
/// The outer vector is aligned with `block.txdata`: entry 0 is the
/// coinbase transaction and should have zero inputs. Each later entry is
/// aligned with that transaction's inputs. Each spent output itself is encoded like a normal
/// Bitcoin `CTxOut`: signed little-endian `nValue`, CompactSize script length,
/// then raw script bytes. This is not the on-disk `Coin` compression format.
pub fn decode_spent_txouts_payload(bytes: &[u8]) -> anyhow::Result<BlockSpentTxOuts> {
    decode_spent_txouts_payload_limited(bytes, 64 * 1024 * 1024, 1_000_000)
}

pub fn decode_spent_txouts_payload_limited(
    bytes: &[u8],
    owned_limit: usize,
    item_limit: usize,
) -> anyhow::Result<BlockSpentTxOuts> {
    // rust-bitcoin consensus decoding (canonical CompactSize, CTxOut); this
    // function only adds the allocation/item budgets and alignment checks.
    let mut reader = bytes;
    let tx_count = read_count(&mut reader)?;
    anyhow::ensure!(
        tx_count <= reader.len() && tx_count <= item_limit,
        "invalid spenttxouts transaction count"
    );
    let mut owned = tx_count
        .checked_mul(std::mem::size_of::<Vec<SpentTxOut>>())
        .ok_or_else(|| anyhow::anyhow!("undo allocation overflow"))?;
    let mut items = tx_count;
    anyhow::ensure!(owned <= owned_limit, "undo owned byte limit exceeded");
    let mut txs = Vec::new();
    txs.try_reserve_exact(tx_count)?;

    for _ in 0..tx_count {
        let input_count = read_count(&mut reader)?;
        // Smallest CTxOut: 8-byte value + 1-byte empty script length.
        anyhow::ensure!(
            input_count <= reader.len() / 9,
            "invalid spenttxouts input count"
        );
        items = items
            .checked_add(input_count)
            .ok_or_else(|| anyhow::anyhow!("undo item overflow"))?;
        owned = owned
            .checked_add(
                input_count
                    .checked_mul(std::mem::size_of::<SpentTxOut>())
                    .ok_or_else(|| anyhow::anyhow!("undo allocation overflow"))?,
            )
            .ok_or_else(|| anyhow::anyhow!("undo allocation overflow"))?;
        anyhow::ensure!(
            items <= item_limit && owned <= owned_limit,
            "undo budget exceeded"
        );
        let mut inputs = Vec::new();
        inputs.try_reserve_exact(input_count)?;
        for _ in 0..input_count {
            // Script allocation is bounded by the bytes actually present.
            let txout = TxOut::consensus_decode(&mut reader)
                .map_err(|e| anyhow::anyhow!("invalid spenttxouts output: {e}"))?;
            let value_sat = txout.value.to_sat();
            anyhow::ensure!(
                i64::try_from(value_sat).is_ok(),
                "spenttxouts contains negative txout value"
            );
            let script_pubkey = txout.script_pubkey.into_bytes();
            owned = owned
                .checked_add(script_pubkey.len())
                .ok_or_else(|| anyhow::anyhow!("undo allocation overflow"))?;
            anyhow::ensure!(owned <= owned_limit, "undo script budget exceeded");
            inputs.push(SpentTxOut {
                value_sat,
                script_pubkey,
            });
        }
        txs.push(inputs);
    }

    anyhow::ensure!(
        reader.is_empty(),
        "spenttxouts payload has {} trailing bytes",
        reader.len()
    );
    Ok(BlockSpentTxOuts { txs })
}

fn read_count(reader: &mut &[u8]) -> anyhow::Result<usize> {
    let VarInt(count) = VarInt::consensus_decode(reader)
        .map_err(|e| anyhow::anyhow!("invalid spenttxouts CompactSize: {e}"))?;
    Ok(usize::try_from(count)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_forged_counts_and_tiny_budgets() {
        assert!(
            decode_spent_txouts_payload(&[255, 255, 255, 255, 255, 255, 255, 255, 255]).is_err()
        );
        assert!(
            decode_spent_txouts_payload(&[1, 255, 255, 255, 255, 255, 255, 255, 255, 255]).is_err()
        );
        assert!(decode_spent_txouts_payload_limited(&[1, 0], 1, 100).is_err());
        assert!(decode_spent_txouts_payload_limited(&[1, 0], 1024, 0).is_err());
    }
    #[test]
    fn rejects_non_canonical_sizes_negative_values_and_trailing_bytes() {
        assert!(decode_spent_txouts_payload(&[0xfd, 0x01, 0x00]).is_err());
        let mut negative = vec![1, 1];
        negative.extend_from_slice(&(-1i64).to_le_bytes());
        negative.push(0);
        assert!(decode_spent_txouts_payload(&negative).is_err());
        assert!(decode_spent_txouts_payload(&[0, 0]).is_err());
    }

    #[test]
    fn decodes_empty_block_undo() {
        assert_eq!(
            decode_spent_txouts_payload(&[0]).unwrap(),
            BlockSpentTxOuts::default()
        );
    }

    #[test]
    fn decodes_raw_txout_payload() {
        let mut payload = Vec::new();
        payload.push(1); // one non-coinbase tx undo
        payload.push(1); // one input
        payload.extend_from_slice(&1_309_258i64.to_le_bytes());
        payload.push(34);
        payload.extend([0x51, 0x20]);
        payload.extend([0x42; 32]);

        let decoded = decode_spent_txouts_payload(&payload).unwrap();
        assert_eq!(decoded.txs.len(), 1);
        assert_eq!(decoded.txs[0].len(), 1);
        assert_eq!(decoded.txs[0][0].value_sat, 1_309_258);
        assert_eq!(decoded.txs[0][0].script_pubkey.len(), 34);
        assert_eq!(decoded.txs[0][0].script_pubkey[0..2], [0x51, 0x20]);
    }
}
