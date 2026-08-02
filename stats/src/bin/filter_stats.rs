//! `filter-stats`: scan a finalized block range from Bitcoin Core REST (blocks +
//! undo) and report candidate output-filter statistics. See docs/FILTER-STATISTICS.md.
use anyhow::{ensure, Context, Result};
use bitcoin::{consensus::deserialize, hashes::Hash, Block};
use btc_data_sources::rest::RestSource;
use btc_data_sources::source::BlockSource;
use btc_data_stats::filter::{FilterConfig, FilterStats};
use clap::Parser;
use std::{fs, io::BufWriter, path::PathBuf, time::Instant};

#[derive(Debug, Parser)]
#[command(about = "Measure candidate output filters over full blocks and undo data")]
struct Args {
    /// Bitcoin Core REST base URL (`-rest=1`), e.g. http://127.0.0.1:8332
    #[arg(long)]
    rest_url: String,
    /// First creation height measured.
    #[arg(long)]
    start: u64,
    /// Last creation height measured.
    #[arg(long)]
    end: u64,
    /// Observe spends through this height (default: --end). Use a later height to
    /// catch script-path spends of outputs created near the end of the range.
    #[arg(long)]
    observe_until: Option<u64>,
    /// Outputs below this value are flagged low value (V).
    #[arg(long, default_value_t = 1000)]
    low_value_sats: u64,
    /// Comma-separated ascending bucket boundaries for the value histogram.
    #[arg(
        long,
        default_value = "330,546,1000,10000,100000,1000000",
        value_delimiter = ','
    )]
    value_thresholds: Vec<u64>,
    /// A key reappearing within this many blocks is flagged reused (R). 1008 = one week.
    #[arg(long, default_value_t = 1008)]
    reuse_window_blocks: u64,
    /// Fail instead of tracking more unspent outputs than this (memory bound).
    #[arg(long, default_value_t = 50_000_000)]
    max_tracked_outputs: usize,
    /// Blocks fetched per request batch.
    #[arg(long, default_value_t = 16)]
    batch: usize,
    /// New output directory for blocks.csv and summary.json.
    #[arg(long)]
    out_dir: PathBuf,
}

#[tokio::main]
async fn main() -> Result<()> {
    let args = Args::parse();
    ensure!((1..=1000).contains(&args.batch), "--batch must be 1..1000");
    ensure!(!args.out_dir.exists(), "--out-dir must not exist yet");
    let config = FilterConfig {
        start: args.start,
        end: args.end,
        observe_until: args.observe_until.unwrap_or(args.end),
        low_value_sats: args.low_value_sats,
        value_thresholds: args.value_thresholds.clone(),
        reuse_window_blocks: args.reuse_window_blocks,
        max_tracked_outputs: args.max_tracked_outputs,
    };
    let mut stats = FilterStats::new(config.clone())?;
    let source = RestSource::new(args.rest_url.clone());
    let best = source.get_best_height().await?;
    ensure!(
        config.observe_until <= best,
        "observe_until {} is above the source tip {best}",
        config.observe_until
    );

    let started = Instant::now();
    while !stats.is_done() {
        let height = stats.next_height();
        let count = args.batch.min((config.observe_until - height + 1) as usize);
        let frames = source.get_block_range_by_height(height, count).await?;
        ensure!(
            frames.len() == count,
            "source returned a short batch at {height}"
        );
        for frame in frames {
            let block: Block = deserialize(&frame.bytes)
                .with_context(|| format!("decoding block {}", frame.height))?;
            ensure!(
                block.block_hash().to_byte_array() == frame.hash,
                "block hash mismatch at {}",
                frame.height
            );
            stats.process_block(frame.height, &block, frame.spent_txouts.as_ref())?;
            if frame.height % 1000 == 0 {
                eprintln!(
                    "height {} ({:.0}s, {} tracked outputs)",
                    frame.height,
                    started.elapsed().as_secs_f64(),
                    stats.tracked_outputs()
                );
            }
        }
    }

    let report = stats.finish();
    fs::create_dir_all(&args.out_dir)?;
    report.write_csv(BufWriter::new(fs::File::create(
        args.out_dir.join("blocks.csv"),
    )?))?;
    serde_json::to_writer_pretty(
        BufWriter::new(fs::File::create(args.out_dir.join("summary.json"))?),
        &report.summary,
    )?;
    eprintln!(
        "done: {} P2TR outputs, wrote {}",
        report.summary.totals.p2tr_outputs,
        args.out_dir.display()
    );
    Ok(())
}
