//! RocksDB-backed mutable indexing state.
//!
//! Served bytes live in the archive. RocksDB stores only outpoint lookups,
//! salted reuse membership, and the committed tip.

use crate::p2tr_indexer::{AppliedBlock, ReuseEntry, SpendLookup};
use crate::pipeline_limits::PipelineLimits;
use crate::storage::outpoint_index::{
    encode_spend_lookup, read_spend_lookup, validate_metadata, OutpointHasher,
};
use crate::storage::reuse_index::{
    encode_row as encode_reuse_row, read_row as read_reuse_row, ReuseHasher,
};
use crate::storage::rocks_policy::{RocksMemoryConfig, RocksMemoryUsage};
use bitcoin::hashes::Hash;
use bitcoin::{BlockHash, OutPoint};
use btc_data_archive::Archive;
use btc_data_core::bytes::read_array;
use rocksdb::{
    Cache, ColumnFamilyDescriptor, IteratorMode, Options, WriteBatch, WriteBufferManager,
    WriteOptions, DB,
};
use std::collections::{HashMap, HashSet};
use std::path::Path;

const KEY_DIRTY: &[u8] = b"archive_dirty";
const KEY_STORAGE_FORMAT: &[u8] = b"index_storage_format";
const STORAGE_FORMAT: &[u8] = b"be24_outpoint4_block_spends_reuse_ram_tail";
// One logical map, two disjoint families preserve mempool eligibility without
// increasing the four-byte value or duplicating outpoint records.
const CF_OUTPOINTS: &str = "outpoints";
const CF_UNSCANNABLE: &str = "outpoints_unscannable";
const CF_REUSE: &str = "reuse";
const KEY_TIP_HEIGHT: &[u8] = b"tip_height";
const KEY_TIP_HASH: &[u8] = b"tip_hash";
const KEY_NETWORK: &[u8] = b"network";
const KEY_START_HEIGHT: &[u8] = b"start_height";
const KEY_REUSE_HASH_SALT: &[u8] = b"reuse_hash_salt";
const KEY_OUTPOINT_HASH_SALT: &[u8] = b"outpoint_hash_salt";
const OUTPOINT_ROCKSDB_BLOOM_BITS_PER_KEY: f64 = 10.0;
const REUSE_ROCKSDB_BLOOM_BITS_PER_KEY: f64 = 12.0;

#[derive(Debug, Clone, Copy)]
pub struct IndexTip {
    pub height: u64,
    pub block_hash: BlockHash,
}

pub struct RocksIndexStore {
    db: std::sync::Arc<DB>,
    work_limits: PipelineLimits,
    memory_config: RocksMemoryConfig,
    block_cache: Cache,
    write_buffers: WriteBufferManager,
    reuse_hash_salt: Option<[u8; 32]>,
    outpoint_hash_salt: Option<[u8; 32]>,
}

/// Shares the existing RocksDB handle, without opening a second database.
#[derive(Clone)]
pub struct OutpointReader {
    outpoint_hash_salt: [u8; 32],
    db: std::sync::Arc<DB>,
    work_limits: PipelineLimits,
}

impl OutpointReader {
    pub fn tip(&self) -> anyhow::Result<Option<IndexTip>> {
        read_index_tip(&self.db)
    }

    pub fn lookup_outpoints(
        &self,
        outpoints: &[OutPoint],
    ) -> anyhow::Result<Vec<(OutPoint, SpendLookup)>> {
        let cf = self
            .db
            .cf_handle(CF_OUTPOINTS)
            .ok_or_else(|| anyhow::anyhow!("missing RocksDB column family {CF_OUTPOINTS}"))?;
        let unscannable = self
            .db
            .cf_handle(CF_UNSCANNABLE)
            .ok_or_else(|| anyhow::anyhow!("missing unscannable outpoint family"))?;
        self.work_limits.admit_query(outpoints.len())?;
        let hasher = OutpointHasher::new(self.outpoint_hash_salt);
        let hashes: Vec<_> = outpoints
            .iter()
            .copied()
            .map(|outpoint| hasher.hash(outpoint))
            .collect();
        let mut query_keys = HashMap::new();
        for (outpoint, hash) in outpoints.iter().zip(&hashes) {
            if let Some(previous) = query_keys.insert(hash.key, outpoint) {
                anyhow::ensure!(
                    previous == outpoint,
                    "outpoint hash collision within lookup batch"
                );
            }
        }
        let mut found = Vec::new();
        for (points, hashes) in outpoints
            .chunks(self.work_limits.lookup_batch_items)
            .zip(hashes.chunks(self.work_limits.lookup_batch_items))
        {
            let values = self
                .db
                .batched_multi_get_cf(cf, hashes.iter().map(|h| &h.key), false);
            let other_values =
                self.db
                    .batched_multi_get_cf(unscannable, hashes.iter().map(|h| &h.key), false);
            for ((outpoint, value), other) in points.iter().copied().zip(values).zip(other_values) {
                match (value?, other?) {
                    (Some(_), Some(_)) => anyhow::bail!("outpoint exists in both families"),
                    (Some(value), None) => found.push((outpoint, read_spend_lookup(&value, true)?)),
                    (None, Some(value)) => {
                        found.push((outpoint, read_spend_lookup(&value, false)?))
                    }
                    (None, None) => {}
                }
            }
        }
        Ok(found)
    }
}

