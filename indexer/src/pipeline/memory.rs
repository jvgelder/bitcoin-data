//! Runtime budget changes and memory diagnostics.
use super::Indexer;
use crate::pipeline_limits::PipelineLimits;
use crate::storage::index_store::RocksIndexStore;
use crate::tip_buffer::BufferLimits;

impl Indexer {
    /// Measured retained-window bytes, count and largest charged block.
    pub fn window_memory_sample(&self) -> (usize, usize, usize) {
        self.ram.memory_sample()
    }

    /// Apply the caller's resolved running limits before increasing serving admission.
    pub fn apply_running_limits(
        &mut self,
        limits: PipelineLimits,
        ram_bytes: usize,
        cache_bytes: usize,
        memtable_bytes: usize,
    ) -> anyhow::Result<()> {
        let limits = limits.validate()?;
        self.ram.set_byte_limit(ram_bytes)?;
        self.store.set_work_limits(limits)?;
        self.store.resize_memory(cache_bytes, memtable_bytes)?;
        self.config.limits = limits;
        self.config.fetch_blocks = 1;
        self.decoder.parallelism = 1;
        self.state.set_tweak_workers(1);
        Ok(())
    }

    /// Allow the authoritative tail to reclaim optional serving-cache capacity.
    /// The callback must release the corresponding cache reservation synchronously.
    pub fn set_window_growth(
        &mut self,
        ceiling: usize,
        reclaim: impl Fn(usize) + Send + Sync + 'static,
    ) -> anyhow::Result<()> {
        BufferLimits {
            bytes: ceiling,
            ..self.ram.limits()
        }
        .validate()?;
        anyhow::ensure!(
            ceiling >= self.ram.limits().bytes,
            "window ceiling below current limit"
        );
        self.window_ceiling = ceiling;
        self.window_growth = Some(Box::new(reclaim));
        Ok(())
    }

    pub(super) fn grow_window(&mut self, required: usize) -> anyhow::Result<bool> {
        let old = self.ram.limits().bytes;
        if required <= old || required > self.window_ceiling {
            return Ok(false);
        }
        let Some(reclaim) = &self.window_growth else {
            return Ok(false);
        };
        // Amortize repeated small growth requests, but never exceed the total pool.
        let new = required
            .max(old.saturating_add(old / 4))
            .min(self.window_ceiling);
        reclaim(new);
        self.ram.set_byte_limit(new)?;
        tracing::info!(
            old_bytes = old,
            new_bytes = new,
            required_bytes = required,
            ceiling_bytes = self.window_ceiling,
            "expanded RAM window reservation"
        );
        Ok(true)
    }

    pub(super) fn log_sync_complete(&self, height: u64) {
        tracing::info!(
            height,
            applied_blocks = self.sync_blocks,
            committed_blocks = self.sync_committed_blocks,
            elapsed_ms = self.sync_started.elapsed().as_millis(),
            blocks_per_sec =
                self.sync_blocks as f64 / self.sync_started.elapsed().as_secs_f64().max(0.001),
            "initial synchronization completed"
        );
    }
}

pub(super) fn current_rss_mb() -> Option<u64> {
    let status = std::fs::read_to_string("/proc/self/status").ok()?;
    let kib = status
        .lines()
        .find(|line| line.starts_with("VmRSS:"))?
        .split_whitespace()
        .nth(1)?
        .parse::<u64>()
        .ok()?;
    Some(kib / 1024)
}

pub(super) fn peak_rss_bytes() -> u64 {
    std::fs::read_to_string("/proc/self/status")
        .ok()
        .and_then(|s| {
            s.lines().find_map(|line| {
                line.strip_prefix("VmHWM:")?
                    .split_whitespace()
                    .next()?
                    .parse::<u64>()
                    .ok()?
                    .checked_mul(1024)
            })
        })
        .unwrap_or(0)
}

pub(super) fn log_rocks_memory(store: &RocksIndexStore, phase: &str) {
    match store.memory_usage() {
        Ok(usage) => tracing::info!(
            phase,
            cache_usage_bytes = usage.cache_usage_bytes,
            vm_hwm_bytes = peak_rss_bytes(),
            cache_pinned_bytes = usage.cache_pinned_bytes,
            write_buffer_manager_bytes = usage.write_buffer_manager_bytes,
            memtable_bytes = usage.memtable_bytes,
            table_reader_bytes = usage.table_reader_bytes,
            "RocksDB memory sample (approximate, shared cache counted once)"
        ),
        Err(error) => tracing::warn!(%error, "could not sample RocksDB memory"),
    }
}
