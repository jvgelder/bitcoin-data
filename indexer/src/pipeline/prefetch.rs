//! Ordered fetch/decode pipeline, speculative carry and admission accounting.
use super::decode::{decode_block_frame, undo_owned_bytes, validate_decoded_chunk};
use super::{BatchMetrics, ChainMoved, Indexer};
use crate::decode_pool::DecodePool;
use crate::p2tr_indexer::BlockScanInput;
use crate::pipeline_limits::{PipelineLimits, MIB, RAW_SOURCE_RESERVE};
use crate::tip_buffer::estimate;
use anyhow::Context;
use bitcoin::hashes::Hash as BitcoinHash;
use btc_data_sources::block::BlockSpentTxOuts;
use btc_data_sources::source::BlockSource;
use futures::stream::{FuturesOrdered, StreamExt};
use std::collections::VecDeque;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::time::{Duration, Instant};
use tracing::Instrument;

#[derive(Default)]
pub(super) struct DecodedChunk {
    pub(super) blocks: Vec<BlockScanInput>,
    pub(super) raw_bytes: usize,
    raw_sizes: Vec<usize>,
}
impl DecodedChunk {
    fn take_prefix(&mut self, count: usize) -> Self {
        let raw_sizes: Vec<_> = self.raw_sizes.drain(..count).collect();
        let raw_bytes = raw_sizes.iter().sum();
        self.raw_bytes -= raw_bytes;
        Self {
            blocks: self.blocks.drain(..count).collect(),
            raw_bytes,
            raw_sizes,
        }
    }
}

#[derive(Default)]
struct FetchCarry {
    frames: VecDeque<FetchedBlock>,
    cancelled: Arc<AtomicBool>,
}

type PrefetchResult = anyhow::Result<(DecodedChunk, FetchCarry)>;
#[derive(Default)]
pub(super) struct Prefetch {
    task: Option<tokio::task::JoinHandle<PrefetchResult>>,
    task_work_bytes: usize,
    carry: FetchCarry,
    task_cancel: Option<Arc<AtomicBool>>,
    pub(super) decoded: DecodedChunk,
    next_height: Option<u64>,
}
impl Prefetch {
    async fn receive(&mut self) -> anyhow::Result<()> {
        let task = self.task.as_mut().context("missing prefetch task")?;
        let result = task.await;
        self.task = None;
        self.task_work_bytes = 0;
        self.task_cancel = None;
        let (chunk, carry) = result??;
        self.next_height = Some(
            chunk
                .blocks
                .last()
                .context("empty prefetch")?
                .height
                .checked_add(1)
                .context("height overflow")?,
        );
        self.carry = carry;
        self.decoded = chunk;
        Ok(())
    }
    fn retained_bytes(&self) -> anyhow::Result<usize> {
        let mut bytes = self
            .carry
            .frames
            .iter()
            .try_fold(0usize, |n, f| n.checked_add(f.retained_reserve()))
            .context("retained frame budget overflow")?;
        for block in &self.decoded.blocks {
            bytes = bytes
                .checked_add(crate::tip_buffer::retained_decode_bytes(block)?)
                .context("retained chunk budget overflow")?;
        }
        Ok(bytes)
    }
    pub(super) async fn clear(&mut self) {
        // Finish the admitted source requests and blocking jobs before a new
        // branch or memory phase may start. Never publish speculative data.
        if let Some(cancelled) = self.task_cancel.take() {
            cancelled.store(true, Ordering::Relaxed);
        }
        if let Some(task) = self.task.take() {
            let _ = task.await;
        }
        *self = Self::default();
    }
}
impl Drop for Prefetch {
    fn drop(&mut self) {
        if let Some(cancelled) = self.task_cancel.take() {
            cancelled.store(true, Ordering::Relaxed);
        }
        if let Some(task) = self.task.take() {
            task.abort();
        }
    }
}

impl Indexer {
    pub(super) fn commit_work_limit(&self) -> anyhow::Result<usize> {
        let reserved = if self.prefetch.task.is_some() {
            self.prefetch.task_work_bytes
        } else {
            self.prefetch.retained_bytes()?
        };
        Ok(self.config.limits.working_bytes.saturating_sub(reserved))
    }

