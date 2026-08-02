//! Cached Bitcoin Core next-block template scan data. Core owns transaction selection.
pub mod rpc;
pub mod templates;
pub mod tweaks;
use anyhow::{ensure, Context};
use async_trait::async_trait;
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::{Mutex, RwLock};

const MAX_BODY_BYTES: usize = 4 * 1024 * 1024;
const MAX_TEMPLATE_TRANSACTIONS: usize = 20_000;

#[derive(Clone, Debug)]
pub struct MempoolConfig {
    pub max_response_bytes: usize,
    pub max_age: Duration,
    pub refresh_timeout: Duration,
}
impl Default for MempoolConfig {
    fn default() -> Self {
        Self {
            max_response_bytes: MAX_BODY_BYTES,
            max_age: Duration::from_secs(90),
            refresh_timeout: Duration::from_secs(20),
        }
    }
}
impl MempoolConfig {
    pub fn validate(&self) -> anyhow::Result<()> {
        ensure!(
            (2048..=MAX_BODY_BYTES).contains(&self.max_response_bytes),
            "invalid template response byte limit"
        );
        ensure!(
            !self.max_age.is_zero() && self.max_age <= Duration::from_secs(300),
            "invalid template maximum age"
        );
        ensure!(
            !self.refresh_timeout.is_zero() && self.refresh_timeout <= Duration::from_secs(20),
            "invalid template refresh timeout"
        );
        Ok(())
    }
}

/// An immutable, validated transaction from a single template observation.
#[derive(Clone, Debug)]
pub struct TemplateEntry {
    txid: bitcoin::Txid,
    wtxid: bitcoin::Wtxid,
    transaction: bitcoin::Transaction,
    raw_bytes: usize,
}
impl TemplateEntry {
    pub fn from_raw(id: bitcoin::Txid, raw: &[u8]) -> anyhow::Result<Self> {
        ensure!(
            raw.len() <= tweaks::MAX_RAW_TRANSACTION_BYTES,
            "raw transaction too large"
        );
        let transaction: bitcoin::Transaction =
            bitcoin::consensus::deserialize(raw).context("invalid raw mempool transaction")?;
        ensure!(
            !transaction.is_coinbase() && !transaction.input.is_empty(),
            "invalid mempool input set"
        );
        let txid = transaction.compute_txid();
        ensure!(txid == id, "raw transaction txid mismatch");
        let wtxid = transaction.compute_wtxid();
        let mut outpoints = BTreeSet::new();
        for input in &transaction.input {
            ensure!(
                !input.previous_output.is_null() && outpoints.insert(input.previous_output),
                "invalid or duplicate input outpoint"
            );
        }
        Ok(Self {
            txid,
            wtxid,
            transaction,
            raw_bytes: raw.len(),
        })
    }

    pub fn transaction(&self) -> &bitcoin::Transaction {
        &self.transaction
    }
}
#[derive(Clone, Debug)]
pub struct MempoolRead {
    pub network: String,
    pub tip_height: u64,
    pub tip_hash: String,
    /// Stable fingerprint of the block template, not a Bitcoin Core mempool sequence.
    pub sequence: u64,
    /// Bitcoin Core's template transaction order (not lexicographic or fee-rate order).
    pub order: Vec<bitcoin::Txid>,
    pub entries: BTreeMap<bitcoin::Txid, TemplateEntry>,
}
#[async_trait]
pub trait MempoolSource: Send + Sync {
    async fn read(&self) -> anyhow::Result<MempoolRead>;
    /// Prepare and validate the observation after any indexed-ancestor check.
    async fn prepare_tweaks(
        &self,
        _read: &Arc<MempoolRead>,
    ) -> anyhow::Result<Option<Arc<tweaks::TweakBatch>>> {
        Ok(None)
    }
    /// Check the indexed ancestor before preparation, whose final tip check binds it to the observation.
    async fn check_indexed_ancestor(
        &self,
        read: &MempoolRead,
        height: u64,
        hash: bitcoin::BlockHash,
    ) -> anyhow::Result<()> {
        ensure!(
            height == read.tip_height && hash == read.tip_hash.parse::<bitcoin::BlockHash>()?,
            "unverified indexed template tip"
        );
        Ok(())
    }
}

pub struct PendingSpendSnapshot {
    pub tip: Option<(u64, bitcoin::BlockHash)>,
    pub revision: u64,
    pub spends: Vec<(bitcoin::OutPoint, u32)>,
}

#[async_trait]
pub trait PendingSpendLookup: Send + Sync {
    async fn lookup(
        &self,
        inputs: Vec<bitcoin::OutPoint>,
        tip_height: u64,
        tip_hash: bitcoin::BlockHash,
    ) -> anyhow::Result<PendingSpendSnapshot>;
    fn revision(&self) -> u64;
}
/// Validate the complete selected transaction order before preparing scan data.
fn validate_selection(read: &MempoolRead) -> anyhow::Result<()> {
    ensure!(
        read.order.len() == read.entries.len() && read.order.len() <= MAX_TEMPLATE_TRANSACTIONS,
        "invalid template transaction count"
    );
    let mut ids = BTreeSet::new();
    for id in &read.order {
        ensure!(
            ids.insert(id) && read.entries.get(id).is_some_and(|entry| entry.txid == *id),
            "invalid template transaction order"
        );
    }
    Ok(())
}

