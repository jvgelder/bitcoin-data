//! Ordered 32-bit tID assignment and compact Silent Payment archive construction.
//!
//! Fetch/decode and RocksDB lookups happen before this module. Canonical spend
//! handling and tID assignment are the only serial stages.

use bitcoin::{BlockHash, OutPoint, Txid};
use btc_data_archive::model::{
    output_key::OutputKey, StoredLightBlock, StoredOutputEntry, TweakEntry,
};
use btc_data_core::output_status::OutputStatus;
use btc_data_core::types::TxTweak;
use btc_data_core::REUSE_WINDOW_BLOCKS;
use std::collections::HashMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SpendLookup {
    pub tid: u32,
    pub eligible: bool,
}

#[derive(Debug, Clone, Copy)]
pub struct CreatedUtxo {
    pub outpoint: OutPoint,
    pub lookup: SpendLookup,
}

#[derive(Debug, Clone, Copy)]
pub struct SpentUtxo {
    pub outpoint: OutPoint,
    pub tid: u32,
    pub eligible: bool,
    pub status: OutputStatus,
}

/// Only native-P2TR prevouts survive the parallel decode stage.
#[derive(Debug, Clone, serde::Serialize)]
pub struct TxInputScan {
    pub previous_output: OutPoint,
    pub spends_script_path: bool,
}

/// Only native-P2TR outputs survive the parallel decode stage.
#[derive(Debug, Clone, serde::Serialize)]
pub struct TxOutputScan {
    pub vout: u32,
    pub xonly_key: [u8; 32],
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct TxScanInput {
    pub txid: Txid,
    pub inputs: Vec<TxInputScan>,
    pub outputs: Vec<TxOutputScan>,
    pub silent_payment_tweak: Option<TxTweak>,
    /// Compact classified input keys retained only until ordered reuse filtering.
    /// Synthetic scan inputs may supply a precomputed tweak instead.
    #[serde(skip)]
    pub deferred_tweak_inputs: Option<btc_data_processing::sp_tweak::PreparedScanInputs>,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct BlockScanInput {
    pub height: u64,
    pub block_hash: BlockHash,
    pub previous_block_hash: BlockHash,
    pub txs: Vec<TxScanInput>,
}

/// Permanent first observation of a P2TR key.
/// Later uses at least 1,008 blocks afterward are ineligible for silent payments.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReuseEntry {
    pub first_seen: u64,
}
impl ReuseEntry {
    pub const fn at(height: u64) -> Self {
        Self { first_seen: height }
    }
    pub fn observe(self, height: u64) -> anyhow::Result<Self> {
        anyhow::ensure!(
            height >= self.first_seen,
            "reuse first-seen height is in the future"
        );
        Ok(self)
    }
    pub fn omittable(self, height: u64) -> bool {
        height.saturating_sub(self.first_seen) >= REUSE_WINDOW_BLOCKS
    }
}

/// All spend rows needed by one decoded chunk, including same-chunk outputs.
#[derive(Debug, Default)]
pub struct ChunkLookups {
    spends: HashMap<OutPoint, SpendLookup>,
    reuse_entries: HashMap<[u8; 32], ReuseEntry>,
}

impl ChunkLookups {
    pub fn new(
        spends: impl IntoIterator<Item = (OutPoint, SpendLookup)>,
        reuse_entries: impl IntoIterator<Item = ([u8; 32], ReuseEntry)>,
    ) -> Self {
        Self {
            spends: spends.into_iter().collect(),
            reuse_entries: reuse_entries.into_iter().collect(),
        }
    }

    pub fn into_spends(self) -> HashMap<OutPoint, SpendLookup> {
        self.spends
    }
}

#[derive(Debug)]
pub struct AppliedBlock {
    pub storage_block: StoredLightBlock,
    pub reuse_updates: Vec<([u8; 32], ReuseEntry)>,
    pub created_utxos: Vec<CreatedUtxo>,
    pub spent_utxos: Vec<SpentUtxo>,
}

#[derive(Debug)]
pub struct P2trIndexerState {
    next_tid: u32,
    reuse_cache_limit: usize,
    pending_outpoints: HashMap<OutPoint, SpendLookup>,
    recent_reuse_entries: HashMap<[u8; 32], ReuseEntry>,
    tweak_pool: TweakPool,
}

// Entry cap bounds both maps, including uncommitted first appearances. We must
// stop rather than evict uncommitted knowledge and silently reset its age.
const MAX_RECENT_REUSE_KEYS: usize = 1_048_576;
impl Default for P2trIndexerState {
    fn default() -> Self {
        Self {
            next_tid: 0,
            reuse_cache_limit: MAX_RECENT_REUSE_KEYS,
            pending_outpoints: HashMap::new(),
            recent_reuse_entries: HashMap::new(),
            tweak_pool: TweakPool::new(
                std::thread::available_parallelism()
                    .map_or(1, usize::from)
                    .min(8),
            ),
        }
    }
}

impl P2trIndexerState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn restore_at_next_tid(next_tid: u32) -> Self {
        Self {
            next_tid,
            ..Default::default()
        }
    }