    /// Admit the largest ordered prefix without downloading rejected blocks again.
    pub(super) async fn fetch_into_ram(
        &mut self,
        maximum_blocks: usize,
        through_height: u64,
        metrics: &mut BatchMetrics,
    ) -> anyhow::Result<bool> {
        if maximum_blocks == 0 {
            return Ok(false);
        }
        if self.prefetch.decoded.blocks.is_empty() {
            if self.prefetch.task.is_none() {
                self.start_prefetch(through_height, self.config.limits)?;
            }
            self.prefetch.receive().instrument(tracing::debug_span!(target: "btc_data_profile", "wait_prefetch", height = self.next_height)).await?;
        }
        let mut count = 0;
        let mut high = maximum_blocks.min(self.prefetch.decoded.blocks.len());
        while count < high {
            let mid = count + (high - count).div_ceil(2);
            let (bytes, items) = estimate(&self.prefetch.decoded.blocks[..mid])?;
            if self.ram.admit(mid, bytes, items) {
                count = mid;
            } else {
                high = mid - 1;
            }
        }
        if count == 0 {
            tracing::debug!(target: "btc_data_profile", height = self.next_height, "RAM admission deferred");
            return Ok(false);
        }
        let decoded = self.prefetch.decoded.take_prefix(count);
        if let Err(error) =
            validate_decoded_chunk(&decoded.blocks, self.next_height, self.previous_hash)
        {
            // Prefetch may span a tip change before this iteration began.
            // Only classify a continuity failure as reorg-related when a
            // fetched hash actually disagrees with the current source.
            for block in &decoded.blocks {
                if self.source.get_block_hash(block.height).await?
                    != block.block_hash.to_byte_array()
                {
                    return Err(ChainMoved.into());
                }
            }
            return Err(error);
        }
        // A prefetch task receives only the work budget left after the
        // current application and potential commit. Small budgets or heavy
        // chunks fall back to on-demand fetching without discarding data.
        if self.prefetch.decoded.blocks.is_empty() {
            if let Some(limits) = self.overlap_limits(&decoded)? {
                self.start_prefetch(through_height, limits)?;
            }
        }
        let blocks = self.apply_decoded_chunk(decoded, metrics)?;
        for block in blocks {
            self.stage_block(block)?;
        }
        self.sync_blocks += count as u64;
        Ok(true)
    }

    fn overlap_limits(&self, decoded: &DecodedChunk) -> anyhow::Result<Option<PipelineLimits>> {
        if self.config.fetch_blocks == 1 {
            return Ok(None);
        }
        let base = self.config.limits;
        let (apply_bytes, _) = estimate(&decoded.blocks)?;
        // Upper-bound upcoming commit rows (one create and one first-sighting
        // row per output, one delete per input); actual netting can only help.
        let pending_rows = self
            .ram
            .with_pending(|pending| base.estimated_commit_rows(pending))?;
        let new_rows = decoded
            .blocks
            .iter()
            .flat_map(|b| &b.txs)
            .try_fold(0usize, |n, tx| {
                n.checked_add(tx.outputs.len().checked_mul(2)?)?
                    .checked_add(tx.inputs.len())
            })
            .context("overlap row estimate overflow")?;
        let commit_rows = pending_rows
            .saturating_add(new_rows)
            .min(base.items)
            .min(base.batch_bytes.saturating_sub(4096) / 64);
        let commit_bytes = commit_rows.saturating_mul(512);
        let largest_pending = self.ram.memory_sample().2;
        // Retain a scratch floor for archive encoding, plus the larger of the
        // application and native commit estimates (they do not run together).
        let foreground = apply_bytes
            .max(commit_bytes)
            .max(largest_pending)
            .max(64 * MIB);
        let limits = PipelineLimits {
            working_bytes: base.working_bytes.saturating_sub(foreground),
            ..base
        };
        let carry = self.prefetch.retained_bytes()?;
        let worst_decode =
            base.decode_reservation(crate::pipeline_limits::MAX_RAW_BYTES, base.undo_owned_bytes)?;
        if limits.validate().is_err() || carry.saturating_add(worst_decode) > limits.working_bytes {
            return Ok(None);
        }
        Ok(Some(limits))
    }