fn read_index_tip(db: &DB) -> anyhow::Result<Option<IndexTip>> {
    let Some(height) = db.get(KEY_TIP_HEIGHT)? else {
        return Ok(None);
    };
    let hash = db
        .get(KEY_TIP_HASH)?
        .ok_or_else(|| anyhow::anyhow!("index tip is missing its block hash"))?;
    Ok(Some(IndexTip {
        height: u64::from_be_bytes(read_array(&height, "tip height")?),
        block_hash: bitcoin::BlockHash::from_byte_array(read_array(&hash, "tip hash")?),
    }))
}

impl RocksIndexStore {
    fn cf(&self, name: &str) -> anyhow::Result<&rocksdb::ColumnFamily> {
        self.db
            .cf_handle(name)
            .ok_or_else(|| anyhow::anyhow!("missing RocksDB column family {name}"))
    }

    pub fn open(path: impl AsRef<Path>) -> anyhow::Result<Self> {
        Self::open_with_config(path, RocksMemoryConfig::default())
    }

    pub fn open_with_config(
        path: impl AsRef<Path>,
        config: RocksMemoryConfig,
    ) -> anyhow::Result<Self> {
        let config = config.validate()?;
        let path = path.as_ref().to_path_buf();
        let block_cache = Cache::new_lru_cache(config.cache_bytes);
        let write_buffers =
            WriteBufferManager::new_write_buffer_manager(config.memtable_total_bytes, true);
        let mut db_options = Options::default();
        db_options.create_if_missing(true);
        db_options.create_missing_column_families(true);
        db_options.set_max_open_files(256);
        db_options.set_use_fsync(false);
        db_options.set_keep_log_file_num(4);
        db_options.set_max_background_jobs(config.background_jobs);
        db_options.set_max_subcompactions(config.subcompactions);
        db_options.set_max_file_opening_threads(2);
        db_options.set_write_buffer_manager(&write_buffers);
        db_options.set_manual_wal_flush(false);
        let db = DB::open_cf_descriptors(
            &db_options,
            &path,
            Self::column_families(config, &block_cache, &write_buffers),
        )?;
        validate_storage_format(&db)?;
        let has_reuse_rows = cf_has_rows(&db, CF_REUSE)?;
        let reuse_hash_salt = crate::storage::reuse_index::validate_metadata(
            db.get(KEY_REUSE_HASH_SALT)?.as_deref(),
            has_reuse_rows,
            db.get(KEY_TIP_HEIGHT)?.is_some(),
        )?;
        let outpoint_salt = db.get(KEY_OUTPOINT_HASH_SALT)?;
        let has_rows = cf_has_rows(&db, CF_OUTPOINTS)? || cf_has_rows(&db, CF_UNSCANNABLE)?;
        let outpoint_hash_salt = validate_metadata(
            outpoint_salt.as_deref(),
            has_rows,
            db.get(KEY_TIP_HEIGHT)?.is_some(),
        )?;
        Ok(Self {
            db: std::sync::Arc::new(db),
            memory_config: config,
            work_limits: PipelineLimits::default(),
            block_cache,
            write_buffers,
            reuse_hash_salt,
            outpoint_hash_salt,
        })
    }

    // Every handle shares the same explicit cache and table policy.
    fn column_families(
        config: RocksMemoryConfig,
        cache: &Cache,
        buffers: &WriteBufferManager,
    ) -> [ColumnFamilyDescriptor; 4] {
        [
            ("default", None),
            (CF_OUTPOINTS, Some(OUTPOINT_ROCKSDB_BLOOM_BITS_PER_KEY)),
            (CF_UNSCANNABLE, Some(OUTPOINT_ROCKSDB_BLOOM_BITS_PER_KEY)),
            (CF_REUSE, Some(REUSE_ROCKSDB_BLOOM_BITS_PER_KEY)),
        ]
        .map(|(name, bloom)| {
            ColumnFamilyDescriptor::new(name, config.column_options(cache, buffers, bloom))
        })
    }

    pub fn set_work_limits(&mut self, limits: PipelineLimits) -> anyhow::Result<()> {
        self.work_limits = limits.validate()?;
        Ok(())
    }
    pub fn resize_memory(
        &mut self,
        cache_bytes: usize,
        memtable_total_bytes: usize,
    ) -> anyhow::Result<()> {
        let config = RocksMemoryConfig {
            cache_bytes,
            memtable_total_bytes,
            ..self.memory_config
        }
        .validate()?;
        self.block_cache.set_capacity(config.cache_bytes);
        self.write_buffers
            .set_buffer_size(config.memtable_total_bytes);
        self.memory_config = config;
        Ok(())
    }

    /// Each row uses a 16-byte key and at most four value bytes. Reserve
    /// 64 bytes for the serialized native operation (including CF id,
    /// tags and length prefixes), separately from the transient commit maps.
    /// The caller can subtract outstanding prefetch reservations from the
    /// scratch budget. Duplicates remain conservatively charged.
    pub fn fits_commit(&self, blocks: &[AppliedBlock]) -> anyhow::Result<bool> {
        self.fits_commit_with_work_limit(blocks, self.work_limits.working_bytes)
    }
    pub fn fits_commit_with_work_limit(
        &self,
        blocks: &[AppliedBlock],
        work_bytes: usize,
    ) -> anyhow::Result<bool> {
        let rows = self.work_limits.estimated_commit_rows(blocks)?;
        Ok(rows <= self.work_limits.items
            && rows
                .checked_mul(512)
                .is_some_and(|n| n <= work_bytes.min(self.work_limits.working_bytes))
            && rows
                .checked_mul(64)
                .and_then(|n| n.checked_add(4096))
                .is_some_and(|n| n <= self.work_limits.batch_bytes))
    }