    pub const fn next_tid(&self) -> u32 {
        self.next_tid
    }

    pub fn take_pending_outpoints(
        &mut self,
        outpoints: impl IntoIterator<Item = OutPoint>,
    ) -> Vec<(OutPoint, SpendLookup)> {
        outpoints
            .into_iter()
            .filter_map(|outpoint| {
                self.pending_outpoints
                    .remove(&outpoint)
                    .map(|lookup| (outpoint, lookup))
            })
            .collect()
    }

    pub fn absorb_pending_outpoints(&mut self, outpoints: HashMap<OutPoint, SpendLookup>) {
        self.pending_outpoints.extend(outpoints);
    }

    pub fn evict_committed_outpoints(&mut self, outpoints: impl IntoIterator<Item = OutPoint>) {
        for outpoint in outpoints {
            self.pending_outpoints.remove(&outpoint);
        }
    }

    /// Evict only the exact versions now durable. Younger pending refreshes survive.
    pub fn evict_committed_reuse(
        &mut self,
        updates: impl IntoIterator<Item = ([u8; 32], ReuseEntry)>,
    ) {
        for (key, entry) in updates {
            if self.recent_reuse_entries.get(&key) == Some(&entry) {
                self.recent_reuse_entries.remove(&key);
            }
        }
    }

    pub fn has_recent_reuse_knowledge(&self, key: &[u8; 32]) -> bool {
        self.recent_reuse_entries.contains_key(key)
    }

    pub fn recent_reuse_key_count(&self) -> usize {
        self.recent_reuse_entries.len()
    }

    pub fn set_tweak_workers(&mut self, workers: usize) {
        self.tweak_pool = TweakPool::new(workers.max(1));
    }

    pub fn apply_block(
        &mut self,
        mut block: BlockScanInput,
        lookups: &mut ChunkLookups,
    ) -> anyhow::Result<AppliedBlock> {
        let first_tid = self.next_tid;
        let mut build = BlockBuildBuffers::default();

        // Reuse observations must be ordered, including duplicate keys within this
        // block. Tweak calculation depends only on each transaction's retained
        // inputs after that decision, so it can happen concurrently afterward.
        let mut surviving_outputs = Vec::with_capacity(block.txs.len());
        for tx in &block.txs {
            let mut surviving = Vec::with_capacity(tx.outputs.len());
            for output in &tx.outputs {
                surviving.push(!self.classify_reuse(
                    output.xonly_key,
                    block.height,
                    lookups,
                    &mut build.reuse_updates,
                )?);
            }
            surviving_outputs.push(surviving);
        }
        let tweaks = self.tweak_pool.derive(&mut block.txs, &surviving_outputs)?;
        for ((tx, surviving), tweak) in block.txs.iter().zip(&surviving_outputs).zip(tweaks) {
            self.apply_transaction_spends(block.height, &tx.inputs, lookups, &mut build)?;
            self.register_transaction_outputs(
                first_tid,
                block.block_hash,
                FilteredTx {
                    tx,
                    surviving,
                    tweak,
                },
                lookups,
                &mut build,
            )?;
        }

        self.next_tid = first_tid
            .checked_add(build.p2tr_output_count)
            .ok_or_else(|| anyhow::anyhow!("P2TR tID overflow"))?;

        Ok(AppliedBlock {
            storage_block: StoredLightBlock {
                height: block.height,
                block_hash: block.block_hash,
                previous_block_hash: block.previous_block_hash,
                first_tid,
                p2tr_output_count: build.p2tr_output_count,
                tweaks: build.tweaks,
                outputs: build.outputs,
                spent_tids: btc_data_archive::elias_delta::encode_spent_tids(build.spent_tids)?,
                script_spent_tids: btc_data_archive::elias_delta::encode_spent_tids(
                    build.script_spent_tids,
                )?,
            },
            reuse_updates: build.reuse_updates,
            created_utxos: build.created_utxos,
            spent_utxos: build.spent_utxos,
        })
    }

