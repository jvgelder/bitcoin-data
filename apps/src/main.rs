use btc_data_archive::limits::ArchiveReadLimits;
use btc_data_indexer::pipeline::{IndexReader, Indexer};
use btc_data_server::archive_reader::{ArchiveBackend, FileArchive};
use btc_data_server::live_archive::LiveArchive;
mod configuration;
use btc_data_server::mempool::rpc::RpcMempoolSource;
use btc_data_server::mempool::{MempoolConfig, MempoolService};
use btc_data_server::{serve, ServerConfig};
use btc_data_sources::rpc_client::BitcoinRpc;
use clap::Parser;
use std::sync::Arc;

use configuration::{Cli, MemoryBudget, Mode, Settings};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    use tracing_subscriber::fmt::format::FmtSpan;
    let profile = std::env::var_os("BTC_DATA_PROFILE").is_some_and(|value| value == "1");
    let _ = tracing_subscriber::fmt()
        .with_span_events(if profile {
            FmtSpan::CLOSE
        } else {
            FmtSpan::NONE
        })
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| {
                    tracing_subscriber::EnvFilter::new("warn,light_server::configuration=info")
                })
                .add_directive(
                    if profile {
                        "btc_data_profile=debug"
                    } else {
                        "btc_data_profile=off"
                    }
                    .parse()?,
                ),
        )
        .try_init();
    let args = Settings::load(Cli::parse())?;
    let budget = args.validate()?;
    budget.print(&args);
    if matches!(args.mode, Mode::Once | Mode::Check) {
        let (config, bundle) = args.build(budget)?;
        return btc_data_indexer::pipeline::run(config, bundle).await;
    }
    if args.mode == Mode::Index {
        let (config, bundle) = args.build(budget)?;
        let (stop, shutdown) = tokio::sync::watch::channel(false);
        let mut indexer = Indexer::new(config, bundle, shutdown).await?;
        let signal = tokio::spawn(async move {
            if shutdown_signal().await.is_ok() {
                let _ = stop.send(true);
            }
        });
        let result = indexer
            .run_with_phase_switch(|indexer| activate_running(&args, indexer).map(|_| ()))
            .await;
        signal.abort();
        return result;
    }
    if args.mode == Mode::Live {
        return run_live(&args, budget).await;
    }
    let files = serving_files(&args, budget)?;
    files.archive().initialize_spentness()?;
    tokio::select! {
        result = serve_ready(&args, budget, Arc::new(files), None) => result,
        result = shutdown_signal() => result,
    }
}

fn serving_files(args: &Settings, budget: MemoryBudget) -> anyhow::Result<FileArchive> {
    let archive = btc_data_archive::Archive::new(args.archive())
        .with_read_limits(ArchiveReadLimits {
            workers: configuration::cores(),
            ..ArchiveReadLimits::default()
        })?
        .with_spentness_limit(budget.spentness_bytes)?;
    Ok(FileArchive::from_archive(
        archive,
        budget.serving_cache_bytes,
        128,
    ))
}