    pub fn memory_usage(&self) -> anyhow::Result<RocksMemoryUsage> {
        let mut memtable_bytes = 0u64;
        let mut table_reader_bytes = 0u64;
        for name in ["default", CF_OUTPOINTS, CF_UNSCANNABLE, CF_REUSE] {
            let cf = self.cf(name)?;
            for (property, total) in [
                ("rocksdb.cur-size-all-mem-tables", &mut memtable_bytes),
                (
                    "rocksdb.estimate-table-readers-mem",
                    &mut table_reader_bytes,
                ),
            ] {
                let value = self
                    .db
                    .property_int_value_cf(cf, property)?
                    .ok_or_else(|| {
                        anyhow::anyhow!("missing RocksDB memory property {property} for {name}")
                    })?;
                *total = total
                    .checked_add(value)
                    .ok_or_else(|| anyhow::anyhow!("RocksDB usage counter overflow"))?;
            }
        }
        Ok(RocksMemoryUsage {
            configured: self.memory_config,
            // rust-rocksdb 0.24 exposes no strict-capacity setter. LRU capacity
            // is a target; pinned reads can overcommit it. Never claim a hard cap.
            cache_capacity_is_strict: false,
            cache_usage_bytes: self.block_cache.get_usage(),
            cache_pinned_bytes: self.block_cache.get_pinned_usage(),
            write_buffer_manager_bytes: self.write_buffers.get_usage(),
            memtable_bytes,
            table_reader_bytes,
        })
    }

    pub fn ensure_meta(&self, network: &str, start_height: u64) -> anyhow::Result<()> {
        let height = start_height.to_be_bytes();
        let mut batch = WriteBatch::default();
        let mut changed = false;
        // Validate the entire pair before initializing either value.
        for (key, value) in [
            (KEY_NETWORK, network.as_bytes()),
            (KEY_START_HEIGHT, height.as_slice()),
        ] {
            if let Some(existing) = self.db.get(key)? {
                anyhow::ensure!(
                    existing.as_slice() == value,
                    "index metadata mismatch for {}",
                    String::from_utf8_lossy(key)
                );
            } else {
                batch.put(key, value);
                changed = true;
            }
        }
        if changed {
            self.write_synced(batch)?;
        }
        Ok(())
    }

    /// Generate one random server-local salt and persist it for deterministic
    /// reuse lookup across restarts. The salt is never rotated in place.
    pub fn ensure_reuse_hash_salt(&mut self) -> anyhow::Result<[u8; 32]> {
        self.ensure_reuse_hash_salt_with(crate::entropy::random_salt)
    }

    fn ensure_reuse_hash_salt_with(
        &mut self,
        generate: impl FnOnce() -> anyhow::Result<[u8; 32]>,
    ) -> anyhow::Result<[u8; 32]> {
        if let Some(salt) = self.reuse_hash_salt {
            return Ok(salt);
        }
        anyhow::ensure!(
            self.db.get(KEY_TIP_HEIGHT)?.is_none(),
            "committed index has no reuse hash salt; rebuild it"
        );
        let salt = generate()?;
        let mut batch = WriteBatch::default();
        batch.put(KEY_REUSE_HASH_SALT, salt);
        self.write_synced(batch)?;
        self.reuse_hash_salt = Some(salt);
        Ok(salt)
    }

    /// Initialize a fresh outpoint index. The salt is one synced write.
    pub fn ensure_outpoint_hash_salt(&mut self) -> anyhow::Result<[u8; 32]> {
        self.ensure_outpoint_hash_salt_with(crate::entropy::random_salt)
    }

    fn ensure_outpoint_hash_salt_with(
        &mut self,
        generate: impl FnOnce() -> anyhow::Result<[u8; 32]>,
    ) -> anyhow::Result<[u8; 32]> {
        if let Some(salt) = self.outpoint_hash_salt {
            return Ok(salt);
        }
        let salt = generate()?;
        let mut batch = WriteBatch::default();
        batch.put(KEY_OUTPOINT_HASH_SALT, salt);
        self.write_synced(batch)?;
        self.outpoint_hash_salt = Some(salt);
        Ok(salt)
    }

    pub fn tip(&self) -> anyhow::Result<Option<IndexTip>> {
        read_index_tip(&self.db)
    }

    /// Read-only lookup handle that can be shared with the indexer's IPC thread.
    pub fn outpoint_reader(&self) -> anyhow::Result<OutpointReader> {
        Ok(OutpointReader {
            outpoint_hash_salt: self
                .outpoint_hash_salt
                .ok_or_else(|| anyhow::anyhow!("outpoint hash salt is not initialized"))?,
            db: std::sync::Arc::clone(&self.db),
            work_limits: self.work_limits,
        })
    }

    pub fn lookup_outpoints(
        &self,
        outpoints: &[OutPoint],
    ) -> anyhow::Result<Vec<(OutPoint, SpendLookup)>> {
        self.outpoint_reader()?.lookup_outpoints(outpoints)
    }