    fn apply_transaction_spends(
        &mut self,
        block_height: u64,
        inputs: &[TxInputScan],
        lookups: &mut ChunkLookups,
        build: &mut BlockBuildBuffers,
    ) -> anyhow::Result<()> {
        anyhow::ensure!(
            block_height <= u64::from(OutputStatus::MAX_SPENDING_HEIGHT),
            "spending height out of range"
        );
        for input in inputs {
            let Some(spend) = lookups.spends.remove(&input.previous_output) else {
                continue;
            };

            let spent_via_key_path = !input.spends_script_path;
            build.spent_utxos.push(SpentUtxo {
                outpoint: input.previous_output,
                tid: spend.tid,
                eligible: spend.eligible,
                status: OutputStatus::spent(u32::try_from(block_height)?, spent_via_key_path),
            });

            if spent_via_key_path {
                build.spent_tids.push(spend.tid);
            } else {
                build.script_spent_tids.push(spend.tid);
            }
        }
        Ok(())
    }

    fn register_transaction_outputs(
        &mut self,
        first_tid: u32,
        block_hash: BlockHash,
        filtered: FilteredTx<'_>,
        lookups: &mut ChunkLookups,
        build: &mut BlockBuildBuffers,
    ) -> anyhow::Result<()> {
        let FilteredTx {
            tx,
            surviving,
            tweak,
        } = filtered;
        anyhow::ensure!(
            tx.outputs.len() == surviving.len(),
            "reuse filter output count mismatch"
        );
        if tx.outputs.is_empty() {
            return Ok(());
        }
        let eligible = tweak.is_some();
        let output_start = build.outputs.len();
        for (output, &keep) in tx.outputs.iter().zip(surviving) {
            let slot = build.p2tr_output_count;
            build.p2tr_output_count = slot
                .checked_add(1)
                .ok_or_else(|| anyhow::anyhow!("P2TR output count overflow"))?;
            let tid = first_tid
                .checked_add(slot)
                .ok_or_else(|| anyhow::anyhow!("P2TR tID overflow"))?;
            let outpoint = OutPoint {
                txid: tx.txid,
                vout: output.vout,
            };
            let lookup = SpendLookup {
                tid,
                eligible: eligible && keep,
            };
            lookups.spends.insert(outpoint, lookup);
            build.created_utxos.push(CreatedUtxo { outpoint, lookup });

            if lookup.eligible {
                build.outputs.push(StoredOutputEntry {
                    tid,
                    key: OutputKey::new(block_hash, output.xonly_key),
                });
            }
        }

        if !eligible || build.outputs.len() == output_start {
            return Ok(());
        }
        let tweak = tweak
            .ok_or_else(|| anyhow::anyhow!("eligible transaction has no Silent Payment tweak"))?;
        let output_count = u16::try_from(build.outputs.len() - output_start)?;
        build.tweaks.push(TweakEntry {
            output_count,
            tweak,
        });

        Ok(())
    }

    fn classify_reuse(
        &mut self,
        key: [u8; 32],
        height: u64,
        lookups: &ChunkLookups,
        updates: &mut Vec<([u8; 32], ReuseEntry)>,
    ) -> anyhow::Result<bool> {
        if let Some(entry) = self
            .recent_reuse_entries
            .get(&key)
            .or_else(|| lookups.reuse_entries.get(&key))
        {
            return Ok(entry.observe(height)?.omittable(height));
        }
        anyhow::ensure!(
            self.recent_reuse_entries.len() < self.reuse_cache_limit,
            "pending reuse cache limit reached; reduce indexing workload"
        );
        let entry = ReuseEntry::at(height);
        updates.push((key, entry));
        self.recent_reuse_entries.insert(key, entry);
        Ok(entry.omittable(height))
    }
}

/// One transaction after ordered reuse filtering and tweak derivation.
struct FilteredTx<'a> {
    tx: &'a TxScanInput,
    surviving: &'a [bool],
    tweak: Option<TxTweak>,
}

