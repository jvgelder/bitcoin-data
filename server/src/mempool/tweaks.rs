//! Snapshot-scoped BIP352 derivation. Missing prevouts never imply ineligibility.
use crate::mempool::{MempoolRead, TemplateEntry};
use crate::model::MempoolOutput;
use anyhow::{ensure, Context};
use async_trait::async_trait;
use bitcoin::OutPoint;
use btc_data_core::types::TxTweak;
use btc_data_processing::script_classify::{classify_script, ScriptKind};
use btc_data_processing::sp_tweak::{
    compute_tx_scan_point, ScanPointIneligibleReason, ScanPointStatus, TxInputContext,
};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::Arc,
};

pub(super) const MAX_RAW_TRANSACTION_BYTES: usize = 4_000_000;
const MAX_WORK_BYTES: usize = 64 * 1024 * 1024;
const MAX_INPUTS: usize = 50_000;
const MAX_CONFIRMED_PREVOUTS: usize = 20_000;
const PREVOUT_BATCH_SIZE: usize = 128;
const MAX_CANDIDATES: usize = 20_000;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TweakOutcome {
    Computed(TxTweak),
    NoTaprootOutputs,
    Ineligible(ScanPointIneligibleReason),
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PreparedTweak {
    pub wtxid: String,
    pub outcome: TweakOutcome,
    pub outputs: Vec<MempoolOutput>,
}

#[derive(Clone, Debug)]
pub struct TweakBatch {
    pub tip_hash: String,
    pub mempool_sequence: u64,
    pub entries: BTreeMap<String, PreparedTweak>,
}

#[async_trait]
pub(super) trait TweakSource: Send + Sync {
    /// Ordered chain-only UTXO lookups, tied to read.tip_hash. Missing prevouts fail.
    async fn confirmed_scripts(
        &self,
        outpoints: &[OutPoint],
        read: &MempoolRead,
    ) -> anyhow::Result<Vec<Vec<u8>>>;
    /// Recheck the chain tip before publishing the observed template results.
    async fn validate(&self, read: &MempoolRead) -> anyhow::Result<()>;
}

#[derive(Default)]
pub(super) struct TweakPreparationWork {
    bytes: usize,
    inputs: usize,
}
impl TweakPreparationWork {
    fn charge_bytes(&mut self, count: usize) -> anyhow::Result<()> {
        self.bytes = self
            .bytes
            .checked_add(count)
            .context("tweak byte accounting overflow")?;
        ensure!(
            self.bytes <= MAX_WORK_BYTES,
            "mempool tweak byte limit exceeded"
        );
        Ok(())
    }
    pub(super) fn charge_entry(&mut self, entry: &TemplateEntry) -> anyhow::Result<()> {
        self.charge_bytes(entry.raw_bytes)?;
        self.inputs = self
            .inputs
            .checked_add(entry.transaction().input.len())
            .context("tweak input accounting overflow")?;
        ensure!(
            self.inputs <= MAX_INPUTS,
            "mempool tweak input work limit exceeded"
        );
        Ok(())
    }
    fn charge_transactions(&mut self, read: &MempoolRead) -> anyhow::Result<()> {
        ensure!(
            read.order.len() == read.entries.len(),
            "invalid template transaction count"
        );
        let mut seen = BTreeSet::new();
        for id in &read.order {
            let entry = read
                .entries
                .get(id)
                .context("transaction missing from mempool metadata")?;
            ensure!(
                seen.insert(id) && entry.txid == *id,
                "raw transaction txid mismatch or duplicate"
            );
            self.charge_entry(entry)?;
        }
        Ok(())
    }
}

/// Resolve each distinct confirmed input once, with bounded requests and memory.
/// Transactions with no Taproot outputs never need prevout scripts.
async fn load_confirmed_prevouts(
    read: &MempoolRead,
    source: &dyn TweakSource,
    work: &mut TweakPreparationWork,
    previous: Option<&TweakBatch>,
) -> anyhow::Result<BTreeMap<OutPoint, ScriptKind>> {
    let mut outpoints = BTreeSet::new();
    for entry in read.entries.values() {
        if cached_tweak(previous, entry).is_some() {
            continue;
        }
        let tx = entry.transaction();
        if tx
            .output
            .iter()
            .any(|output| output.script_pubkey.is_p2tr())
        {
            for input in &tx.input {
                if !read.entries.contains_key(&input.previous_output.txid) {
                    outpoints.insert(input.previous_output);
                    ensure!(
                        outpoints.len() <= MAX_CONFIRMED_PREVOUTS,
                        "mempool tweak RPC work limit exceeded"
                    );
                }
            }
        }
    }
    let outpoints: Vec<_> = outpoints.into_iter().collect();
    let mut prevouts = BTreeMap::new();
    for batch in outpoints.chunks(PREVOUT_BATCH_SIZE) {
        let results = source.confirmed_scripts(batch, read).await?;
        ensure!(
            results.len() == batch.len(),
            "confirmed prevout response count mismatch"
        );
        for (outpoint, script) in batch.iter().copied().zip(results) {
            ensure!(script.len() <= 10_000, "prevout script limit exceeded");
            work.charge_bytes(script.len())?;
            prevouts.insert(outpoint, classify_script(&script));
        }
    }
    Ok(prevouts)
}

/// Resolve one candidate's prevouts, compute the scan point and fingerprint outputs.
fn prepare_one_tweak(
    id: &bitcoin::Txid,
    read: &MempoolRead,
    confirmed_prevouts: &BTreeMap<OutPoint, ScriptKind>,
) -> anyhow::Result<PreparedTweak> {
    let metadata = read
        .entries
        .get(id)
        .context("selected transaction absent from metadata")?;
    let tx = metadata.transaction();
    let outcome = if !tx.output.iter().any(|out| out.script_pubkey.is_p2tr()) {
        TweakOutcome::NoTaprootOutputs
    } else {
        let inputs = tx
            .input
            .iter()
            .map(|input| {
                let parent_id = input.previous_output.txid;
                let kind = if let Some(parent) = read.entries.get(&parent_id) {
                    let script = parent
                        .transaction()
                        .output
                        .get(input.previous_output.vout as usize)
                        .context("unconfirmed parent vout out of range")?
                        .script_pubkey
                        .as_bytes();
                    ensure!(script.len() <= 10_000, "prevout script limit exceeded");
                    classify_script(script)
                } else {
                    *confirmed_prevouts
                        .get(&input.previous_output)
                        .context("confirmed prevout missing; refusing partial tweak")?
                };
                Ok(TxInputContext::borrowed(input, Some(kind)))
            })
            .collect::<anyhow::Result<Vec<_>>>()?;
        match compute_tx_scan_point(&inputs)? {
            ScanPointStatus::Computed(point) => TweakOutcome::Computed(point),
            ScanPointStatus::Ineligible { reason } => TweakOutcome::Ineligible(reason),
            ScanPointStatus::MissingPrevout { .. } => {
                anyhow::bail!("incomplete mempool prevout context")
            }
        }
    };
    let outputs = if let TweakOutcome::Computed(point) = &outcome {
        let hasher =
            btc_data_core::hash_domains::mempool_output_hasher().with_prefix(point.as_bytes());
        tx.output
            .iter()
            .enumerate()
            .filter(|(_, output)| output.script_pubkey.is_p2tr())
            .map(|(vout, output)| MempoolOutput {
                vout: vout as u32,
                value_sat: output.value.to_sat(),
                fingerprint: hasher.digest_16(&[&output.script_pubkey.as_bytes()[2..]]),
            })
            .collect::<Vec<_>>()
    } else {
        Vec::new()
    };
    Ok(PreparedTweak {
        wtxid: metadata.wtxid.to_string(),
        outcome,
        outputs,
    })
}

/// Cache only the previous validated observation, on the same chain tip. Both
/// txid and wtxid must match, so witness replacements never reuse scan data.
fn cached_tweak<'a>(
    previous: Option<&'a TweakBatch>,
    entry: &TemplateEntry,
) -> Option<&'a PreparedTweak> {
    previous?
        .entries
        .get(&entry.txid.to_string())
        .filter(|tweak| tweak.wtxid == entry.wtxid.to_string())
}