struct CachedTemplate {
    refreshed_at: Instant,
    body: Arc<[u8]>,
    index_revision: Option<u64>,
}
pub struct MempoolService {
    config: MempoolConfig,
    source: Arc<dyn MempoolSource>,
    refreshing: Mutex<()>,
    cache: RwLock<Option<CachedTemplate>>,
    pending_spend_lookup: Option<Arc<dyn PendingSpendLookup>>,
}
impl MempoolService {
    pub fn new(config: MempoolConfig, source: Arc<dyn MempoolSource>) -> anyhow::Result<Self> {
        config.validate()?;
        Ok(Self {
            config,
            source,
            refreshing: Mutex::new(()),
            cache: RwLock::new(None),
            pending_spend_lookup: None,
        })
    }
    pub fn with_pending_spend_lookup(mut self, lookup: Arc<dyn PendingSpendLookup>) -> Self {
        self.pending_spend_lookup = Some(lookup);
        self
    }
    pub fn start_refresh(self: &Arc<Self>) {
        let service = Arc::clone(self);
        tokio::spawn(async move {
            let mut interval =
                tokio::time::interval(Duration::from_secs(templates::TEMPLATE_REFRESH_SECONDS));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                interval.tick().await;
                if let Err(error) = service.refresh().await {
                    tracing::warn!(target: "btc_data_server::mempool", error = %format_args!("{error:#}"), "block template refresh failed");
                }
            }
        });
    }
    async fn pending_spent_ids(
        &self,
        read: &MempoolRead,
    ) -> anyhow::Result<(Vec<u32>, Option<u64>)> {
        let Some(lookup) = &self.pending_spend_lookup else {
            return Ok((Vec::new(), None));
        };
        let mut input_outpoints = BTreeSet::new();
        for input in read
            .entries
            .values()
            .flat_map(|entry| &entry.transaction().input)
        {
            input_outpoints.insert(input.previous_output);
            ensure!(
                input_outpoints.len() <= 50_000,
                "template input lookup limit exceeded"
            );
        }
        let snapshot = tokio::time::timeout(self.config.refresh_timeout, async {
            let snapshot = lookup
                .lookup(
                    input_outpoints.iter().copied().collect(),
                    read.tip_height,
                    read.tip_hash.parse()?,
                )
                .await?;
            if let Some((height, hash)) = snapshot.tip {
                self.source
                    .check_indexed_ancestor(read, height, hash)
                    .await?;
            } else {
                ensure!(
                    snapshot.spends.is_empty(),
                    "pending spends without an indexed tip"
                );
            }
            Ok::<_, anyhow::Error>(snapshot)
        })
        .await
        .context("pending spend lookup timed out")??;
        let mut ids = snapshot
            .spends
            .into_iter()
            .filter_map(|(point, tid)| input_outpoints.contains(&point).then_some(tid))
            .collect::<Vec<_>>();
        ids.sort_unstable();
        ids.dedup();
        Ok((ids, Some(snapshot.revision)))
    }

    fn validate_index_revision(&self, revision: Option<u64>) -> anyhow::Result<()> {
        if let (Some(lookup), Some(revision)) = (&self.pending_spend_lookup, revision) {
            ensure!(
                lookup.revision() == revision,
                "indexed branch changed; refresh template"
            );
        }
        Ok(())
    }

    pub async fn refresh(&self) -> anyhow::Result<()> {
        let _guard = self.refreshing.lock().await;
        let started = Instant::now();
        let read = Arc::new(
            tokio::time::timeout(self.config.refresh_timeout, self.source.read())
                .await
                .context("getblocktemplate timed out")??,
        );
        validate_selection(&read)?;
        let (pending_spent_ids, index_revision) = self.pending_spent_ids(&read).await?;
        let tweaks = tokio::time::timeout(
            self.config.refresh_timeout,
            self.source.prepare_tweaks(&read),
        )
        .await
        .context("template tweak preparation timed out")??
        .context("template tweak source not configured")?;
        let limit = self.config.max_response_bytes;
        let selection = Arc::clone(&read);
        let body = tokio::task::spawn_blocking(move || {
            templates::build_snapshot(&selection, &tweaks, limit, pending_spent_ids)
        })
        .await??;
        ensure!(
            started.elapsed() <= self.config.max_age,
            "template refresh exceeded freshness limit"
        );
        let len = body.len();
        let mut cache = self.cache.write().await;
        self.validate_index_revision(index_revision)?;
        *cache = Some(CachedTemplate {
            refreshed_at: started,
            body: Arc::from(body),
            index_revision,
        });
        tracing::info!(target: "btc_data_server::mempool", elapsed_ms = started.elapsed().as_millis() as u64, selected = read.order.len(), bytes = len, "block template refreshed");
        Ok(())
    }
    pub(crate) fn max_age_seconds(&self) -> u64 {
        self.config.max_age.as_secs()
    }

    pub async fn template_snapshot(&self) -> anyhow::Result<(Arc<[u8]>, u64)> {
        let cache = self.cache.read().await;
        let cached = cache.as_ref().context("template not yet available")?;
        self.validate_index_revision(cached.index_revision)?;
        let age = cached.refreshed_at.elapsed();
        ensure!(age <= self.config.max_age, "template cache is stale");
        Ok((Arc::clone(&cached.body), age.as_secs()))
    }
}