/// Run post-filter tweak derivation in bounded parallel batches. The result order
/// is always the original transaction order, regardless of worker scheduling.
/// No worker reads or writes RocksDB or modifies canonical indexing state.
type TweakResult = anyhow::Result<Option<TxTweak>>;
struct TweakJob {
    index: usize,
    txid: Txid,
    outputs: usize,
    inputs: btc_data_processing::sp_tweak::PreparedScanInputs,
}
impl TweakJob {
    fn compute(self) -> (usize, TweakResult) {
        (
            self.index,
            crate::deferred_tweak::compute_deferred_tweak(self.txid, self.outputs, &self.inputs),
        )
    }
}
struct TweakWork {
    jobs: Vec<TweakJob>,
    results: std::sync::mpsc::Sender<Vec<(usize, TweakResult)>>,
    span: tracing::Span,
}
/// Indexer-local reusable workers. Only owned, already reuse-filtered key
/// material crosses threads; canonical state remains on the indexer thread.
#[derive(Debug)]
struct TweakPool {
    workers: usize,
    sender: Option<std::sync::mpsc::Sender<TweakWork>>,
    threads: Vec<std::thread::JoinHandle<()>>,
}
impl TweakPool {
    fn new(workers: usize) -> Self {
        Self {
            workers,
            sender: None,
            threads: Vec::new(),
        }
    }
    fn start(&mut self) -> anyhow::Result<()> {
        if self.sender.is_some() {
            return Ok(());
        }
        let (sender, receiver) = std::sync::mpsc::channel::<TweakWork>();
        let receiver = std::sync::Arc::new(std::sync::Mutex::new(receiver));
        for id in 0..self.workers {
            let receiver = receiver.clone();
            self.threads.push(
                std::thread::Builder::new()
                    .name(format!("sp-tweak-{id}"))
                    .spawn(move || loop {
                        let work = match receiver.lock() {
                            Ok(rx) => rx.recv(),
                            Err(_) => break,
                        };
                        let Ok(work) = work else {
                            break;
                        };
                        let results = work
                            .span
                            .in_scope(|| work.jobs.into_iter().map(TweakJob::compute).collect());
                        if work.results.send(results).is_err() {
                            break;
                        }
                    })?,
            );
        }
        self.sender = Some(sender);
        Ok(())
    }
    fn derive(
        &mut self,
        transactions: &mut [TxScanInput],
        surviving_outputs: &[Vec<bool>],
    ) -> anyhow::Result<Vec<Option<TxTweak>>> {
        let _span = tracing::debug_span!(target: "btc_data_profile", "derive_tweaks", transactions = transactions.len()).entered();
        anyhow::ensure!(self.workers > 0, "tweak worker count must be positive");
        anyhow::ensure!(
            transactions.len() == surviving_outputs.len(),
            "reuse filter transaction count mismatch"
        );
        let mut results = vec![None; transactions.len()];
        let mut jobs = Vec::new();
        for (index, (tx, surviving)) in transactions.iter_mut().zip(surviving_outputs).enumerate() {
            anyhow::ensure!(
                tx.outputs.len() == surviving.len(),
                "reuse filter output count mismatch"
            );
            if !surviving.iter().any(|keep| *keep) {
                continue;
            }
            if let Some(inputs) = tx.deferred_tweak_inputs.take() {
                jobs.push(TweakJob {
                    index,
                    txid: tx.txid,
                    outputs: tx.outputs.len(),
                    inputs,
                });
            } else {
                results[index] = tx.silent_payment_tweak;
            }
        }
        if self.workers == 1 || jobs.len() <= 1 {
            for (index, result) in jobs.into_iter().map(TweakJob::compute) {
                results[index] = result?;
            }
            return Ok(results);
        }
        self.start()?;
        let batch_size = jobs.len().div_ceil(self.workers);
        let (sender, receiver) = std::sync::mpsc::channel();
        let mut jobs = jobs.into_iter();
        let mut batches = 0;
        loop {
            let batch: Vec<_> = jobs.by_ref().take(batch_size).collect();
            if batch.is_empty() {
                break;
            }
            self.sender
                .as_ref()
                .expect("started pool")
                .send(TweakWork {
                    jobs: batch,
                    results: sender.clone(),
                    span: tracing::debug_span!(target: "btc_data_profile", "tweak_worker"),
                })
                .map_err(|_| anyhow::anyhow!("tweak worker queue closed"))?;
            batches += 1;
        }
        drop(sender);
        // Drain all work, even if an individual derivation failed. No later
        // block can start with old work still resident in the pool.
        let mut error = None;
        for _ in 0..batches {
            for (index, result) in receiver
                .recv()
                .map_err(|_| anyhow::anyhow!("tweak derivation worker failed"))?
            {
                match result {
                    Ok(value) => results[index] = value,
                    Err(err) => {
                        error.get_or_insert(err);
                    }
                }
            }
        }
        error.map_or(Ok(results), Err)
    }
}
impl Drop for TweakPool {
    fn drop(&mut self) {
        self.sender.take();
        for thread in self.threads.drain(..) {
            let _ = thread.join();
        }
    }
}

#[cfg(test)]
fn derive_filtered_tweaks_with_workers(
    transactions: &[TxScanInput],
    surviving_outputs: &[Vec<bool>],
    worker_count: usize,
) -> anyhow::Result<Vec<Option<TxTweak>>> {
    TweakPool::new(worker_count).derive(&mut transactions.to_vec(), surviving_outputs)
}

#[derive(Default)]
struct BlockBuildBuffers {
    p2tr_output_count: u32,
    outputs: Vec<StoredOutputEntry>,