async fn run_live(args: &Settings, budget: MemoryBudget) -> anyhow::Result<()> {
    let (config, bundle) = args.build(budget)?;
    let (stop, shutdown) = tokio::sync::watch::channel(false);
    // Shutdown also works during source readiness and bitmap reconstruction (when
    // the async initialization yields). No HTTP or mempool task exists yet.
    let mut indexer = tokio::select! {
        result = Indexer::new(config, bundle, shutdown) => result?,
        result = shutdown_signal() => return result,
    };
    let archive = indexer
        .archive()
        .clone()
        .with_read_limits(ArchiveReadLimits {
            workers: configuration::cores(),
            ..ArchiveReadLimits::default()
        })?
        .with_spentness_limit(budget.spentness_bytes)?;
    // Construct the shared cache before the phase switch, but do not serve yet.
    let files = FileArchive::from_archive(archive, 0, 128);
    let indexer_files = files.clone();
    let reader = Arc::new(indexer.reader()?);
    let (ready, caught_up) = tokio::sync::oneshot::channel();
    let settings = args.clone();
    let mut task = tokio::spawn(async move {
        indexer
            .run_with_phase_switch(|indexer| {
                let running = activate_running(&settings, indexer)?;
                indexer_files.set_cache_byte_limit(running.serving_cache_bytes);
                let pool = running.ram_bytes + running.serving_cache_bytes;
                indexer.set_window_growth(running.window_ceiling, move |new_window| {
                    let cache_bytes = pool - new_window;
                    indexer_files.set_cache_byte_limit(cache_bytes);
                    tracing::info!(cache_bytes, "reclaimed serving cache for RAM window");
                })?;
                let _ = ready.send(running);
                Ok(())
            })
            .await
    });
    let service = async {
        let running = caught_up.await?;
        let live = Arc::new(LiveArchive::new(files, reader.as_ref().clone()));
        serve_ready(args, running, live, Some(reader)).await
    };
    let result = tokio::select! {
        biased;
        result = &mut task => return result?,
        result = shutdown_signal() => result,
        result = service => result,
    };
    let _ = stop.send(true);
    // Do not abort a durable commit in flight. Report indexer errors too.
    task.await??;
    result
}

async fn serve_ready(
    args: &Settings,
    budget: MemoryBudget,
    archive: Arc<dyn ArchiveBackend>,
    index_reader: Option<Arc<IndexReader>>,
) -> anyhow::Result<()> {
    let block_proxy = if args.bitcoin.proxy_blocks {
        let rest = args
            .bitcoin
            .rest
            .as_ref()
            .expect("validated proxy REST source");
        let source = Arc::new(btc_data_sources::rest::RestSource::new(rest.clone()));
        let network = archive.manifest().await?.network.parse()?;
        Some(btc_data_server::block_proxy::router(source, network).await?)
    } else {
        None
    };
    let mempool = if let Some(url) = args.bitcoin.rpc.as_ref() {
        let reader = index_reader
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("mempool pending-spent lookups require --mode live"))?;
        let (user, password) = args.rpc_credentials()?;
        let settings = MempoolConfig {
            max_response_bytes: args
                .max_response
                .min(MempoolConfig::default().max_response_bytes),
            ..MempoolConfig::default()
        };
        let manifest = archive.manifest().await?;
        let source = Arc::new(RpcMempoolSource::new(
            BitcoinRpc::new(url, user, password),
            &manifest.network,
        )?);
        let service = Arc::new(
            MempoolService::new(settings, source)?.with_pending_spend_lookup(reader.clone()),
        );
        Some(service)
    } else {
        None
    };

    let config = ServerConfig {
        bind: args.bind.clone(),
        max_response_bytes: args.max_response,
        requests: Arc::new(tokio::sync::Semaphore::new(budget.connections)),
        mempool,
        block_proxy,
    };
    serve(config, archive).await
}

fn activate_running(settings: &Settings, indexer: &mut Indexer) -> anyhow::Result<MemoryBudget> {
    let sample = indexer.window_memory_sample();
    let running = MemoryBudget::running(settings, sample)?;
    indexer.apply_running_limits(
        running.pipeline,
        running.ram_bytes,
        running.rocks.cache_bytes,
        running.rocks.memtable_total_bytes,
    )?;
    running.print_running(settings, sample);
    Ok(running)
}

async fn shutdown_signal() -> anyhow::Result<()> {
    #[cfg(unix)]
    {
        let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
        tokio::select! {
            result = tokio::signal::ctrl_c() => result?,
            _ = term.recv() => {}
        }
    }
    #[cfg(not(unix))]
    tokio::signal::ctrl_c().await?;
    Ok(())
}

#[cfg(test)]
#[path = "../../tests/support/test_dir.rs"]
mod test_support;
