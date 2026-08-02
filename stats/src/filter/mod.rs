//! Offline filter statistics over full blocks and undo data.
//!
//! For every P2TR output created in `[start, end]` the scan records four
//! candidate exclusion flags:
//!
//! * `N` — the creating transaction is not Silent Payments (BIP352) eligible
//!   (coinbase, no eligible inputs, witness v2+ input, invalid aggregate);
//! * `V` — the output value is below `low_value_sats`;
//! * `R` — the output key was already seen within `reuse_window_blocks`;
//! * `S` — the output is spent via the Taproot script path at or before
//!   `observe_until`.
//!
//! The report gives per-flag counts and, for all 16 filter combinations, the
//! outputs and tweaks that would remain. Byte figures use a simple full-key
//! model (32 bytes per output, 33 per tweak); they are not production
//! LightBlock sizes. Eligibility and script classification are the production
//! light-server functions.

use anyhow::{ensure, Context, Result};
use bitcoin::Txid;
use bitcoin::{hashes::Hash, Block};
use btc_data_processing::script_classify::{classify_script, extract_p2tr_xonly, ScriptKind};
use btc_data_processing::sp_tweak::{
    compute_tx_scan_point, ScanPointIneligibleReason, ScanPointStatus, TxInputContext,
};
use btc_data_processing::taproot::is_p2tr_script_path_spend_parts;
use btc_data_sources::block::BlockSpentTxOuts;
use serde::Serialize;
use std::{borrow::Cow, collections::HashMap, io::Write};

pub const NON_ELIGIBLE: u8 = 1;
pub const LOW_VALUE: u8 = 2;
pub const REUSED: u8 = 4;
pub const SCRIPT_PATH: u8 = 8;
/// Filter flags in mask order with their single-letter labels.
pub const FILTERS: [(char, u8); 4] = [
    ('N', NON_ELIGIBLE),
    ('V', LOW_VALUE),
    ('R', REUSED),
    ('S', SCRIPT_PATH),
];
pub const COMBINATIONS: usize = 16;