    spent_tids: Vec<u32>,
    script_spent_tids: Vec<u32>,
    tweaks: Vec<TweakEntry>,
    reuse_updates: Vec<([u8; 32], ReuseEntry)>,
    created_utxos: Vec<CreatedUtxo>,
    spent_utxos: Vec<SpentUtxo>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use bitcoin::hashes::Hash;

    fn txid(byte: u8) -> Txid {
        bitcoin::Txid::from_byte_array([byte; 32])
    }

    use crate::test_tweak::tweak;

    fn creation(height: u64, key: [u8; 32]) -> BlockScanInput {
        BlockScanInput {
            height,
            block_hash: bitcoin::BlockHash::from_byte_array([height as u8; 32]),
            previous_block_hash: bitcoin::BlockHash::from_byte_array(
                [height.saturating_sub(1) as u8; 32],
            ),
            txs: vec![TxScanInput {
                txid: txid(height as u8),
                inputs: Vec::new(),
                outputs: vec![TxOutputScan {
                    vout: 0,
                    xonly_key: key,
                }],
                silent_payment_tweak: Some(tweak(1)),
                deferred_tweak_inputs: None,
            }],
        }
    }

    #[test]
    fn filtered_tweak_workers_preserve_transaction_order_and_skip_reused_outputs() {
        let txs: Vec<_> = (1..=12)
            .map(|i| TxScanInput {
                txid: txid(i),
                inputs: vec![],
                outputs: vec![TxOutputScan {
                    vout: 0,
                    xonly_key: [i; 32],
                }],
                silent_payment_tweak: Some(tweak(i)),
                deferred_tweak_inputs: None,
            })
            .collect();
        let surviving: Vec<Vec<bool>> = (0..txs.len()).map(|i| vec![i % 3 != 0]).collect();
        let expected: Vec<_> = txs
            .iter()
            .enumerate()
            .map(|(i, tx)| {
                if i % 3 != 0 {
                    tx.silent_payment_tweak
                } else {
                    None
                }
            })
            .collect();
        for workers in [1, 2, 3, 4, 8, 16] {
            assert_eq!(
                derive_filtered_tweaks_with_workers(&txs, &surviving, workers).unwrap(),
                expected
            );
        }
        let mut invalid = surviving.clone();
        invalid[1].clear();
        assert!(derive_filtered_tweaks_with_workers(&txs, &invalid, 4).is_err());
        assert!(derive_filtered_tweaks_with_workers(&txs, &surviving, 0).is_err());
    }

    #[test]
    fn deferred_tweak_workers_are_reused_and_match_serial_results() {
        let txs: Vec<_> = (1..=8)
            .map(|id| {
                let mut tx = creation(100, [id; 32]).txs.remove(0);
                tx.txid = txid(id);
                tx.silent_payment_tweak = None;
                let secret = bitcoin::secp256k1::SecretKey::from_slice(&[id; 32]).unwrap();
                let (key, _) = secret
                    .public_key(&bitcoin::secp256k1::Secp256k1::new())
                    .x_only_public_key();
                let context = btc_data_processing::sp_tweak::TxInputContext {
                    previous_output: OutPoint {
                        txid: txid(id),
                        vout: 0,
                    },
                    script_sig: std::borrow::Cow::Borrowed(&[]),
                    witness: vec![std::borrow::Cow::Borrowed(&[1; 64])],
                    prevout: Some(btc_data_processing::script_classify::ScriptKind::P2tr {
                        xonly_key: key.serialize(),
                    }),
                };
                tx.deferred_tweak_inputs =
                    Some(btc_data_processing::sp_tweak::prepare_scan_inputs([
                        &context,
                    ]));
                tx
            })
            .collect();
        let surviving = vec![vec![true]; txs.len()];
        let mut pool = TweakPool::new(2);
        let expected = TweakPool::new(1)
            .derive(&mut txs.clone(), &surviving)
            .unwrap();
        assert!(expected.iter().all(Option::is_some));
        assert_eq!(pool.derive(&mut txs.clone(), &surviving).unwrap(), expected);
        let ids: Vec<_> = pool
            .threads
            .iter()
            .map(|worker| worker.thread().id())
            .collect();
        assert_eq!(ids.len(), 2);
        assert_eq!(pool.derive(&mut txs.clone(), &surviving).unwrap(), expected);
        assert_eq!(
            pool.threads
                .iter()
                .map(|worker| worker.thread().id())
                .collect::<Vec<_>>(),
            ids
        );
    }