    pub fn lookup_reuse(&self, keys: &[[u8; 32]]) -> anyhow::Result<Vec<([u8; 32], ReuseEntry)>> {
        let salt = self
            .reuse_hash_salt
            .ok_or_else(|| anyhow::anyhow!("reuse hash salt is not initialized"))?;
        self.work_limits.admit_query(keys.len())?;
        let hasher = ReuseHasher::new(salt);
        let hashes = keys
            .iter()
            .copied()
            .map(|key| (key, hasher.hash(key)))
            .collect::<Vec<_>>();
        let mut query_keys = HashMap::new();
        for (key, hash) in &hashes {
            if let Some(previous) = query_keys.insert(hash.key, key) {
                anyhow::ensure!(previous == key, "reuse hash collision within lookup batch");
            }
        }
        let cf = self.cf(CF_REUSE)?;
        let mut found = Vec::new();
        for hashes in hashes.chunks(self.work_limits.lookup_batch_items) {
            let values =
                self.db
                    .batched_multi_get_cf(cf, hashes.iter().map(|(_, h)| &h.key), false);
            for ((key, _), value) in hashes.iter().copied().zip(values) {
                if let Some(row) = value? {
                    found.push((key, read_reuse_row(&row)?));
                }
            }
        }
        Ok(found)
    }

    pub fn commit_applied_blocks(
        &mut self,
        blocks: &[AppliedBlock],
        tip_height: u64,
        tip_hash: BlockHash,
    ) -> anyhow::Result<()> {
        let salt = self
            .reuse_hash_salt
            .ok_or_else(|| anyhow::anyhow!("reuse hash salt is not initialized"))?;
        let outpoint_salt = self
            .outpoint_hash_salt
            .ok_or_else(|| anyhow::anyhow!("outpoint hash salt is not initialized"))?;
        let reuse_hasher = ReuseHasher::new(salt);
        let outpoint_hasher = OutpointHasher::new(outpoint_salt);
        anyhow::ensure!(self.fits_commit(blocks)?, "commit exceeds pipeline budget");
        let (batch, outpoint_deletes, netted_outpoints) =
            tracing::debug_span!(target: "btc_data_profile", "build_rocks_batch").in_scope(
                || {
                    self.build_commit_batch(
                        blocks,
                        tip_height,
                        tip_hash,
                        &reuse_hasher,
                        &outpoint_hasher,
                    )
                },
            )?;
        let deletes = outpoint_deletes + 1; // Includes the dirty-marker deletion.
        let puts = batch.len() - deletes;
        let batch_bytes = batch.size_in_bytes();
        tracing::debug_span!(target: "btc_data_profile", "sync_rocks_wal")
            .in_scope(|| self.write_synced(batch))?;
        tracing::info!(
            target: "btc_data_indexer::commit",
            tip_height,
            blocks = blocks.len(),
            puts,
            deletes,
            batch_bytes,
            netted_outpoints,
            "durable index commit"
        );
        Ok(())
    }

    fn build_commit_batch(
        &self,
        blocks: &[AppliedBlock],
        tip_height: u64,
        tip_hash: BlockHash,
        reuse_hasher: &ReuseHasher,
        outpoint_hasher: &OutpointHasher,
    ) -> anyhow::Result<(WriteBatch, usize, usize)> {
        let mut batch = WriteBatch::default();
        let (outpoint_deletes, netted_outpoints) =
            self.append_outpoint_rows(blocks, outpoint_hasher, &mut batch)?;
        self.append_reuse_rows(blocks, reuse_hasher, &mut batch)?;
        batch.delete(KEY_DIRTY);
        batch.put(KEY_TIP_HEIGHT, tip_height.to_be_bytes());
        batch.put(KEY_TIP_HASH, tip_hash.as_byte_array());
        Ok((batch, outpoint_deletes, netted_outpoints))
    }

    /// Net transient outpoints before adding operations to the native batch.
    /// Archive spend streams and reuse first sightings are not netted.
    fn append_outpoint_rows(
        &self,
        blocks: &[AppliedBlock],
        outpoint_hasher: &OutpointHasher,
        batch: &mut WriteBatch,
    ) -> anyhow::Result<(usize, usize)> {
        let mut spent_keys = HashSet::new();
        let mut spends = Vec::new();
        for block in blocks {
            let height = block.storage_block.height;
            for spent in &block.spent_utxos {
                let key = outpoint_hasher.hash(spent.outpoint).key;
                anyhow::ensure!(spent_keys.insert(key), "duplicate spent outpoint in commit");
                anyhow::ensure!(
                    u64::from(spent.status.spent_height()) == height,
                    "spent outpoint metadata mismatch"
                );
                spends.push((key, spent, height));
            }
        }
        let mut created_rows = HashMap::new();
        for block in blocks {
            for created in &block.created_utxos {
                let key = outpoint_hasher.hash(created.outpoint).key;
                anyhow::ensure!(
                    created_rows
                        .insert(key, (created, block.storage_block.height))
                        .is_none(),
                    "duplicate created outpoint in commit"
                );
                if !spent_keys.contains(&key) {
                    let cf = self.outpoint_family(created.lookup.eligible)?;
                    batch.put_cf(cf, key, encode_spend_lookup(created.lookup));
                }
            }
        }

        let mut durable = [Vec::new(), Vec::new()];
        let mut netted = 0;
        for (key, spent, height) in spends {
            if let Some((created, created_height)) = created_rows.get(&key) {
                anyhow::ensure!(
                    created.outpoint == spent.outpoint
                        && created.lookup.tid == spent.tid
                        && created.lookup.eligible == spent.eligible
                        && *created_height <= height,
                    "spent outpoint metadata mismatch"
                );
                netted += 1;
            } else {
                durable[usize::from(spent.eligible)].push((key, spent.tid));
            }
        }
        let mut deletes = 0;
        for (eligible, rows) in [false, true].into_iter().zip(&durable) {
            let cf = self.outpoint_family(eligible)?;
            for chunk in rows.chunks(self.work_limits.lookup_batch_items) {
                let values =
                    self.db
                        .batched_multi_get_cf(cf, chunk.iter().map(|(key, _)| key), false);
                for ((key, tid), value) in chunk.iter().zip(values) {
                    let row =
                        value?.ok_or_else(|| anyhow::anyhow!("spent outpoint row is missing"))?;
                    let lookup = read_spend_lookup(&row, eligible)?;
                    anyhow::ensure!(lookup.tid == *tid, "spent outpoint metadata mismatch");
                    batch.delete_cf(cf, key);
                    deletes += 1;
                }
            }
        }
        Ok((deletes, netted))
    }

