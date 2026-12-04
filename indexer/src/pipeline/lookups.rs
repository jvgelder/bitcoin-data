//! Batched durable lookups and ordered application of decoded blocks.
use super::prefetch::DecodedChunk;
use super::{BatchMetrics, Indexer};
use crate::p2tr_indexer::{AppliedBlock, BlockScanInput, ChunkLookups, P2trIndexerState};
use crate::storage::index_store::RocksIndexStore;
use bitcoin::OutPoint;
use std::collections::HashSet;

pub(super) fn collect_spend_outpoints(blocks: &[BlockScanInput]) -> Vec<OutPoint> {
    let mut outpoints = blocks
        .iter()
        .flat_map(|block| &block.txs)
        .flat_map(|tx| &tx.inputs)
        .map(|input| input.previous_output)
        .filter(|outpoint| !outpoint.is_null())
        .collect::<Vec<_>>();
    outpoints.sort_by_key(|outpoint| (outpoint.txid, outpoint.vout));
    outpoints.dedup();
    outpoints
}

type SpendLookups = Vec<(OutPoint, crate::p2tr_indexer::SpendLookup)>;
type ReuseLookups = Vec<([u8; 32], crate::p2tr_indexer::ReuseEntry)>;

/// Perform independent RocksDB lookups in parallel. The results are applied
/// only afterward, in canonical block order, so this does not change tIDs or
/// first-seen reuse classification.
pub(super) fn lookup_chunk_inputs(
    store: &RocksIndexStore,
    state: &P2trIndexerState,
    blocks: &[BlockScanInput],
    spend_outpoints: Vec<OutPoint>,
    pending_keys: &HashSet<OutPoint>,
) -> anyhow::Result<(SpendLookups, ReuseLookups)> {
    std::thread::scope(|scope| {
        let spend_span = tracing::debug_span!(target: "btc_data_profile", "lookup_outpoints");
        let spend_worker = scope.spawn(move || {
            spend_span.in_scope(|| lookup_spends(store, blocks, spend_outpoints, pending_keys))
        });
        let reuse_result = tracing::debug_span!(target: "btc_data_profile", "lookup_reuse")
            .in_scope(|| lookup_reuse(store, state, blocks));
        let spends = spend_worker
            .join()
            .map_err(|_| anyhow::anyhow!("outpoint lookup worker panicked"))??;
        Ok((spends, reuse_result?))
    })
}

fn lookup_spends(
    store: &RocksIndexStore,
    blocks: &[BlockScanInput],
    mut outpoints: Vec<OutPoint>,
    pending_keys: &HashSet<OutPoint>,
) -> anyhow::Result<Vec<(OutPoint, crate::p2tr_indexer::SpendLookup)>> {
    let created = blocks
        .iter()
        .flat_map(|block| &block.txs)
        .flat_map(|tx| {
            tx.outputs.iter().map(|output| OutPoint {
                txid: tx.txid,
                vout: output.vout,
            })
        })
        .collect::<HashSet<_>>();
    outpoints.retain(|outpoint| !pending_keys.contains(outpoint) && !created.contains(outpoint));
    store.lookup_outpoints(&outpoints)
}

fn lookup_reuse(
    store: &RocksIndexStore,
    state: &P2trIndexerState,
    blocks: &[BlockScanInput],
) -> anyhow::Result<Vec<([u8; 32], crate::p2tr_indexer::ReuseEntry)>> {
    let mut keys = blocks
        .iter()
        .flat_map(|block| block.txs.iter())
        .flat_map(|tx| tx.outputs.iter())
        .map(|output| output.xonly_key)
        .filter(|key| !state.has_recent_reuse_knowledge(key))
        .collect::<Vec<_>>();
    keys.sort_unstable();
    keys.dedup();
    store.lookup_reuse(&keys)
}

impl Indexer {
    pub(super) fn apply_decoded_chunk(
        &mut self,
        decoded: DecodedChunk,
        metrics: &mut BatchMetrics,
    ) -> anyhow::Result<Vec<AppliedBlock>> {
        let _span = tracing::debug_span!(target: "btc_data_profile", "apply_chunk", first_height = self.next_height, blocks = decoded.blocks.len()).entered();
        metrics.raw_bytes = metrics
            .raw_bytes
            .checked_add(decoded.raw_bytes)
            .ok_or_else(|| anyhow::anyhow!("raw byte counter overflow"))?;
        let spend_outpoints = collect_spend_outpoints(&decoded.blocks);
        let pending_spends = self
            .state
            .take_pending_outpoints(spend_outpoints.iter().copied());
        let pending_keys = pending_spends
            .iter()
            .map(|(outpoint, _)| *outpoint)
            .collect::<HashSet<_>>();
        let (historical_spends, reuse) = lookup_chunk_inputs(
            &self.store,
            &self.state,
            &decoded.blocks,
            spend_outpoints,
            &pending_keys,
        )?;
        let mut lookups =
            ChunkLookups::new(pending_spends.into_iter().chain(historical_spends), reuse);
        let mut applied = Vec::with_capacity(decoded.blocks.len());
        for block in decoded.blocks {
            self.previous_hash = Some(block.block_hash);
            self.next_height = block
                .height
                .checked_add(1)
                .ok_or_else(|| anyhow::anyhow!("block height overflow"))?;
            applied.push(tracing::debug_span!(target: "btc_data_profile", "apply_block", height = block.height).in_scope(|| self.state.apply_block(block, &mut lookups))?);
        }
        self.state.absorb_pending_outpoints(lookups.into_spends());
        Ok(applied)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::p2tr_indexer::{TxInputScan, TxOutputScan, TxScanInput};
    use crate::pipeline_limits::PipelineLimits;
    use bitcoin::hashes::Hash;

    #[test]
    fn parallel_chunk_lookups_match_sequential_results() {
        let dir = crate::test_support::TestDir::new("parallel-lookups");
        let root = dir.path();
        let mut store = RocksIndexStore::open(root.join("db")).unwrap();
        store.ensure_meta("regtest", 0).unwrap();
        store.ensure_reuse_hash_salt().unwrap();
        store.ensure_outpoint_hash_salt().unwrap();
        store
            .set_work_limits(PipelineLimits::low_memory().validate().unwrap())
            .unwrap();
        let state = P2trIndexerState::new();
        let outpoint = OutPoint {
            txid: bitcoin::Txid::from_byte_array([7; 32]),
            vout: 3,
        };
        let blocks = vec![BlockScanInput {
            height: 1,
            block_hash: bitcoin::BlockHash::from_byte_array([1; 32]),
            previous_block_hash: bitcoin::BlockHash::from_byte_array([0; 32]),
            txs: vec![TxScanInput {
                txid: bitcoin::Txid::from_byte_array([2; 32]),
                inputs: vec![TxInputScan {
                    previous_output: outpoint,
                    spends_script_path: false,
                }],
                outputs: vec![TxOutputScan {
                    vout: 0,
                    xonly_key: [3; 32],
                }],
                silent_payment_tweak: None,
                deferred_tweak_inputs: None,
            }],
        }];
        let pending = HashSet::new();
        let expected_spends = lookup_spends(&store, &blocks, vec![outpoint], &pending).unwrap();
        let expected_reuse = lookup_reuse(&store, &state, &blocks).unwrap();
        let (spends, reuse) =
            lookup_chunk_inputs(&store, &state, &blocks, vec![outpoint], &pending).unwrap();
        assert_eq!(spends.len(), expected_spends.len());
        assert_eq!(reuse, expected_reuse);
        drop(store);
    }
}
