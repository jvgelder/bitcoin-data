//! A reproducible shared-payload/copying-control comparison, not a mainnet benchmark.
use bitcoin::hashes::Hash;
use btc_data_archive::manifest::{ChainTip, Manifest};
use btc_data_archive::model::{StoredLightBlock, StoredOutputEntry, TweakEntry};
use btc_data_server::{archive_reader::FileArchive, policy::ResponsePolicy};
use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Instant;
#[path = "../support/test_dir.rs"]
mod test_dir;
static LIVE: AtomicUsize = AtomicUsize::new(0);
static PEAK: AtomicUsize = AtomicUsize::new(0);
struct Counting;
fn charge(n: usize) {
    let live = LIVE.fetch_add(n, Ordering::Relaxed) + n;
    PEAK.fetch_max(live, Ordering::Relaxed);
}
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, l: Layout) -> *mut u8 {
        let p = System.alloc(l);
        if !p.is_null() {
            charge(l.size());
        }
        p
    }
    unsafe fn dealloc(&self, p: *mut u8, l: Layout) {
        System.dealloc(p, l);
        LIVE.fetch_sub(l.size(), Ordering::Relaxed);
    }
    unsafe fn realloc(&self, p: *mut u8, l: Layout, n: usize) -> *mut u8 {
        let p = System.realloc(p, l, n);
        if !p.is_null() {
            if n >= l.size() {
                charge(n - l.size());
            } else {
                LIVE.fetch_sub(l.size() - n, Ordering::Relaxed);
            }
        }
        p
    }
}
#[global_allocator]
static ALLOCATOR: Counting = Counting;
#[cfg(target_os = "linux")]
fn resident_pages(path: &std::path::Path) -> anyhow::Result<usize> {
    use std::os::fd::AsRawFd;
    let file = std::fs::File::open(path)?;
    let len = usize::try_from(file.metadata()?.len())?;
    if len == 0 {
        return Ok(0);
    }
    unsafe {
        let page = libc::sysconf(libc::_SC_PAGESIZE);
        anyhow::ensure!(page > 0, "page size unavailable");
        let page = page as usize;
        let mapping = libc::mmap(
            std::ptr::null_mut(),
            len,
            libc::PROT_NONE,
            libc::MAP_SHARED,
            file.as_raw_fd(),
            0,
        );
        anyhow::ensure!(
            mapping != libc::MAP_FAILED,
            "measurement mmap failed: {}",
            std::io::Error::last_os_error()
        );
        let mut pages = vec![0u8; len.div_ceil(page)];
        let result = libc::mincore(mapping, len, pages.as_mut_ptr());
        let error = std::io::Error::last_os_error();
        libc::munmap(mapping, len);
        anyhow::ensure!(result == 0, "mincore unavailable: {}", error);
        Ok(pages.iter().filter(|v| **v & 1 == 1).count() * page)
    }
}
fn main() -> anyhow::Result<()> {
    let args = std::env::args().collect::<Vec<_>>();
    let mode = args.get(1).map(String::as_str).unwrap_or("shared");
    anyhow::ensure!(
        matches!(mode, "shared" | "copy-control"),
        "mode must be shared or copy-control"
    );
    let root = test_dir::TestDir::new("archive-io");
    let archive = FileArchive::new(root.path());
    {
        let mut point = [1; 33];
        point[0] = 2;
        let block = StoredLightBlock {
            height: 1,
            block_hash: bitcoin::BlockHash::from_byte_array([1; 32]),
            previous_block_hash: bitcoin::BlockHash::from_byte_array([0; 32]),
            first_tid: 0,
            p2tr_output_count: 65535,
            tweaks: vec![TweakEntry {
                output_count: 65535,
                tweak: point.into(),
            }],
            outputs: (0..65535u32)
                .map(|tid| {
                    let mut key = [0u8; 32];
                    key[..4].copy_from_slice(&tid.to_le_bytes());
                    StoredOutputEntry {
                        tid,
                        key: btc_data_archive::model::output_key::OutputKey::new(
                            bitcoin::BlockHash::from_byte_array([1; 32]),
                            key,
                        ),
                    }
                })
                .collect(),
            spent_tids: Box::default(),
            script_spent_tids: Box::default(),
        };
        let mut batch = btc_data_archive::write_batch::ArchiveWriteBatch::new();
        archive.archive().begin_recovery()?;
        archive.archive().stage_block(&block, &mut batch)?;
        batch.sync_all()?;
        archive.archive().write_manifest(&Manifest {
            network: "regtest".to_owned(),
            start_height: 1,

            tip: Some(ChainTip {
                height: 1,
                block_hash: "01".repeat(32),
            }),
        })?;
    }
    let heap_before = LIVE.load(Ordering::Relaxed);
    PEAK.store(heap_before, Ordering::Relaxed);
    let started = Instant::now();
    let first =
        archive.read_block_with_policy_from_committed_manifest(1, ResponsePolicy::default())?;
    let cold_us = started.elapsed().as_micros();
    let payload_bytes = first.payload.len();
    let started = Instant::now();
    let mut shared = Vec::new();
    let mut copied = Vec::new();
    for i in 0..32 {
        let served =
            archive.read_block_with_policy_from_committed_manifest(1, ResponsePolicy::default())?;
        anyhow::ensure!(
            std::sync::Arc::ptr_eq(&served.payload, &first.payload),
            "cache payload not shared"
        );
        if i < 4 {
            if mode == "shared" {
                shared.push(served);
            } else {
                copied.push(served.payload.to_vec());
            }
        }
    }
    let hit_us = started.elapsed().as_micros();
    let copied_capacity: usize = copied.iter().map(Vec::capacity).sum();
    let heap_after = LIVE.load(Ordering::Relaxed);
    let heap_peak = PEAK.load(Ordering::Relaxed);
    #[cfg(target_os = "linux")]
    let usage = unsafe {
        let mut u: libc::rusage = std::mem::zeroed();
        anyhow::ensure!(
            libc::getrusage(libc::RUSAGE_SELF, &mut u) == 0,
            "getrusage failed"
        );
        serde_json::json!({"process_max_rss_bytes":u.ru_maxrss*1024,"major_faults":u.ru_majflt,"input_blocks":u.ru_inblock,"note":"cumulative process counters; not page-cache resident memory"})
    };
    #[cfg(not(target_os = "linux"))]
    let usage = serde_json::Value::Null;
    let record_bytes = std::fs::metadata(archive.archive().block_path(1))?.len()
        + std::fs::metadata(archive.archive().manifest_path())?.len();
    #[cfg(target_os = "linux")]
    let residency = match (
        resident_pages(&archive.archive().block_path(1)),
        resident_pages(&archive.archive().manifest_path()),
    ) {
        (Ok(block), Ok(status)) => {
            serde_json::json!({"resident_file_page_bytes":block+status,"scope":"instantaneous mincore snapshot of these two files; rounded pages, not process RSS, host total page-cache or memory ownership"})
        }
        (a, b) => serde_json::json!({"unavailable":format!("{:?}; {:?}",a.err(),b.err())}),
    };
    #[cfg(not(target_os = "linux"))]
    let residency = serde_json::Value::Null;
    println!(
        "{}",
        serde_json::to_string_pretty(&serde_json::json!({
            "mode":mode,"synthetic_outputs":65535,"warm_reads":32,"retained_clones":4,
            "payload_bytes":payload_bytes,"copy_control_extra_payload_capacity":copied_capacity,
            "cache":archive.cache_usage(),"cold_read_us":cold_us,"warm_reads_us":hit_us,
            "rust_heap_before":heap_before,"rust_heap_after":heap_after,"rust_heap_peak_during_reads":heap_peak,
            "file_pair_bytes":record_bytes,"warm_logical_validation_bytes":record_bytes*32,
            "dependency_validation_scratch_bytes":65536,"usage":usage,"page_cache_snapshot":residency,
            "scope":"one fresh native process per mode; Rust allocator only; copying control differs only in caller payload ownership, not the complete old implementation; serving uses no mmap; mincore measurement uses an undereferenced mapping"
        }))?
    );
    drop((first, shared, copied, archive));
    Ok(())
}