    fn start_prefetch(
        &mut self,
        through_height: u64,
        limits: PipelineLimits,
    ) -> anyhow::Result<()> {
        let height = self.prefetch.next_height.unwrap_or(self.next_height);
        if height > through_height || self.prefetch.task.is_some() {
            return Ok(());
        }
        let count = self
            .config
            .fetch_blocks
            .min(usize::try_from(through_height - height + 1).unwrap_or(usize::MAX));
        self.prefetch.task_work_bytes = limits.working_bytes;
        let pool = self.decoder.clone();
        let source = self.source.clone();
        let undo = self.undo_source.clone();
        let carry = std::mem::take(&mut self.prefetch.carry);
        self.prefetch.task_cancel = Some(carry.cancelled.clone());
        self.prefetch.task = Some(tokio::spawn(async move {
            let mut carry = carry;
            let chunk = fetch_chunk_with_carry(
                &pool,
                source.as_ref(),
                undo.as_ref(),
                height,
                count,
                limits,
                &mut carry,
            )
            .await?;
            anyhow::ensure!(
                !chunk.blocks.is_empty(),
                "one decoded block exceeds pipeline budget"
            );
            Ok((chunk, carry))
        }));
        Ok(())
    }
}

/// A fetched frame retains its conservative source reservation until admitted
/// to a blocking decode worker. No uncharged raw/undo queue is introduced.
struct FetchedBlock {
    height: u64,
    hash: [u8; 32],
    raw: bytes::Bytes,
    undo: BlockSpentTxOuts,
    undo_bytes: usize,
    reservation: usize,
    item_reservation: usize,
}

impl FetchedBlock {
    fn retained_reserve(&self) -> usize {
        RAW_SOURCE_RESERVE + self.undo_bytes
    }
}

async fn fetch_for_decode(
    source: &dyn BlockSource,
    undo_source: &dyn BlockSource,
    height: u64,
    limits: PipelineLimits,
) -> anyhow::Result<FetchedBlock> {
    let started = Instant::now();
    let mut frame = source
        .get_block_by_height(height)
        .instrument(tracing::debug_span!(target: "btc_data_profile", "fetch_frame", height))
        .await?;
    anyhow::ensure!(frame.height == height, "source frame height mismatch");
    anyhow::ensure!(
        frame.bytes.len() <= crate::pipeline_limits::MAX_RAW_BYTES,
        "oversized raw block"
    );
    if frame.spent_txouts.is_none() {
        frame.spent_txouts = undo_source
            .get_block_spent_txouts(frame.hash)
            .instrument(tracing::debug_span!(target: "btc_data_profile", "fetch_undo", height))
            .await
            .with_context(|| format!("undo source at height {height}"))?;
    }
    let undo = frame
        .spent_txouts
        .take()
        .ok_or_else(|| anyhow::anyhow!("missing undo data at height {height}"))?;
    let undo_bytes = undo_owned_bytes(&undo)?;
    anyhow::ensure!(
        undo_bytes <= limits.undo_owned_bytes,
        "undo owned limit exceeded at height {height}"
    );
    let reservation = limits.admit_decode(0, frame.bytes.len(), undo_bytes)?;
    let item_reservation = limits.decode_item_reservation(frame.bytes.len());
    if started.elapsed() > Duration::from_secs(1) {
        tracing::warn!(
            height,
            elapsed_ms = started.elapsed().as_millis(),
            source = source.name(),
            "slow block/undo fetch"
        );
    }
    Ok(FetchedBlock {
        height,
        hash: frame.hash,
        raw: frame.bytes,
        undo,
        undo_bytes,
        reservation,
        item_reservation,
    })
}

struct DecodedFrame {
    block: BlockScanInput,
    raw_bytes: usize,
    bytes: usize,
    retained_bytes: usize,
    items: usize,
    reservation: usize,
    item_reservation: usize,
}

fn decode_fetched(frame: FetchedBlock, limits: PipelineLimits) -> anyhow::Result<DecodedFrame> {
    let FetchedBlock {
        height,
        hash,
        raw,
        undo,
        undo_bytes,
        reservation,
        item_reservation,
    } = frame;
    let _span = tracing::debug_span!(target: "btc_data_profile", "decode_block", height).entered();
    let raw_bytes = raw.len();
    let block = decode_block_frame(height, hash, raw.as_ref(), Some(&undo))?;
    drop(raw);
    drop(undo);
    let (bytes, items) = limits.charge(std::slice::from_ref(&block))?;
    let retained_bytes = crate::tip_buffer::retained_decode_bytes(&block)?;
    tracing::debug!(target: "btc_data_memory", height, raw_bytes, undo_bytes, decoded_bytes = bytes, retained_bytes, application_reservation_bytes = bytes, "decode memory sample");
    anyhow::ensure!(
        bytes <= reservation && retained_bytes <= bytes && items <= item_reservation,
        "decoded block exceeds reservation"
    );
    Ok(DecodedFrame {
        block,
        raw_bytes,
        bytes,
        retained_bytes,
        items,
        reservation,
        item_reservation,
    })
}