    #[test]
    fn post_filter_parallel_tweaks_preserve_canonical_archive_and_slots() {
        let mut block = creation(100, [1; 32]);
        for (i, key) in [2u8, 3, 4, 5].into_iter().enumerate() {
            let mut tx = creation(101 + i as u64, [key; 32]).txs.remove(0);
            tx.txid = txid(key);
            tx.silent_payment_tweak = Some(tweak(key));
            block.txs.push(tx);
        }
        let mut state = P2trIndexerState::new();
        let applied = state
            .apply_block(block, &mut ChunkLookups::default())
            .unwrap();
        assert_eq!(applied.storage_block.p2tr_output_count, 5);
        assert_eq!(applied.storage_block.outputs.len(), 5);
        for (slot, created) in applied.created_utxos.iter().enumerate() {
            assert_eq!(created.lookup.tid, slot as u32);
            assert!(created.lookup.eligible);
        }
        assert_eq!(applied.storage_block.tweaks.len(), 5);
    }

    #[test]
    fn tids_start_at_zero_and_count_all_p2tr_outputs() {
        let mut state = P2trIndexerState::new();
        let applied = state
            .apply_block(creation(1, [1; 32]), &mut ChunkLookups::default())
            .unwrap();
        assert_eq!(applied.storage_block.first_tid, 0);
        assert_eq!(applied.created_utxos[0].lookup.tid, 0);
        assert_eq!(state.next_tid(), 1);
    }

    #[test]
    fn ineligible_p2tr_outputs_still_consume_tids() {
        let mut state = P2trIndexerState::new();
        let mut block = creation(1, [9; 32]);
        block.txs[0].silent_payment_tweak = None;
        let applied = state
            .apply_block(block, &mut ChunkLookups::default())
            .unwrap();
        assert_eq!(applied.storage_block.first_tid, 0);
        assert_eq!(applied.storage_block.p2tr_output_count, 1);
        assert!(applied.storage_block.outputs.is_empty());
        assert_eq!(applied.created_utxos[0].lookup.tid, 0);
        assert!(!applied.created_utxos[0].lookup.eligible);
        assert_eq!(state.next_tid(), 1);
    }

    #[test]
    fn midchain_origin_ignores_preorigin_spends_and_tracks_new_domain() {
        let mut state = P2trIndexerState::new();
        let mut lookups = ChunkLookups::default();
        let old = OutPoint {
            txid: txid(99),
            vout: 7,
        };
        let mut first = creation(500_000, [7; 32]);
        first.txs[0].inputs.push(TxInputScan {
            previous_output: old,
            spends_script_path: false,
        });
        let applied = state.apply_block(first, &mut lookups).unwrap();
        assert_eq!(applied.storage_block.first_tid, 0);
        assert!(applied.storage_block.spent_tids.is_empty());
        assert!(applied.spent_utxos.is_empty());
        let outpoint = applied.created_utxos[0].outpoint;
        let mut later = creation(500_001, [8; 32]);
        later.txs[0].inputs = vec![
            TxInputScan {
                previous_output: old,
                spends_script_path: false,
            },
            TxInputScan {
                previous_output: outpoint,
                spends_script_path: false,
            },
        ];
        let spent = state.apply_block(later, &mut lookups).unwrap();
        assert_eq!(spent.storage_block.first_tid, 1);
        assert_eq!(
            btc_data_archive::elias_delta::decode_spent_tids(&spent.storage_block.spent_tids, 1)
                .unwrap(),
            [0]
        );
        assert_eq!(spent.spent_utxos[0].tid, 0);
    }
    #[test]
    fn stores_script_path_spent_tids_separately() {
        let mut state = P2trIndexerState::new();
        let mut lookups = ChunkLookups::default();
        let created = state
            .apply_block(creation(1, [1; 32]), &mut lookups)
            .unwrap();
        let outpoint = created.created_utxos[0].outpoint;
        let spend = state
            .apply_block(
                BlockScanInput {
                    height: 2,
                    block_hash: bitcoin::BlockHash::from_byte_array([2; 32]),
                    previous_block_hash: bitcoin::BlockHash::from_byte_array([1; 32]),
                    txs: vec![TxScanInput {
                        txid: txid(2),
                        inputs: vec![TxInputScan {
                            previous_output: outpoint,
                            spends_script_path: true,
                        }],
                        outputs: Vec::new(),
                        silent_payment_tweak: None,
                        deferred_tweak_inputs: None,
                    }],
                },
                &mut lookups,
            )
            .unwrap();
        assert!(spend.storage_block.spent_tids.is_empty());
        assert_eq!(
            btc_data_archive::elias_delta::decode_spent_tids(
                &spend.storage_block.script_spent_tids,
                1
            )
            .unwrap(),
            [0]
        );
        assert!(!spend.spent_utxos[0].status.spent_via_key_path());
    }