/// Label for a filter combination, e.g. `none`, `N`, `N+V+S`.
pub fn mask_label(mask: u8) -> String {
    let parts: Vec<String> = FILTERS
        .iter()
        .filter(|(_, bit)| mask & bit != 0)
        .map(|(c, _)| c.to_string())
        .collect();
    if parts.is_empty() {
        "none".into()
    } else {
        parts.join("+")
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Eligibility {
    Eligible,
    Coinbase,
    NoEligibleInputs,
    WitnessVersionGreaterThanOne,
    NotSilentPaymentsAggregate,
}

impl Eligibility {
    pub const ALL: [Eligibility; 5] = [
        Eligibility::Eligible,
        Eligibility::Coinbase,
        Eligibility::NoEligibleInputs,
        Eligibility::WitnessVersionGreaterThanOne,
        Eligibility::NotSilentPaymentsAggregate,
    ];
    fn index(self) -> usize {
        Self::ALL.iter().position(|e| *e == self).unwrap_or(0)
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct FilterConfig {
    pub start: u64,
    /// Last creation height measured.
    pub end: u64,
    /// Spends are observed through this height (>= `end`).
    pub observe_until: u64,
    pub low_value_sats: u64,
    /// Ascending value bucket boundaries for the value histogram.
    pub value_thresholds: Vec<u64>,
    /// A key counts as reused if seen this many blocks before or less (0 = same block).
    pub reuse_window_blocks: u64,
    /// Fail rather than grow beyond this many unspent tracked outputs.
    pub max_tracked_outputs: usize,
}

impl FilterConfig {
    pub fn validate(&self) -> Result<()> {
        ensure!(self.start <= self.end, "start must not exceed end");
        ensure!(
            self.end <= self.observe_until,
            "observe_until must be at least end"
        );
        ensure!(
            self.end - self.start < u64::from(u32::MAX),
            "creation range too large"
        );
        ensure!(
            self.value_thresholds.windows(2).all(|w| w[0] < w[1]),
            "value thresholds must be strictly ascending"
        );
        ensure!(
            self.max_tracked_outputs > 0,
            "max_tracked_outputs must be positive"
        );
        Ok(())
    }
}

struct TxRecord {
    height_offset: u32,
    eligibility: Eligibility,
    /// Bit `m` set when an output survives filter combination `m`.
    retained: u16,
}

#[derive(Clone, Copy)]
struct OutputRecord {
    tx: u32,
    flags: u8,
}

/// Streaming accumulator; feed consecutive blocks, then call [`FilterStats::finish`].
pub struct FilterStats {
    config: FilterConfig,
    next_height: u64,
    previous_hash: Option<[u8; 32]>,
    txs: Vec<TxRecord>,
    finished: Vec<OutputRecord>,
    tracked: HashMap<(Txid, u32), OutputRecord>,
    last_seen: HashMap<[u8; 32], u64>,
    value_buckets: Vec<u64>,
    eligibility_txs: [u64; 5],
    eligibility_outputs: [u64; 5],
    key_path_spends: u64,
    script_path_spends: u64,
}

impl FilterStats {
    pub fn new(config: FilterConfig) -> Result<Self> {
        config.validate()?;
        Ok(Self {
            next_height: config.start,
            value_buckets: vec![0; config.value_thresholds.len() + 1],
            config,
            previous_hash: None,
            txs: Vec::new(),
            finished: Vec::new(),
            tracked: HashMap::new(),
            last_seen: HashMap::new(),
            eligibility_txs: [0; 5],
            eligibility_outputs: [0; 5],
            key_path_spends: 0,
            script_path_spends: 0,
        })
    }

    pub fn next_height(&self) -> u64 {
        self.next_height
    }

    pub fn is_done(&self) -> bool {
        self.next_height > self.config.observe_until
    }

    pub fn tracked_outputs(&self) -> usize {
        self.tracked.len()
    }

    /// Process the next block. `undo` must align with `block.txdata[1..]`.
    pub fn process_block(
        &mut self,
        height: u64,
        block: &Block,
        undo: Option<&BlockSpentTxOuts>,
    ) -> Result<()> {
        ensure!(
            height == self.next_height && !self.is_done(),
            "expected block {} next, got {height}",
            self.next_height
        );
        let prev = block.header.prev_blockhash.to_byte_array();
        if let Some(expected) = self.previous_hash {
            ensure!(
                prev == expected,
                "block {height} does not connect to the previous block"
            );
        }
        let empty = BlockSpentTxOuts::default();
        let undo = match undo {
            Some(undo) => undo,
            None => {
                ensure!(
                    block.txdata.len() <= 1,
                    "block {height} has no undo data; the source must provide spent outputs"
                );
                &empty
            }
        };
        ensure!(
            undo.txs.len() + 1 == block.txdata.len().max(1),
            "block {height} undo covers {} transactions, expected {}",
            undo.txs.len(),
            block.txdata.len().saturating_sub(1)
        );

        let creating = height <= self.config.end;
        for (index, tx) in block.txdata.iter().enumerate() {
            let prevouts = if index == 0 {
                &[][..]
            } else {
                let prevouts = &undo.txs[index - 1];
                ensure!(
                    prevouts.len() == tx.input.len(),
                    "block {height} tx {index}: undo has {} inputs, transaction has {}",
                    prevouts.len(),
                    tx.input.len()
                );
                prevouts.as_slice()
            };
            for (input, prevout) in tx.input.iter().zip(prevouts) {
                if !matches!(
                    classify_script(&prevout.script_pubkey),
                    ScriptKind::P2tr { .. }
                ) {
                    continue;
                }
                let key = (input.previous_output.txid, input.previous_output.vout);
                let Some(mut record) = self.tracked.remove(&key) else {
                    continue;
                };
                if is_p2tr_script_path_spend_parts(input.witness.len(), input.witness.last()) {
                    record.flags |= SCRIPT_PATH;
                    self.script_path_spends += 1;
                } else {
                    self.key_path_spends += 1;
                }
                self.finished.push(record);
            }
            if creating {
                self.record_outputs(height, index, tx, prevouts)?;
            }
        }

        if height % 1024 == 0 {
            let window = self.config.reuse_window_blocks;
            self.last_seen.retain(|_, seen| height - *seen <= window);
        }
        self.previous_hash = Some(block.block_hash().to_byte_array());
        self.next_height += 1;
        Ok(())
    }

    fn record_outputs(
        &mut self,
        height: u64,
        index: usize,
        tx: &bitcoin::Transaction,
        prevouts: &[btc_data_sources::block::SpentTxOut],
    ) -> Result<()> {
        let outputs: Vec<(u32, [u8; 32], u64)> = tx
            .output
            .iter()
            .enumerate()
            .filter_map(|(vout, out)| {
                extract_p2tr_xonly(out.script_pubkey.as_bytes())
                    .map(|key| (vout as u32, key, out.value.to_sat()))
            })
            .collect();
        if outputs.is_empty() {
            return Ok(());
        }
        let eligibility = if index == 0 {
            Eligibility::Coinbase
        } else {
            eligibility(tx, prevouts)?
        };
        self.eligibility_txs[eligibility.index()] += 1;
        let tx_ref = u32::try_from(self.txs.len()).context("too many transactions")?;
        self.txs.push(TxRecord {
            height_offset: u32::try_from(height - self.config.start)?,
            eligibility,
            retained: 0,
        });
        let txid = tx.compute_txid();
        for (vout, key, value) in outputs {
            let mut flags = 0;
            if eligibility != Eligibility::Eligible {
                flags |= NON_ELIGIBLE;
            }
            if value < self.config.low_value_sats {
                flags |= LOW_VALUE;
            }
            if let Some(seen) = self.last_seen.insert(key, height) {
                if height - seen <= self.config.reuse_window_blocks {
                    flags |= REUSED;
                }
            }
            let bucket = self
                .config
                .value_thresholds
                .iter()
                .position(|t| value < *t)
                .unwrap_or(self.config.value_thresholds.len());
            self.value_buckets[bucket] += 1;
            self.eligibility_outputs[eligibility.index()] += 1;
            ensure!(
                self.tracked.len() < self.config.max_tracked_outputs,
                "more than {} unspent tracked outputs; narrow the range or raise --max-tracked-outputs",
                self.config.max_tracked_outputs
            );
            self.tracked
                .insert((txid, vout), OutputRecord { tx: tx_ref, flags });
        }
        Ok(())
    }

    /// Aggregate everything seen. Outputs still unspent count as not script-path spent.
    pub fn finish(mut self) -> Report {
        let rows = (self.config.end - self.config.start + 1) as usize;
        let mut blocks: Vec<BlockRow> = (0..rows)
            .map(|offset| BlockRow {
                height: self.config.start + offset as u64,
                ..BlockRow::default()
            })
            .collect();
        let unspent = self.tracked.len() as u64;
        let all = self.finished.iter().chain(self.tracked.values());
        for output in all {
            let tx = &mut self.txs[output.tx as usize];
            let row = &mut blocks[tx.height_offset as usize];
            row.p2tr_outputs += 1;
            for (slot, (_, bit)) in FILTERS.iter().enumerate() {
                if output.flags & bit != 0 {
                    row.flagged[slot] += 1;
                }
            }
            for (mask, retained) in row.retained_outputs.iter_mut().enumerate() {
                if output.flags & mask as u8 == 0 {
                    *retained += 1;
                    tx.retained |= 1 << mask;
                }
            }
        }
        for tx in &self.txs {
            let row = &mut blocks[tx.height_offset as usize];
            row.p2tr_txs += 1;
            if tx.eligibility == Eligibility::Eligible {
                row.eligible_txs += 1;
                for (mask, retained) in row.retained_tweaks.iter_mut().enumerate() {
                    if tx.retained & (1 << mask) != 0 {
                        *retained += 1;
                    }
                }
            }
        }

        let mut totals = BlockRow::default();
        for row in &blocks {
            totals.add(row);
        }
        let combinations = (0..COMBINATIONS)
            .map(|mask| Combination {
                filters: mask_label(mask as u8),
                retained_outputs: totals.retained_outputs[mask],
                retained_eligible_tweaks: totals.retained_tweaks[mask],
                full_key_model_bytes: totals.retained_outputs[mask] * 32
                    + totals.retained_tweaks[mask] * 33,
            })
            .collect();
        let mut value_histogram = Vec::new();
        let thresholds = &self.config.value_thresholds;
        for (i, count) in self.value_buckets.iter().enumerate() {
            value_histogram.push(ValueBucket {
                min_sats: if i == 0 { 0 } else { thresholds[i - 1] },
                below_sats: thresholds.get(i).copied(),
                outputs: *count,
            });
        }
        let eligibility = Eligibility::ALL
            .iter()
            .enumerate()
            .map(|(i, e)| EligibilityCount {
                eligibility: *e,
                txs: self.eligibility_txs[i],
                p2tr_outputs: self.eligibility_outputs[i],
            })
            .collect();
        Report {
            summary: Summary {
                format: "filter-stats",
                config: self.config,
                totals: Totals {
                    p2tr_txs: totals.p2tr_txs,
                    eligible_txs: totals.eligible_txs,
                    p2tr_outputs: totals.p2tr_outputs,
                    non_eligible: totals.flagged[0],
                    low_value: totals.flagged[1],
                    reused: totals.flagged[2],
                    script_path_spent: totals.flagged[3],
                    key_path_spent: self.key_path_spends,
                    unspent_at_observe_until: unspent,
                },
                eligibility,
                value_histogram,
                combinations,
                notes: NOTES,
            },
            blocks,
        }
    }
}

const NOTES: &[&str] = &[
    "Flags: N non-SP-eligible creating tx, V value below low_value_sats, R key seen within reuse_window_blocks, S spent via script path by observe_until.",
    "A combination keeps an output when none of its filters flag it. Tweaks count only eligible transactions with at least one kept output.",
    "full_key_model_bytes = 32 x outputs + 33 x tweaks; a model, not production LightBlock sizes.",
    "Reuse is first-seen within the scan: keys created before start are unknown. Spends after observe_until are not seen.",
];

fn eligibility(
    tx: &bitcoin::Transaction,
    prevouts: &[btc_data_sources::block::SpentTxOut],
) -> Result<Eligibility> {
    let inputs: Vec<TxInputContext<'_>> = tx
        .input
        .iter()
        .zip(prevouts)
        .map(|(input, prevout)| TxInputContext {
            previous_output: input.previous_output,
            script_sig: Cow::Borrowed(input.script_sig.as_bytes()),
            witness: input.witness.iter().map(Cow::Borrowed).collect(),
            prevout: Some(classify_script(&prevout.script_pubkey)),
        })
        .collect();
    Ok(match compute_tx_scan_point(&inputs)? {
        ScanPointStatus::Computed(_) => Eligibility::Eligible,
        ScanPointStatus::Ineligible { reason } => match reason {
            ScanPointIneligibleReason::NoEligibleInputs => Eligibility::NoEligibleInputs,
            ScanPointIneligibleReason::WitnessVersionGreaterThanOne => {
                Eligibility::WitnessVersionGreaterThanOne
            }
            ScanPointIneligibleReason::NotSilentPaymentsAggregate => {
                Eligibility::NotSilentPaymentsAggregate
            }
        },
        ScanPointStatus::MissingPrevout { missing_count } => {
            anyhow::bail!("{missing_count} prevouts missing despite aligned undo data")
        }
    })
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct BlockRow {
    pub height: u64,
    pub p2tr_txs: u64,
    pub eligible_txs: u64,
    pub p2tr_outputs: u64,
    /// Per filter in [`FILTERS`] order.
    pub flagged: [u64; 4],
    pub retained_outputs: [u64; COMBINATIONS],
    pub retained_tweaks: [u64; COMBINATIONS],
}

impl BlockRow {
    fn add(&mut self, other: &BlockRow) {
        self.p2tr_txs += other.p2tr_txs;
        self.eligible_txs += other.eligible_txs;
        self.p2tr_outputs += other.p2tr_outputs;
        for i in 0..4 {
            self.flagged[i] += other.flagged[i];
        }
        for i in 0..COMBINATIONS {
            self.retained_outputs[i] += other.retained_outputs[i];
            self.retained_tweaks[i] += other.retained_tweaks[i];
        }
    }
}

#[derive(Debug, Serialize)]
pub struct Totals {
    pub p2tr_txs: u64,
    pub eligible_txs: u64,
    pub p2tr_outputs: u64,
    pub non_eligible: u64,
    pub low_value: u64,
    pub reused: u64,
    pub script_path_spent: u64,
    pub key_path_spent: u64,
    pub unspent_at_observe_until: u64,
}

#[derive(Debug, Serialize)]
pub struct EligibilityCount {
    pub eligibility: Eligibility,
    pub txs: u64,
    pub p2tr_outputs: u64,
}

#[derive(Debug, Serialize)]
pub struct ValueBucket {
    pub min_sats: u64,
    /// Exclusive upper bound; `null` for the last bucket.
    pub below_sats: Option<u64>,
    pub outputs: u64,
}

#[derive(Debug, Serialize)]
pub struct Combination {
    pub filters: String,
    pub retained_outputs: u64,
    pub retained_eligible_tweaks: u64,
    pub full_key_model_bytes: u64,
}

#[derive(Debug, Serialize)]
pub struct Summary {
    pub format: &'static str,
    pub config: FilterConfig,
    pub totals: Totals,
    pub eligibility: Vec<EligibilityCount>,
    pub value_histogram: Vec<ValueBucket>,
    pub combinations: Vec<Combination>,
    pub notes: &'static [&'static str],
}

pub struct Report {
    pub summary: Summary,
    pub blocks: Vec<BlockRow>,
}

impl Report {
    /// One row per creation height; `kept_outputs_<filters>` / `kept_tweaks_<filters>` per combination.
    pub fn write_csv(&self, mut out: impl Write) -> Result<()> {
        let mut header = vec![
            "height".to_string(),
            "p2tr_txs".into(),
            "eligible_txs".into(),
            "p2tr_outputs".into(),
            "non_eligible".into(),
            "low_value".into(),
            "reused".into(),
            "script_path_spent".into(),
        ];
        for mask in 0..COMBINATIONS {
            header.push(format!("kept_outputs_{}", mask_label(mask as u8)));
        }
        for mask in 0..COMBINATIONS {
            header.push(format!("kept_tweaks_{}", mask_label(mask as u8)));
        }
        writeln!(out, "{}", header.join(","))?;
        for row in &self.blocks {
            let mut cells = vec![row.height, row.p2tr_txs, row.eligible_txs, row.p2tr_outputs];
            cells.extend(row.flagged);
            cells.extend(row.retained_outputs);
            cells.extend(row.retained_tweaks);
            let line: Vec<String> = cells.iter().map(u64::to_string).collect();
            writeln!(out, "{}", line.join(","))?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests;
