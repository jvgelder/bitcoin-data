//! Main indexing loop and historical/tip batch cadence.
use super::bootstrap::check_bootstrap;
use super::{BatchMetrics, Indexer, HISTORICAL_COMMIT_BLOCKS};
use crate::config::{IndexerConfig, SourceBundle};
use crate::tip_buffer::estimate;
use anyhow::Context;
use bitcoin::hashes::Hash as BitcoinHash;
use std::time::{Duration, Instant};

/// The last height with the required best-chain confirmations (inclusive).
/// Archival maturity uses the independently configured reorg window.
fn archive_eligible_height(best_height: u64, confirmations: usize) -> Option<u64> {
    best_height.checked_sub(u64::try_from(confirmations.checked_sub(1)?).ok()?)
}

impl Indexer {
    pub async fn run(&mut self) -> anyhow::Result<()> {
        self.run_inner(None::<fn(&mut Self) -> anyhow::Result<()>>)
            .await
    }

    /// The application supplies its resolved running budget; invoked once when caught up.
    pub async fn run_with_phase_switch(
        &mut self,
        transition: impl FnOnce(&mut Self) -> anyhow::Result<()>,
    ) -> anyhow::Result<()> {
        self.run_inner(Some(transition)).await
    }

    async fn run_inner(
        &mut self,
        transition: Option<impl FnOnce(&mut Self) -> anyhow::Result<()>>,
    ) -> anyhow::Result<()> {
        let result = self.run_loop(transition).await;
        self.prefetch.clear().await;
        result
    }

    async fn run_loop(
        &mut self,
        mut transition: Option<impl FnOnce(&mut Self) -> anyhow::Result<()>>,
    ) -> anyhow::Result<()> {
        loop {
            if *self.shutdown.borrow() {
                self.prefetch.clear().await;
                // Every committed batch already synced its WAL. Leave SST flushes
                // to RocksDB; the young RAM tail is deliberately replayable.
                return Ok(());
            }
            let best_height = self.source.get_best_height().await?;
            let best_hash = self.source.get_block_hash(best_height).await?;
            self.reconcile_chain(best_height).await?;
            // Index through the current node tip. Only archival maturity is delayed.
            if !self.config.once
                && self.next_height > best_height
                && self
                    .previous_hash
                    .is_some_and(|hash| hash.to_byte_array() == best_hash)
            {
                if let Some(switch) = transition.take() {
                    self.prefetch.clear().await;
                    self.log_sync_complete(best_height);
                    switch(self)?;
                }
            }
            let historical_tip =
                archive_eligible_height(best_height, self.config.reorg_window_blocks);
            let result = if historical_tip.is_some_and(|height| self.next_height <= height) {
                self.process_historical_batch(historical_tip.expect("checked above"))
                    .await
            } else {
                self.process_commit(best_height, false).await
            };
            match result {
                Ok(true) => continue,
                Ok(false) => {}
                Err(error) => {
                    self.handle_batch_error(error, best_height, best_hash)
                        .await?;
                    continue;
                }
            }
            if self.config.once {
                // Flush every mature block; the young tail stays volatile and replays on restart.
                while self.process_commit(best_height, true).await? {}
                self.prefetch.clear().await;
                self.log_sync_complete(best_height);
                return Ok(());
            }
            let wake = self
                .mature_since
                .map_or(Duration::from_secs(3600), |since| {
                    self.config.commit_interval.saturating_sub(since.elapsed())
                })
                .max(Duration::from_secs(1));
            tokio::select! {
                result=self.watcher.wait_for_tip_change(Some(best_hash)) => {result?;},
                _=tokio::time::sleep(wake)=>{},
                changed=self.shutdown.changed() => {changed.context("shutdown listener stopped")?;},
            }
        }
    }

    pub(super) async fn process_historical_batch(
        &mut self,
        eligible_tip: u64,
    ) -> anyhow::Result<bool> {
        let started = Instant::now();
        let mut metrics = BatchMetrics::default();
        let maximum_batch_blocks = HISTORICAL_COMMIT_BLOCKS.min(self.ram.limits().blocks);
        let pending_blocks = self.ram.pending_len();
        let available_blocks = self.ram.limits().blocks.saturating_sub(pending_blocks);
        let batch_room = maximum_batch_blocks.saturating_sub(pending_blocks);
        let remaining_blocks =
            usize::try_from(eligible_tip - self.next_height + 1).unwrap_or(usize::MAX);
        let maximum_fetch_blocks = remaining_blocks
            .min(self.config.fetch_blocks)
            .min(available_blocks)
            .min(batch_room);
        let fetched = self
            .fetch_into_ram(maximum_fetch_blocks, eligible_tip, &mut metrics)
            .await?;
        let blocked_by_memory = !fetched;
        let pending_blocks = self.ram.pending_len();
        anyhow::ensure!(
            pending_blocks > 0 || !blocked_by_memory,
            "one historical block exceeds the RAM budget"
        );
        if pending_blocks == 0 {
            return Ok(fetched);
        }
        let reached_checkpoint = pending_blocks == maximum_batch_blocks
            || self.next_height > eligible_tip
            || blocked_by_memory
            || self.ram.limits().blocks == pending_blocks;
        // A write batch must also fit the RocksDB budget. A limited prefix is
        // committed instead of holding increasingly large pending state.
        let work_limit = self.commit_work_limit()?;
        let fits_write_batch = self
            .ram
            .with_pending(|pending| self.store.fits_commit_with_work_limit(pending, work_limit))?;
        if reached_checkpoint || !fits_write_batch {
            self.commit_pending_prefix(pending_blocks, metrics, started, eligible_tip)
                .await?;
        }
        Ok(true)
    }