    #[test]
    fn key_path_spend_records_canonical_tid() {
        let mut state = P2trIndexerState::new();
        let mut lookups = ChunkLookups::default();
        let created = state
            .apply_block(creation(1, [1; 32]), &mut lookups)
            .unwrap();
        let outpoint = created.created_utxos[0].outpoint;
        let spend = state
            .apply_block(
                BlockScanInput {
                    height: 2,
                    block_hash: bitcoin::BlockHash::from_byte_array([2; 32]),
                    previous_block_hash: bitcoin::BlockHash::from_byte_array([1; 32]),
                    txs: vec![TxScanInput {
                        txid: txid(2),
                        inputs: vec![TxInputScan {
                            previous_output: outpoint,
                            spends_script_path: false,
                        }],
                        outputs: Vec::new(),
                        silent_payment_tweak: None,
                        deferred_tweak_inputs: None,
                    }],
                },
                &mut lookups,
            )
            .unwrap();
        assert_eq!(
            btc_data_archive::elias_delta::decode_spent_tids(&spend.storage_block.spent_tids, 1)
                .unwrap(),
            [0]
        );
    }

    #[test]
    fn permanent_first_seen_boundaries_restart_and_pending_eviction() {
        let key = [3; 32];
        let mut state = P2trIndexerState::new();
        let mut updates = Vec::new();
        let empty = ChunkLookups::default();
        for (height, expected) in [
            (100, false),
            (100, false),
            (1107, false),
            (1108, true),
            (2116, true),
            (3125, true),
        ] {
            assert_eq!(
                state
                    .classify_reuse(key, height, &empty, &mut updates)
                    .unwrap(),
                expected
            );
        }
        assert_eq!(updates.len(), 1);
        state.evict_committed_reuse([(key, ReuseEntry::at(100))]);
        assert_eq!(state.recent_reuse_key_count(), 0);
        state.evict_committed_reuse(updates.clone());
        assert_eq!(state.recent_reuse_key_count(), 0);
        let durable = ChunkLookups::new([], [(key, ReuseEntry::at(100))]);
        let mut durable_updates = Vec::new();
        assert!(state
            .classify_reuse(key, 1108, &durable, &mut durable_updates)
            .unwrap());
        assert!(durable_updates.is_empty());
        assert_eq!(state.recent_reuse_key_count(), 0);
        assert!(state
            .classify_reuse(key, 99, &durable, &mut Vec::new())
            .is_err());
        let mut restarted = P2trIndexerState::new();
        assert!(restarted
            .classify_reuse(key, 2116, &durable, &mut Vec::new())
            .unwrap());
    }

    #[test]
    fn capacity_never_discards_uncommitted_knowledge() {
        let mut state = P2trIndexerState {
            reuse_cache_limit: 1,
            ..Default::default()
        };
        let empty = ChunkLookups::default();
        let mut updates = Vec::new();
        state
            .classify_reuse([1; 32], 100, &empty, &mut updates)
            .unwrap();
        assert!(state
            .classify_reuse([1; 32], 1109, &empty, &mut updates)
            .unwrap());
        assert!(state
            .classify_reuse([2; 32], 1109, &empty, &mut updates)
            .is_err());
        state.evict_committed_reuse([updates[0]]);
        assert_eq!(state.recent_reuse_key_count(), 0);
    }

    #[test]
    fn duplicate_key_race_keeps_both_candidates_until_the_threshold() {
        let key = [3; 32];
        let mut block = creation(100, key);
        let mut duplicate = block.txs[0].clone();
        duplicate.txid = txid(99);
        block.txs.insert(0, duplicate);
        let mut state = P2trIndexerState::new();
        let mut lookups = ChunkLookups::default();
        let applied = state.apply_block(block, &mut lookups).unwrap();
        assert_eq!(applied.storage_block.outputs.len(), 2);
        assert_eq!(applied.storage_block.tweaks.len(), 2);
        assert_eq!(applied.created_utxos.len(), 2);
        assert!(applied.created_utxos[0].lookup.eligible);
        assert!(applied.created_utxos[1].lookup.eligible);
        let young = state
            .apply_block(creation(1107, key), &mut lookups)
            .unwrap();
        assert_eq!(young.storage_block.outputs.len(), 1);
        let mature = state
            .apply_block(creation(1108, key), &mut lookups)
            .unwrap();
        assert!(mature.storage_block.outputs.is_empty());
        assert_eq!(mature.storage_block.p2tr_output_count, 1);
        let much_later = state
            .apply_block(creation(2116, key), &mut lookups)
            .unwrap();
        assert!(much_later.storage_block.outputs.is_empty());
        assert!(much_later.storage_block.tweaks.is_empty());
        assert_eq!(much_later.created_utxos.len(), 1);
        assert!(!much_later.created_utxos[0].lookup.eligible);
    }