/// Prepare scan data for one independently validated mempool observation.
/// Transaction bodies supplied by getblocktemplate are reused for dependent inputs.
pub(super) async fn prepare_mempool_tweaks(
    read: &Arc<MempoolRead>,
    source: &dyn TweakSource,
    permit: tokio::sync::OwnedSemaphorePermit,
    previous: Option<Arc<TweakBatch>>,
) -> anyhow::Result<Arc<TweakBatch>> {
    ensure!(
        read.order.len() <= MAX_CANDIDATES,
        "mempool tweak candidate limit exceeded"
    );
    let mut work = TweakPreparationWork::default();
    work.charge_transactions(read)?;
    let previous = previous.filter(|batch| batch.tip_hash == read.tip_hash);
    let confirmed_prevouts =
        load_confirmed_prevouts(read, source, &mut work, previous.as_deref()).await?;
    let observation = Arc::clone(read);
    let entries = tokio::task::spawn_blocking(move || {
        // Cancellation of the awaiting task must not release the worker slot.
        let _permit = permit;
        let read = &*observation;
        let mut entries = BTreeMap::new();
        let mut output_count = 0usize;
        for id in &read.order {
            let prepared = match cached_tweak(previous.as_deref(), &read.entries[id]) {
                Some(tweak) => tweak.clone(),
                None => prepare_one_tweak(id, read, &confirmed_prevouts)?,
            };
            output_count += prepared.outputs.len();
            ensure!(
                output_count <= 100_000,
                "mempool match output limit exceeded"
            );
            entries.insert(id.to_string(), prepared);
        }
        Ok::<_, anyhow::Error>(entries)
    })
    .await??;
    source.validate(read).await?;
    Ok(Arc::new(TweakBatch {
        tip_hash: read.tip_hash.clone(),
        mempool_sequence: read.sequence,
        entries,
    }))
}

#[cfg(test)]
#[path = "tweaks_tests.rs"]
mod tests;
