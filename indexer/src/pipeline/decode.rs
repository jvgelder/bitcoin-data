//! Decode Bitcoin block and undo data into compact indexing input.
use crate::p2tr_indexer::{BlockScanInput, TxInputScan, TxOutputScan, TxScanInput};
use bitcoin::consensus::encode::deserialize;
use bitcoin::hashes::Hash as BitcoinHash;
use bitcoin::{Block, BlockHash, Transaction};
use btc_data_processing::script_classify::{classify_script, extract_p2tr_xonly, ScriptKind};
use btc_data_processing::sp_tweak::PreparedScanInputs;
use btc_data_processing::taproot::is_p2tr_script_path_spend_parts;
use btc_data_sources::block::{BlockSpentTxOuts, SpentTxOut};

pub(super) fn undo_owned_bytes(undo: &BlockSpentTxOuts) -> anyhow::Result<usize> {
    let mut bytes = undo
        .txs
        .capacity()
        .checked_mul(std::mem::size_of::<Vec<SpentTxOut>>())
        .ok_or_else(|| anyhow::anyhow!("undo allocation overflow"))?;
    for tx in &undo.txs {
        bytes = bytes
            .checked_add(
                tx.capacity()
                    .checked_mul(std::mem::size_of::<SpentTxOut>())
                    .ok_or_else(|| anyhow::anyhow!("undo allocation overflow"))?,
            )
            .ok_or_else(|| anyhow::anyhow!("undo allocation overflow"))?;
        for input in tx {
            bytes = bytes
                .checked_add(input.script_pubkey.capacity())
                .ok_or_else(|| anyhow::anyhow!("undo allocation overflow"))?;
        }
    }
    Ok(bytes)
}

pub(super) fn validate_decoded_chunk(
    decoded: &[BlockScanInput],
    expected_start_height: u64,
    expected_previous_hash: Option<BlockHash>,
) -> anyhow::Result<()> {
    anyhow::ensure!(
        !decoded.is_empty(),
        "decoded block chunk at height {expected_start_height} is empty"
    );

    let first = &decoded[0];
    anyhow::ensure!(
        first.height == expected_start_height,
        "decoded block chunk starts at height {}, expected {expected_start_height}",
        first.height
    );

    if let Some(expected_previous_hash) = expected_previous_hash {
        anyhow::ensure!(
            first.previous_block_hash == expected_previous_hash,
            "decoded block at height {} does not connect to previous chunk tip",
            first.height
        );
    }

    for pair in decoded.windows(2) {
        let prev = &pair[0];
        let current = &pair[1];
        anyhow::ensure!(
            current.height == prev.height + 1,
            "decoded block heights are not contiguous: {} followed by {}",
            prev.height,
            current.height
        );
        anyhow::ensure!(
            current.previous_block_hash == prev.block_hash,
            "decoded block at height {} does not connect to height {}",
            current.height,
            prev.height
        );
    }

    Ok(())
}