pub(super) async fn fetch_and_decode_chunk(
    pool: &DecodePool,
    source: &dyn BlockSource,
    undo_source: &dyn BlockSource,
    chunk_start: u64,
    chunk_count: usize,
    limits: PipelineLimits,
) -> anyhow::Result<DecodedChunk> {
    let mut carry = FetchCarry::default();
    fetch_chunk_with_carry(
        pool,
        source,
        undo_source,
        chunk_start,
        chunk_count,
        limits,
        &mut carry,
    )
    .await
}

async fn fetch_chunk_with_carry(
    pool: &DecodePool,
    source: &dyn BlockSource,
    undo_source: &dyn BlockSource,
    chunk_start: u64,
    chunk_count: usize,
    limits: PipelineLimits,
    carry: &mut FetchCarry,
) -> anyhow::Result<DecodedChunk> {
    let cancelled = &carry.cancelled;
    let carry = &mut carry.frames;
    // As in the original ordered source stream, keep independent requests in
    // flight, but charge each before admission. Only the compact decoded prefix
    // leaves this function. Blocking workers retain the lease on cancellation.
    let lease = pool
        .acquire()
        .instrument(tracing::debug_span!(target: "btc_data_profile", "decode_lease_wait"))
        .await?;
    let started = Instant::now();
    let source_reserve = limits.source_reserve()?;
    let expansion = limits
        .decode_reservation(
            crate::pipeline_limits::MAX_RAW_BYTES,
            limits.undo_owned_bytes,
        )?
        .saturating_sub(source_reserve);
    let mut fetches = FuturesOrdered::new();
    let mut decodes = FuturesOrdered::new();
    let mut pending: Option<FetchedBlock> = None;
    let mut blocks = Vec::new();
    let mut raw_bytes = 0usize;
    let mut raw_sizes = Vec::new();
    // Includes both completed prefix and all admitted blocking workers.
    let mut charged = 0usize;
    let mut application_charged = 0usize;
    let source_retained_reserve = RAW_SOURCE_RESERVE + limits.undo_owned_bytes;
    let mut items = 0usize;
    let mut offset = carry.len();
    let reused_fetches = carry.len();
    let mut peak_fetches = 0usize;
    let mut peak_decodes = 0usize;
    let mut admission_wait = Duration::ZERO;
    let result: anyhow::Result<()> = async {
        loop {
            if cancelled.load(Ordering::Relaxed) {
                break;
            }
            if blocks.len() + decodes.len() == chunk_count {
                if decodes.is_empty() {
                    break;
                }
            } else if pending.is_none() {
                pending = carry.pop_front();
            }
            // Make room for one worst-case source -> decode transition when
            // admitting multiple fetches. A lone fetch can use the remaining
            // source budget and is still checked before decode admission.
            // Each additional request costs the existing full source reserve.
            // Ready-but-not-yet-consumed frames count in FuturesOrdered::len().
            if pending.is_none() && carry.is_empty() {
                while offset < chunk_count
                    && !cancelled.load(Ordering::Relaxed)
                    && charged
                        .checked_add(source_reserve.saturating_mul(fetches.len() + 1))
                        .and_then(|n| n.checked_add(if fetches.is_empty() { 0 } else { expansion }))
                        .is_some_and(|n| n <= limits.working_bytes)
                    && application_charged
                        .checked_add(source_retained_reserve.saturating_mul(fetches.len() + 1))
                        .is_some_and(|n| n <= limits.working_bytes)
                {
                    let height = chunk_start
                        .checked_add(u64::try_from(offset)?)
                        .ok_or_else(|| anyhow::anyhow!("fetch height overflow"))?;
                    fetches.push_back(fetch_for_decode(source, undo_source, height, limits));
                    peak_fetches = peak_fetches.max(fetches.len());
                    offset += 1;
                }
            }
            if let Some(frame) = pending.as_ref() {
                let carried_bytes = carry
                    .iter()
                    .map(FetchedBlock::retained_reserve)
                    .sum::<usize>();
                let fits = charged
                    .checked_add(frame.reservation)
                    .and_then(|n| n.checked_add(source_reserve.saturating_mul(fetches.len())))
                    .and_then(|n| n.checked_add(carried_bytes))
                    .is_some_and(|n| n <= limits.working_bytes)
                    && application_charged
                        .checked_add(frame.reservation)
                        .and_then(|n| n.checked_add(carried_bytes))
                        .and_then(|n| {
                            n.checked_add(source_retained_reserve.saturating_mul(fetches.len()))
                        })
                        .is_some_and(|n| n <= limits.working_bytes)
                    && items
                        .checked_add(frame.item_reservation)
                        .is_some_and(|n| n <= limits.items);
                if fits
                    && decodes.len() < pool.parallelism
                    && blocks.len() + decodes.len() < chunk_count
                {
                    let frame = pending.take().expect("pending frame");
                    charged += frame.reservation;
                    application_charged += frame.reservation;
                    items += frame.item_reservation;
                    decodes.push_back(DecodePool::spawn(lease.clone(), move || {
                        decode_fetched(frame, limits)
                    }));
                    peak_decodes = peak_decodes.max(decodes.len());
                    continue;
                }
                // No worker can release more capacity. Return the admitted
                // prefix; the next chunk starts at the first unprocessed height.
                if decodes.is_empty() {
                    if blocks.is_empty() && !fetches.is_empty() {
                        while let Some(frame) = fetches.next().await {
                            carry.push_back(frame?);
                        }
                        continue;
                    }
                    break;
                }
            }
            if fetches.is_empty() && decodes.is_empty() {
                break;
            }
            let admission_started = Instant::now();
            let waiting_on_admission = pending.is_some();
            tokio::select! {
                frame = fetches.next(), if pending.is_none() && !fetches.is_empty() => {
                    pending = Some(frame.expect("nonempty fetch queue")?);
                }
                result = decodes.next(), if !decodes.is_empty() => {
                    let decoded = result.expect("nonempty decode queue")
                        .map_err(|e| anyhow::anyhow!("decode worker failed: {e}"))??;
                    charged = charged - decoded.reservation + decoded.retained_bytes;
                    application_charged = application_charged - decoded.reservation + decoded.bytes;
                    items = items - decoded.item_reservation + decoded.items;
                    raw_bytes = raw_bytes.checked_add(decoded.raw_bytes)
                        .ok_or_else(|| anyhow::anyhow!("raw byte counter overflow"))?;
                    raw_sizes.push(decoded.raw_bytes);
                    blocks.push(decoded.block);
                }
            }
            if waiting_on_admission {
                admission_wait += admission_started.elapsed();
            }
        }
        Ok(())
    }
    .await;
    // Keep the ordered, already downloaded suffix for the next chunk. Drain
    // all admitted work before returning so source actors cannot leak requests.
    if let Some(frame) = pending.take() {
        carry.push_front(frame);
    }
    let (fetch_result, _) = tokio::join!(
        async {
            let mut error = None;
            while let Some(frame) = fetches.next().await {
                match frame {
                    Ok(frame) => carry.push_back(frame),
                    Err(err) => {
                        error.get_or_insert(err);
                    }
                }
            }
            error.map_or(Ok(()), Err)
        },
        async { while decodes.next().await.is_some() {} }
    );
    result?;
    fetch_result?;
    tracing::debug!(target: "btc_data_profile",
        first_height = chunk_start,
        blocks = blocks.len(),
        peak_fetches,
        peak_decodes,
        reused_fetches,
        buffered_fetches = carry.len(),
        cancelled = cancelled.load(Ordering::Relaxed),
        retained_decode_bytes = charged,
        application_reservation_bytes = application_charged,
        lane_bytes = limits.working_bytes,
        admission_wait_ms = admission_wait.as_millis(),
        elapsed_ms = started.elapsed().as_millis(),
        "fetch/decode chunk"
    );
    Ok(DecodedChunk {
        blocks,
        raw_bytes,
        raw_sizes,
    })
}

#[cfg(test)]
mod tests;