    /// Persist first sightings only; subsequent observations never rewrite them.
    fn append_reuse_rows(
        &self,
        blocks: &[AppliedBlock],
        reuse_hasher: &ReuseHasher,
        batch: &mut WriteBatch,
    ) -> anyhow::Result<()> {
        let mut pending = HashMap::new();
        let mut rows = Vec::new();
        for block in blocks {
            let height = block.storage_block.height;
            for (key, entry) in &block.reuse_updates {
                let hash = reuse_hasher.hash(*key).key;
                anyhow::ensure!(
                    entry.first_seen <= height,
                    "reuse first-seen height is in the future"
                );
                if let Some((previous_key, previous_entry)) = pending.get(&hash) {
                    anyhow::ensure!(
                        previous_key == key,
                        "reuse hash collision within commit batch"
                    );
                    anyhow::ensure!(
                        *previous_entry == *entry,
                        "reuse first-seen height cannot be reset"
                    );
                } else {
                    pending.insert(hash, (*key, *entry));
                    rows.push((hash, *entry, height));
                }
            }
        }
        let cf = self.cf(CF_REUSE)?;
        for chunk in rows.chunks(self.work_limits.lookup_batch_items) {
            let values =
                self.db
                    .batched_multi_get_cf(cf, chunk.iter().map(|(key, _, _)| key), false);
            for ((key, entry, height), value) in chunk.iter().zip(values) {
                if let Some(row) = value? {
                    anyhow::ensure!(
                        read_reuse_row(&row)?.observe(*height)? == *entry,
                        "reuse first-seen height cannot be reset"
                    );
                } else {
                    anyhow::ensure!(
                        entry.first_seen == *height,
                        "new reuse entry must start at observation height"
                    );
                    batch.put_cf(cf, key, encode_reuse_row(*entry)?);
                }
            }
        }
        Ok(())
    }

    fn outpoint_family(&self, eligible: bool) -> anyhow::Result<&rocksdb::ColumnFamily> {
        self.cf(if eligible {
            CF_OUTPOINTS
        } else {
            CF_UNSCANNABLE
        })
    }

    /// Synced intent precedes immutable archive publication and the durable DB commit.
    pub fn begin_commit(&self, archive: &Archive, blocks: &[AppliedBlock]) -> anyhow::Result<()> {
        anyhow::ensure!(self.fits_commit(blocks)?, "commit exceeds pipeline budget");
        anyhow::ensure!(
            !self.is_dirty()?,
            "unfinished recovery; restore before committing"
        );
        let mut batch = WriteBatch::default();
        batch.put(KEY_DIRTY, []);
        self.write_synced(batch)?;
        archive.begin_recovery()
    }
    pub fn is_dirty(&self) -> anyhow::Result<bool> {
        Ok(self.db.get(KEY_DIRTY)?.is_some())
    }

    fn write_synced(&self, batch: WriteBatch) -> anyhow::Result<()> {
        anyhow::ensure!(
            batch.size_in_bytes() <= self.work_limits.batch_bytes,
            "native write batch exceeds byte budget"
        );

        let mut options = WriteOptions::default();
        options.set_sync(true);
        options.disable_wal(false);
        self.db.write_opt(batch, &options)?;
        Ok(())
    }

    pub fn flush(&self) -> anyhow::Result<()> {
        self.db.flush()?;
        for name in [CF_OUTPOINTS, CF_UNSCANNABLE, CF_REUSE] {
            let cf = self.cf(name)?;
            self.db.flush_cf(cf)?;
        }
        Ok(())
    }
}

fn validate_storage_format(db: &DB) -> anyhow::Result<()> {
    // Reject earlier index layouts instead of interpreting them as the current
    // four-family layout. No in-place migration is performed.
    match db.get(KEY_STORAGE_FORMAT)? {
        Some(value) => anyhow::ensure!(
            value == STORAGE_FORMAT,
            "unsupported index storage layout; rebuild the index"
        ),
        None => {
            let has_existing_index =
                db.get(KEY_REUSE_HASH_SALT)?.is_some() || db.get(KEY_OUTPOINT_HASH_SALT)?.is_some();
            anyhow::ensure!(
                !has_existing_index,
                "index uses an older storage layout; rebuild the index"
            );
            db.put(KEY_STORAGE_FORMAT, STORAGE_FORMAT)?;
        }
    }
    Ok(())
}