    /// Fetch blocks through the node tip into the RAM tail and commit mature ones in batches.
    ///
    /// While catching up, commits carry `commit_blocks` mature blocks. At the tip,
    /// mature blocks accumulate until `tip_commit_blocks` or `commit_interval`
    /// (`force` commits whatever is mature). Returns whether any work was done.
    pub(super) async fn process_commit(
        &mut self,
        best_height: u64,
        force: bool,
    ) -> anyhow::Result<bool> {
        let started = Instant::now();
        let mut metrics = BatchMetrics::default();
        let delay = self.config.reorg_window_blocks;
        let catching_up = self.next_height <= best_height;
        let target = self.config.tip_commit_blocks;
        let mut fetched = false;
        // Keep the entire young window plus at most one mature commit batch.
        // Without this allowance, indexing to the actual tip would force a
        // durable write on every new block instead of preserving the cadence.
        let maximum_pending = self.ram.limits().blocks.min(delay + target - 1);
        let room = maximum_pending.saturating_sub(self.ram.pending_len());
        let eligible_tip = archive_eligible_height(best_height, delay);
        if catching_up && room > 0 {
            let remaining =
                usize::try_from(best_height - self.next_height + 1).unwrap_or(usize::MAX);
            let maximum_fetch_blocks = remaining.min(self.config.fetch_blocks).min(room);
            fetched = self
                .fetch_into_ram(maximum_fetch_blocks, best_height, &mut metrics)
                .await?;
            if !fetched {
                // The rejected decoded block is still prefetched, with no index mutation.
                // Release mature records before transferring any cache budget.
                if let Some(tip) = eligible_tip {
                    let mature = self.eligible_pending_len(tip);
                    if mature > 0 {
                        self.commit_pending_prefix(mature, metrics, started, tip)
                            .await?;
                        return Ok(true);
                    }
                }
                let (bytes, items) = estimate(&self.prefetch.decoded.blocks[..1])?;
                let required = self.ram.admission_bytes(1, bytes, items);
                if let Some(required) = required {
                    if self.grow_window(required)? {
                        return Ok(true);
                    }
                }
                let limits = self.ram.limits();
                anyhow::bail!(
                    "young LightBlock tail exceeds RAM admission: height={}, pending_blocks={}/{}, accounted_bytes={}, incoming_estimate_bytes={}, required_bytes={:?}, byte_limit={}, byte_ceiling={}, accounted_items={}, incoming_items={}, item_limit={}; increase --memory or lower serving reservations; minimum delay is never bypassed",
                    self.next_height, self.ram.pending_len(), limits.blocks,
                    self.ram.accounted_bytes(), bytes, required, limits.bytes,
                    self.window_ceiling.max(limits.bytes), self.ram.accounted_items(), items, limits.items
                );
            }
        }
        let mature = eligible_tip.map_or(0, |height| self.eligible_pending_len(height));
        if mature == 0 {
            self.mature_since = None;
            return Ok(fetched);
        }
        let since = *self.mature_since.get_or_insert_with(Instant::now);
        if !force
            && self.ram.pending_len() < maximum_pending
            && mature < target
            && since.elapsed() < self.config.commit_interval
        {
            return Ok(fetched);
        }
        self.commit_pending_prefix(mature, metrics, started, eligible_tip.unwrap_or(0))
            .await?;
        Ok(true)
    }
}

async fn wait_for_shutdown() -> std::io::Result<()> {
    #[cfg(unix)]
    {
        let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
        tokio::select! {result=tokio::signal::ctrl_c()=>result, _=term.recv()=>Ok(())}
    }
    #[cfg(not(unix))]
    {
        tokio::signal::ctrl_c().await
    }
}

pub async fn run(args: IndexerConfig, bundle: SourceBundle) -> anyhow::Result<()> {
    let (sender, shutdown) = tokio::sync::watch::channel(false);
    tokio::spawn(async move {
        if let Err(error) = wait_for_shutdown().await {
            tracing::error!(%error,"shutdown signal registration failed");
            return;
        }
        let _ = sender.send(true);
    });
    if args.bootstrap_check_only {
        let limits = args.work_limits.validate()?;
        let first = args
            .start_height
            .unwrap_or_else(|| args.network.default_start_height());
        let report = check_bootstrap(&bundle, args.network, first, limits).await?;
        println!("{}", serde_json::to_string_pretty(&report)?);
        return Ok(());
    }
    Indexer::new(args, bundle, shutdown).await?.run().await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn historical_maturity_uses_best_chain_confirmations() {
        assert_eq!(archive_eligible_height(430, 432), None);
        assert_eq!(archive_eligible_height(431, 432), Some(0));
        assert_eq!(archive_eligible_height(1006, 1008), None);
        assert_eq!(archive_eligible_height(1007, 1008), Some(0));
        assert_eq!(archive_eligible_height(1008, 1008), Some(1));
        assert_eq!(archive_eligible_height(2014, 1008), Some(1007));
        assert_eq!(archive_eligible_height(1008, 2016), None);
        assert_eq!(archive_eligible_height(0, 0), None);
    }
}
