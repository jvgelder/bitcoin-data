//! Explicit per-store RocksDB budgets. None is a process RSS guarantee.
use rocksdb::{BlockBasedIndexType, BlockBasedOptions, Cache, Options, WriteBufferManager};
use serde::Serialize;

const MIB: usize = 1024 * 1024;

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
pub struct RocksMemoryConfig {
    pub cache_bytes: usize,
    pub memtable_total_bytes: usize,
    pub memtable_bytes: usize,
    pub max_write_buffers: i32,
    pub background_jobs: i32,
    pub subcompactions: u32,
    pub compaction_input_bytes: u64,
}

impl Default for RocksMemoryConfig {
    fn default() -> Self {
        Self {
            cache_bytes: 128 * MIB,
            memtable_total_bytes: 64 * MIB,
            memtable_bytes: 8 * MIB,
            max_write_buffers: 2,
            background_jobs: 2,
            subcompactions: 1,
            compaction_input_bytes: 64 * MIB as u64,
        }
    }
}

impl RocksMemoryConfig {
    pub fn validate(self) -> anyhow::Result<Self> {
        for (name, bytes) in [
            ("cache", self.cache_bytes),
            ("total memtable", self.memtable_total_bytes),
            ("per-CF memtable", self.memtable_bytes),
        ] {
            anyhow::ensure!(
                (MIB..=8 * 1024 * MIB).contains(&bytes),
                "RocksDB {name} bytes must be between 1 MiB and 8 GiB"
            );
        }
        anyhow::ensure!(self.memtable_bytes.checked_mul(4).is_some_and(|n| n <= self.memtable_total_bytes), "RocksDB total memtable budget must cover one memtable for each of four column families");
        anyhow::ensure!(
            (2..=4).contains(&self.max_write_buffers),
            "RocksDB max write buffers must be 2..=4"
        );
        anyhow::ensure!(
            (2..=16).contains(&self.background_jobs),
            "RocksDB background jobs must be 2..=16"
        );
        anyhow::ensure!(
            (1..=4).contains(&self.subcompactions)
                && self.subcompactions <= self.background_jobs as u32,
            "RocksDB subcompactions must be 1..=4 and no greater than background jobs"
        );
        anyhow::ensure!(
            (4 * MIB as u64..=1024 * MIB as u64).contains(&self.compaction_input_bytes),
            "RocksDB compaction input bytes must be between 4 MiB and 1 GiB"
        );
        Ok(self)
    }

    pub(crate) fn column_options(
        self,
        cache: &Cache,
        manager: &WriteBufferManager,
        bloom_bits: Option<f64>,
    ) -> Options {
        let mut options = Options::default();
        options.set_write_buffer_size(self.memtable_bytes);
        options.set_max_write_buffer_number(self.max_write_buffers);
        options.set_min_write_buffer_number_to_merge(1);
        options.set_max_write_buffer_size_to_maintain(0);
        options.set_arena_block_size(64 * 1024);
        options.set_write_buffer_manager(manager);
        options.set_target_file_size_base(self.memtable_bytes as u64);
        options.set_max_bytes_for_level_base((self.memtable_bytes as u64) * 4);
        options.set_max_compaction_bytes(self.compaction_input_bytes);
        options.set_max_subcompactions(self.subcompactions);
        options.set_compaction_readahead_size(0);
        let mut table = BlockBasedOptions::default();
        table.set_block_cache(cache);
        table.set_block_size(4096);
        table.set_cache_index_and_filter_blocks(true);
        table.set_pin_l0_filter_and_index_blocks_in_cache(false);
        table.set_pin_top_level_index_and_filter(false);
        table.set_index_type(BlockBasedIndexType::TwoLevelIndexSearch);
        table.set_partition_filters(true);
        table.set_metadata_block_size(4096);
        if let Some(bits) = bloom_bits {
            table.set_bloom_filter(bits, false);
            table.set_whole_key_filtering(true);
        }
        options.set_block_based_table_factory(&table);
        options
    }
}

#[derive(Debug, Serialize)]
pub struct RocksMemoryUsage {
    pub configured: RocksMemoryConfig,
    pub cache_capacity_is_strict: bool,
    pub cache_usage_bytes: usize,
    pub cache_pinned_bytes: usize,
    pub write_buffer_manager_bytes: usize,
    pub memtable_bytes: u64,
    pub table_reader_bytes: u64,
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_disabled_overflowing_and_inconsistent_budgets() {
        assert!(RocksMemoryConfig::default().validate().is_ok());
        for config in [
            RocksMemoryConfig {
                cache_bytes: 0,
                ..Default::default()
            },
            RocksMemoryConfig {
                memtable_bytes: usize::MAX,
                ..Default::default()
            },
            RocksMemoryConfig {
                memtable_total_bytes: MIB,
                ..Default::default()
            },
            RocksMemoryConfig {
                max_write_buffers: 1,
                ..Default::default()
            },
            RocksMemoryConfig {
                background_jobs: 0,
                ..Default::default()
            },
            RocksMemoryConfig {
                subcompactions: 3,
                ..Default::default()
            },
            RocksMemoryConfig {
                compaction_input_bytes: u64::MAX,
                ..Default::default()
            },
        ] {
            assert!(config.validate().is_err(), "{config:?}");
        }
    }
}
