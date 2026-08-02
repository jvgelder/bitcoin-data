use bitcoindata_index_store_checks::storage::rocks_policy::RocksMemoryConfig;

pub(crate) fn crash_config() -> RocksMemoryConfig {
    RocksMemoryConfig {
        cache_bytes: 1024 * 1024,
        memtable_total_bytes: 6 * 1024 * 1024,
        memtable_bytes: 1024 * 1024,
        compaction_input_bytes: 4 * 1024 * 1024,
        ..Default::default()
    }
}