fn cf_has_rows(db: &DB, name: &str) -> anyhow::Result<bool> {
    let cf = db
        .cf_handle(name)
        .ok_or_else(|| anyhow::anyhow!("missing RocksDB column family {name}"))?;
    Ok(db
        .iterator_cf(cf, IteratorMode::Start)
        .next()
        .transpose()?
        .is_some())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::outpoint_index::{encode_spend_lookup, read_spend_lookup};

    fn reuse_block(height: u64, hash_byte: u8, keys: &[[u8; 32]]) -> AppliedBlock {
        AppliedBlock {
            storage_block: btc_data_archive::model::StoredLightBlock {
                height,
                block_hash: bitcoin::BlockHash::from_byte_array([hash_byte; 32]),
                previous_block_hash: bitcoin::BlockHash::from_byte_array([0; 32]),
                first_tid: 0,
                p2tr_output_count: 0,
                tweaks: vec![],
                outputs: vec![],
                spent_tids: Box::default(),
                script_spent_tids: Box::default(),
            },
            reuse_updates: keys
                .iter()
                .copied()
                .map(|key| (key, ReuseEntry::at(height)))
                .collect(),
            created_utxos: vec![],
            spent_utxos: vec![],
        }
    }

    #[test]
    fn commit_admission_separates_native_bytes_from_scratch_budget() {
        let dir = crate::test_support::TestDir::new("commit-admission");
        let mut store = RocksIndexStore::open(dir.path().join("db")).unwrap();
        store.ensure_meta("regtest", 100).unwrap();
        store.ensure_reuse_hash_salt().unwrap();
        store.ensure_outpoint_hash_salt().unwrap();
        let limits = PipelineLimits {
            batch_bytes: 512 * 1024,
            ..PipelineLimits::default()
        };
        store.set_work_limits(limits).unwrap();
        let keys: Vec<_> = (0u32..4096)
            .map(|i| {
                let mut key = [0; 32];
                key[..4].copy_from_slice(&i.to_be_bytes());
                key
            })
            .collect();
        let block = reuse_block(100, 1, &keys);
        let blocks = [block];
        let rows = limits.estimated_commit_rows(&blocks).unwrap();
        assert!(rows * 256 > limits.batch_bytes);
        assert!(store.fits_commit(&blocks).unwrap());
        assert!(!store
            .fits_commit_with_work_limit(&blocks, rows * 512 - 1)
            .unwrap());
        assert!(store
            .fits_commit_with_work_limit(&blocks, rows * 512)
            .unwrap());
        store
            .commit_applied_blocks(&blocks, 100, blocks[0].storage_block.block_hash)
            .unwrap();
        assert_eq!(store.lookup_reuse(&keys).unwrap().len(), keys.len());
    }

    #[test]
    fn permanent_reuse_preserves_first_sighting_across_commits_and_restart() {
        let dir = crate::test_support::TestDir::new("reuse-permanent");
        let path = dir.path().join("db");
        let keys = [[1; 32], [2; 32], [3; 32]];
        let mut store = RocksIndexStore::open(&path).unwrap();
        store.ensure_meta("regtest", 100).unwrap();
        let salt = store.ensure_reuse_hash_salt().unwrap();
        store.ensure_outpoint_hash_salt().unwrap();
        let first = reuse_block(100, 10, &[keys[0], keys[1], keys[0]]);
        let mut later = reuse_block(1108, 11, &[keys[0], keys[2]]);
        later.reuse_updates[0].1 = ReuseEntry::at(100);
        let tip = later.storage_block.block_hash;
        store
            .commit_applied_blocks(&[first, later], 1108, tip)
            .unwrap();
        let expected = vec![
            (keys[0], ReuseEntry::at(100)),
            (keys[1], ReuseEntry::at(100)),
            (keys[2], ReuseEntry::at(1108)),
        ];
        assert_eq!(store.lookup_reuse(&keys).unwrap(), expected);
        drop(store);
        let mut reopened = RocksIndexStore::open(&path).unwrap();
        assert_eq!(reopened.lookup_reuse(&keys).unwrap(), expected);
        let mut repeat = reuse_block(3000, 12, &[keys[0]]);
        let tip = repeat.storage_block.block_hash;
        assert!(reopened
            .commit_applied_blocks(std::slice::from_ref(&repeat), 3000, tip)
            .is_err());
        repeat.reuse_updates[0].1 = ReuseEntry::at(100);
        reopened
            .commit_applied_blocks(&[repeat], 3000, tip)
            .unwrap();
        assert_eq!(reopened.lookup_reuse(&keys).unwrap(), expected);
        let cf = reopened.cf(CF_REUSE).unwrap();
        let rows = reopened
            .db
            .iterator_cf(cf, IteratorMode::Start)
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(rows.len(), 3);
        for (key, entry) in expected {
            let value = reopened
                .db
                .get_cf(cf, ReuseHasher::new(salt).hash(key).key)
                .unwrap()
                .unwrap();
            assert_eq!(value, encode_reuse_row(entry).unwrap());
        }
    }

    #[test]
    fn entropy_failure_leaves_both_salt_pairs_uninitialized_and_retryable() {
        let dir = crate::test_support::TestDir::new("salt-entropy-failure");
        let path = dir.path().join("db");
        let mut store = RocksIndexStore::open(&path).unwrap();
        for reuse in [true, false] {
            let fail = || Err(anyhow::anyhow!("injected OS entropy failure"));
            let error = if reuse {
                store.ensure_reuse_hash_salt_with(fail)
            } else {
                store.ensure_outpoint_hash_salt_with(fail)
            };
            assert!(error.unwrap_err().to_string().contains("entropy failure"));
        }
        for key in [KEY_REUSE_HASH_SALT, KEY_OUTPOINT_HASH_SALT] {
            assert!(store.db.get(key).unwrap().is_none());
        }
        assert!(store.reuse_hash_salt.is_none());
        assert!(store.outpoint_hash_salt.is_none());
        assert!(store.tip().unwrap().is_none());
        drop(store);
        let mut store = RocksIndexStore::open(&path).unwrap();
        let reuse = store.ensure_reuse_hash_salt_with(|| Ok([17; 32])).unwrap();
        assert!(store
            .ensure_outpoint_hash_salt_with(|| Err(anyhow::anyhow!("entropy failure")))
            .is_err());
        assert_eq!(store.db.get(KEY_REUSE_HASH_SALT).unwrap().unwrap(), reuse);
        assert!(store.db.get(KEY_OUTPOINT_HASH_SALT).unwrap().is_none());
        assert_eq!(
            store
                .ensure_outpoint_hash_salt_with(|| Ok([23; 32]))
                .unwrap(),
            [23; 32]
        );
        drop(store);
        let mut store = RocksIndexStore::open(&path).unwrap();
        assert_eq!(
            store
                .ensure_reuse_hash_salt_with(|| panic!("must not request entropy on reopen"))
                .unwrap(),
            [17; 32]
        );
        assert_eq!(
            store
                .ensure_outpoint_hash_salt_with(|| panic!("must not request entropy on reopen"))
                .unwrap(),
            [23; 32]
        );
        drop(store);
        DB::destroy(&Options::default(), path).unwrap();
    }

    #[test]
    fn os_salts_are_separate_and_stable_after_initialization() {
        let dir = crate::test_support::TestDir::new("separate-os-salts");
        let path = dir.path().join("db");
        let mut store = RocksIndexStore::open(&path).unwrap();
        let reuse = store.ensure_reuse_hash_salt().unwrap();
        let outpoint = store.ensure_outpoint_hash_salt().unwrap();
        // Smoke regression for accidentally sharing one cached salt; not an entropy estimate.
        assert_ne!(reuse, outpoint);
        assert_eq!(
            store
                .ensure_reuse_hash_salt_with(|| panic!("cached salt"))
                .unwrap(),
            reuse
        );
        assert_eq!(
            store
                .ensure_outpoint_hash_salt_with(|| panic!("cached salt"))
                .unwrap(),
            outpoint
        );
        drop(store);
        let mut store = RocksIndexStore::open(&path).unwrap();
        assert_eq!(
            store
                .ensure_reuse_hash_salt_with(|| panic!("persisted salt"))
                .unwrap(),
            reuse
        );
        assert_eq!(
            store
                .ensure_outpoint_hash_salt_with(|| panic!("persisted salt"))
                .unwrap(),
            outpoint
        );
        drop(store);
        DB::destroy(&Options::default(), path).unwrap();
    }

    #[test]
    fn reuse_hash_is_deterministic_for_one_server_salt() {
        let key = [7u8; 32];
        assert_eq!(
            ReuseHasher::new([1; 32]).hash(key),
            ReuseHasher::new([1; 32]).hash(key)
        );
        assert_ne!(
            ReuseHasher::new([1; 32]).hash(key),
            ReuseHasher::new([2; 32]).hash(key)
        );
    }

    #[test]
    fn random_reuse_salt_survives_restart() {
        let dir = crate::test_support::TestDir::new("reuse-salt");
        let path = dir.path().join("db");
        let expected = {
            let mut store = RocksIndexStore::open(&path).unwrap();
            store.ensure_meta("regtest", 100).unwrap();
            store.ensure_reuse_hash_salt().unwrap()
        };
        let mut reopened = RocksIndexStore::open(&path).unwrap();
        reopened.ensure_meta("regtest", 100).unwrap();
        assert_eq!(reopened.ensure_reuse_hash_salt().unwrap(), expected);
        drop(reopened);
        DB::destroy(&Options::default(), path).unwrap();
    }

    #[test]
    fn compact_reuse_rows_survive_restart_and_reject_invalid_lengths() {
        let dir = crate::test_support::TestDir::new("checked-reuse");
        let path = dir.path().join("db");
        let mut store = RocksIndexStore::open(&path).unwrap();
        let salt = store.ensure_reuse_hash_salt().unwrap();
        let key = [7; 32];
        let hash = ReuseHasher::new(salt).hash(key);
        let cf = store.db.cf_handle(CF_REUSE).unwrap();
        store
            .db
            .put_cf(cf, hash.key, encode_reuse_row(ReuseEntry::at(100)).unwrap())
            .unwrap();
        assert_eq!(
            store.lookup_reuse(&[key, key]).unwrap(),
            vec![(key, ReuseEntry::at(100)), (key, ReuseEntry::at(100))]
        );
        drop(store);
        let mut store = RocksIndexStore::open(&path).unwrap();
        store.ensure_outpoint_hash_salt().unwrap();
        assert_eq!(
            store.lookup_reuse(&[key]).unwrap(),
            vec![(key, ReuseEntry::at(100))]
        );
        let cf = store.db.cf_handle(CF_REUSE).unwrap();
        store.db.put_cf(cf, hash.key, [0; 11]).unwrap();
        assert!(store.lookup_reuse(&[key]).is_err());
        let attempted = AppliedBlock {
            storage_block: btc_data_archive::model::StoredLightBlock {
                height: 100,
                block_hash: bitcoin::BlockHash::from_byte_array([1; 32]),
                previous_block_hash: bitcoin::BlockHash::from_byte_array([0; 32]),
                first_tid: 0,
                p2tr_output_count: 0,
                tweaks: vec![],
                outputs: vec![],
                spent_tids: Box::default(),
                script_spent_tids: Box::default(),
            },
            reuse_updates: vec![(key, ReuseEntry::at(100))],
            created_utxos: vec![],
            spent_utxos: vec![],
        };
        assert!(store
            .commit_applied_blocks(
                &[attempted],
                100,
                bitcoin::BlockHash::from_byte_array([1; 32])
            )
            .is_err());
        assert!(store.tip().unwrap().is_none());
        let cf = store.db.cf_handle(CF_REUSE).unwrap();
        store.db.put_cf(cf, hash.key, 100u32.to_be_bytes()).unwrap();
        assert!(store.lookup_reuse(&[key]).is_err());
        drop(store);
        DB::destroy(&Options::default(), path).unwrap();
    }

    #[test]
    fn outpoint_metadata_roundtrips() {
        for expected in [
            SpendLookup {
                tid: 42,
                eligible: true,
            },
            SpendLookup {
                tid: 43,
                eligible: false,
            },
        ] {
            assert_eq!(
                read_spend_lookup(&encode_spend_lookup(expected), expected.eligible).unwrap(),
                expected
            );
        }
    }
    #[test]
    fn outpoint_salt_survives_restart() {
        let dir = crate::test_support::TestDir::new("outpoint-salt");
        let path = dir.path().join("db");
        let expected = {
            let mut store = RocksIndexStore::open(&path).unwrap();
            store.ensure_outpoint_hash_salt().unwrap()
        };
        let mut store = RocksIndexStore::open(&path).unwrap();
        assert_eq!(store.ensure_outpoint_hash_salt().unwrap(), expected);
        drop(store);
        DB::destroy(&Options::default(), path).unwrap();
    }

    #[test]
    fn compact_lookup_and_delete_use_the_same_hash() {
        let dir = crate::test_support::TestDir::new("outpoint-lookup");
        let path = dir.path().join("db");
        let mut store = RocksIndexStore::open(&path).unwrap();
        store
            .set_work_limits(PipelineLimits {
                lookup_batch_items: 1,
                ..PipelineLimits::low_memory()
            })
            .unwrap();
        assert!(store.outpoint_reader().is_err());
        let salt = store.ensure_outpoint_hash_salt().unwrap();
        let reader = store.outpoint_reader().unwrap();
        let outpoint = OutPoint {
            txid: bitcoin::Txid::from_byte_array([1; 32]),
            vout: 257,
        };
        let key = OutpointHasher::new(salt).hash(outpoint).key;
        let expected = SpendLookup {
            tid: 42,
            eligible: true,
        };
        let cf = store.db.cf_handle(CF_OUTPOINTS).unwrap();
        store
            .db
            .put_cf(cf, key, encode_spend_lookup(expected))
            .unwrap();
        assert_eq!(
            store.lookup_outpoints(&[outpoint, outpoint]).unwrap(),
            vec![(outpoint, expected), (outpoint, expected)]
        );
        assert_eq!(
            reader.lookup_outpoints(&[outpoint]).unwrap(),
            vec![(outpoint, expected)]
        );
        let mut batch = WriteBatch::default();
        batch.delete_cf(cf, key);
        store.db.write(batch).unwrap();
        assert!(store.lookup_outpoints(&[outpoint]).unwrap().is_empty());
        drop(reader);
        drop(store);
        DB::destroy(&Options::default(), path).unwrap();
    }

    #[test]
    fn populated_database_without_salt_is_rejected() {
        let dir = crate::test_support::TestDir::new("unsalted-outpoint");
        let path = dir.path().join("db");
        {
            let store = RocksIndexStore::open(&path).unwrap();
            let cf = store.db.cf_handle(CF_OUTPOINTS).unwrap();
            store.db.put_cf(cf, [1u8; 36], [0u8; 13]).unwrap();
        }
        let error = match RocksIndexStore::open(&path) {
            Ok(_) => panic!("unsalted populated DB was accepted"),
            Err(error) => error,
        };
        assert!(error.to_string().contains("no hash salt"));
        DB::destroy(&Options::default(), path).unwrap();
    }
}

#[path = "index_store_reset.rs"]
mod reset;

#[cfg(test)]
#[path = "index_store_memory_tests.rs"]
mod memory_tests;

#[cfg(test)]
#[path = "index_store_recovery_tests.rs"]
mod recovery_tests;