    #[test]
    fn mixed_reuse_group_removes_only_the_reused_candidate() {
        let old = [3; 32];
        let fresh = [4; 32];
        let mut block = creation(1108, old);
        let mut later = block.txs[0].outputs[0].clone();
        later.vout = 1;
        later.xonly_key = fresh;
        block.txs[0].outputs.push(later);
        let applied = P2trIndexerState::new()
            .apply_block(
                block,
                &mut ChunkLookups::new([], [(old, ReuseEntry::at(100))]),
            )
            .unwrap();
        assert_eq!(applied.storage_block.outputs.len(), 1);
        assert_eq!(applied.storage_block.p2tr_output_count, 2);
        assert_eq!(applied.storage_block.outputs[0].tid, 1);
        assert!(!applied.created_utxos[0].lookup.eligible);
        assert!(applied.created_utxos[1].lookup.eligible);
        assert_eq!(applied.storage_block.tweaks[0].output_count, 1);
    }

    #[test]
    fn seven_day_reuse_is_unscannable_but_its_key_spend_is_recorded() {
        let mut state = P2trIndexerState::new();
        let key = [3; 32];
        state
            .apply_block(creation(100, key), &mut ChunkLookups::default())
            .unwrap();
        let mut lookups = ChunkLookups::new([], [(key, ReuseEntry::at(100))]);
        let reused = state
            .apply_block(creation(1108, key), &mut lookups)
            .unwrap();
        assert!(reused.storage_block.outputs.is_empty());
        assert!(reused.storage_block.tweaks.is_empty());
        assert_eq!(reused.storage_block.p2tr_output_count, 1);
        assert_eq!(reused.created_utxos.len(), 1);
        assert!(!reused.created_utxos[0].lookup.eligible);
        let mut spending = creation(1109, [8; 32]);
        spending.txs[0].inputs.push(TxInputScan {
            previous_output: reused.created_utxos[0].outpoint,
            spends_script_path: false,
        });
        let spent = state.apply_block(spending, &mut lookups).unwrap();
        assert_eq!(
            btc_data_archive::elias_delta::decode_spent_tids(&spent.storage_block.spent_tids, 1)
                .unwrap(),
            [reused.created_utxos[0].lookup.tid]
        );
        assert!(spent.storage_block.script_spent_tids.is_empty());
    }
    #[test]
    fn deferred_tweak_is_not_computed_for_fully_reused_transaction() {
        use std::borrow::Cow;

        let old_key = [9; 32];
        let missing_prevout = btc_data_processing::sp_tweak::TxInputContext {
            previous_output: OutPoint {
                txid: txid(33),
                vout: 1,
            },
            script_sig: Cow::Owned(vec![]),
            witness: vec![],
            prevout: None,
        };
        let mut block = creation(1108, old_key);
        block.txs[0].silent_payment_tweak = None;
        block.txs[0].deferred_tweak_inputs =
            Some(btc_data_processing::sp_tweak::prepare_scan_inputs([
                &missing_prevout,
            ]));
        let mut state = P2trIndexerState::new();
        let discarded = state
            .apply_block(
                block.clone(),
                &mut ChunkLookups::new([], [(old_key, ReuseEntry::at(100))]),
            )
            .unwrap();
        assert_eq!(discarded.storage_block.p2tr_output_count, 1);
        assert!(discarded.storage_block.tweaks.is_empty());
        assert!(discarded.storage_block.outputs.is_empty());

        // The same missing input must still fail for a newly observed output:
        // avoiding tweak work must not weaken validation for surviving outputs.
        block.txs[0].outputs[0].xonly_key = [10; 32];
        assert!(P2trIndexerState::new()
            .apply_block(block, &mut ChunkLookups::default())
            .is_err());
    }

    #[test]
    fn stored_output_tids_preserve_ineligible_transaction_gaps() {
        let mut block = creation(1, [1; 32]);
        let mut ineligible = block.txs[0].clone();
        ineligible.txid = txid(2);
        ineligible.silent_payment_tweak = None;
        let mut later = block.txs[0].clone();
        later.txid = txid(3);
        block.txs.extend([ineligible, later]);
        let mut state = P2trIndexerState::restore_at_next_tid(100);
        let applied = state
            .apply_block(block, &mut ChunkLookups::default())
            .unwrap();
        assert_eq!(applied.storage_block.p2tr_output_count, 3);
        assert_eq!(
            applied
                .storage_block
                .outputs
                .iter()
                .map(|output| output.tid)
                .collect::<Vec<_>>(),
            vec![100, 102]
        );
        assert_eq!(
            applied
                .created_utxos
                .iter()
                .map(|output| output.lookup.tid)
                .collect::<Vec<_>>(),
            vec![100, 101, 102]
        );
        assert!(!applied.created_utxos[1].lookup.eligible);
    }
}