pub(super) fn decode_block_frame(
    height: u64,
    source_hash: [u8; 32],
    bytes: &[u8],
    spent_txouts: Option<&BlockSpentTxOuts>,
) -> anyhow::Result<BlockScanInput> {
    let block: Block = deserialize(bytes)?;
    let computed_hash = block.block_hash().to_byte_array();
    anyhow::ensure!(
        computed_hash == source_hash,
        "source hash mismatch at height {height}: source={} decoded={}",
        btc_data_core::hash::to_display_hex(source_hash),
        btc_data_core::hash::to_display_hex(computed_hash)
    );

    let mut txs = Vec::with_capacity(block.txdata.len());
    for (tx_index, tx) in block.txdata.iter().enumerate() {
        let txid = tx.compute_txid();
        let undo_inputs = transaction_undo_inputs(tx_index, tx, spent_txouts)?;
        let kinds = undo_inputs.map(|undo| {
            undo.iter()
                .map(|prevout| classify_script(&prevout.script_pubkey))
                .collect::<Vec<_>>()
        });

        let inputs = tx
            .input
            .iter()
            .enumerate()
            .filter_map(|(input_index, input)| {
                let kind = kinds.as_ref()?.get(input_index)?;
                if !matches!(kind, ScriptKind::P2tr { .. }) {
                    return None;
                }
                Some(TxInputScan {
                    previous_output: input.previous_output,
                    spends_script_path: is_p2tr_script_path_spend_parts(
                        input.witness.len(),
                        input.witness.iter().last(),
                    ),
                })
            })
            .collect::<Vec<_>>();

        let outputs = tx
            .output
            .iter()
            .enumerate()
            .filter_map(|(vout, output)| {
                extract_p2tr_xonly(output.script_pubkey.as_bytes()).map(|xonly_key| {
                    Ok(TxOutputScan {
                        vout: u32::try_from(vout)?,
                        xonly_key,
                    })
                })
            })
            .collect::<anyhow::Result<Vec<_>>>()?;
        let deferred_tweak_inputs = if outputs.is_empty() {
            None
        } else {
            kinds.map(|kinds| PreparedScanInputs::from_transaction(tx, kinds))
        };
        if !inputs.is_empty() || !outputs.is_empty() {
            txs.push(TxScanInput {
                txid,
                inputs,
                outputs,
                silent_payment_tweak: None,
                deferred_tweak_inputs,
            });
        }
    }

    Ok(BlockScanInput {
        height,
        block_hash: BlockHash::from_byte_array(source_hash),
        previous_block_hash: block.header.prev_blockhash,
        txs,
    })
}

fn transaction_undo_inputs<'a>(
    tx_index: usize,
    tx: &Transaction,
    spent_txouts: Option<&'a BlockSpentTxOuts>,
) -> anyhow::Result<Option<&'a [SpentTxOut]>> {
    if tx_index == 0 {
        return Ok(None);
    }

    let spent_txouts = spent_txouts.ok_or_else(|| {
        anyhow::anyhow!(
            "missing spenttxouts undo data for tx_index={tx_index}; light-indexer requires /rest/spenttxouts"
        )
    })?;
    let undo_inputs = spent_txouts.txs.get(tx_index).ok_or_else(|| {
        anyhow::anyhow!("spenttxouts missing undo tx entry for tx_index={tx_index}")
    })?;
    anyhow::ensure!(
        undo_inputs.len() == tx.input.len(),
        "spenttxouts input count mismatch for tx_index={tx_index}: undo={} tx={}",
        undo_inputs.len(),
        tx.input.len()
    );
    Ok(Some(undo_inputs))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn block_decoder_requires_complete_undo_even_without_taproot_outputs() {
        let mut block = bitcoin::blockdata::constants::genesis_block(bitcoin::Network::Regtest);
        let mut spend = block.txdata[0].clone();
        spend.input[0].previous_output = bitcoin::OutPoint::new(block.txdata[0].compute_txid(), 0);
        block.txdata.push(spend);
        block.header.merkle_root = block.compute_merkle_root().unwrap();
        let bytes = bitcoin::consensus::encode::serialize(&block);
        let hash = block.block_hash().to_byte_array();
        assert!(decode_block_frame(1, hash, &bytes, None).is_err());
        for txs in [vec![vec![]], vec![vec![], vec![]]] {
            assert!(decode_block_frame(1, hash, &bytes, Some(&BlockSpentTxOuts { txs })).is_err());
        }
        let undo = BlockSpentTxOuts {
            txs: vec![
                vec![],
                vec![SpentTxOut {
                    value_sat: block.txdata[0].output[0].value.to_sat(),
                    script_pubkey: block.txdata[0].output[0].script_pubkey.to_bytes(),
                }],
            ],
        };
        assert!(decode_block_frame(1, hash, &bytes, Some(&undo))
            .unwrap()
            .txs
            .is_empty());
    }
}
