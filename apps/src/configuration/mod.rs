//! Operator-only configuration, resolved before handing typed settings to libraries.
use anyhow::Context;
use btc_data_core::archive_network::ArchiveNetwork;
use btc_data_indexer::{
    config::{IndexerConfig, SourceBundle},
    pipeline_limits::{PipelineLimits, MIB},
    storage::rocks_policy::RocksMemoryConfig,
    tip_buffer::BufferLimits,
};
#[cfg(feature = "ipc")]
use btc_data_sources::{ipc::IpcSource, rest::RestSource};
use btc_data_sources::{polling::PollingTipWatcher, SourceSpec};
use clap::Parser;
use serde::Deserialize;
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

const MIN_MEMORY: usize = 1024 * MIB; // The 512 MiB floor requires measurements first.
const MAX_MEMORY: usize = 64 * 1024 * MIB;
// Conservative planning estimate, not a measured per-request peak.
const REQUEST_SCRATCH: usize = 6 * MIB;
const DECODE_RESERVE: usize = 320 * MIB;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Mode {
    Serve,
    Live,
    Index,
    Once,
    Check,
}

/// Options are deliberately optional here: only supplied flags override TOML/env.
#[derive(Parser)]
pub(super) struct Cli {
    /// TOML file (LIGHT_CONFIG or <data-dir>/light.toml).
    #[arg(long)]
    config: Option<PathBuf>,
    /// serve, live, index, once, check (default serve).
    #[arg(long, value_parser = ["serve", "live", "index", "once", "check"])]
    mode: Option<String>,
    #[arg(long)]
    network: Option<String>,
    #[arg(long)]
    data_dir: Option<PathBuf>,
    #[arg(long)]
    start_height: Option<u64>,
    #[arg(long)]
    bitcoin_ipc: Option<String>,
    #[arg(long)]
    bitcoin_rest: Option<String>,
    #[arg(long)]
    bitcoin_rpc: Option<String>,
    #[arg(long)]
    bind: Option<String>,
    /// Whole-service logical budget; current minimum 1GiB (512MiB pending measurements).
    #[arg(long)]
    memory: Option<String>,
    /// Concurrent data requests, 1..1000 (default 100).
    #[arg(long)]
    max_connections: Option<u64>,
    /// Maximum response size, 64KiB..64MiB (default 4MiB).
    #[arg(long)]
    max_response: Option<String>,
    /// RAM retention in days (1d..28d), independent of the 7-day reuse rule.
    #[arg(long)]
    reorg_window: Option<String>,
}

#[derive(Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct BitcoinSettings {
    pub ipc: Option<PathBuf>,
    pub rest: Option<String>,
    pub rpc: Option<String>,
    #[serde(skip)]
    pub rpc_user: Option<String>,
    #[serde(skip)]
    pub rpc_password: Option<String>,
    #[serde(default)]
    pub proxy_blocks: bool,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Settings {
    #[serde(skip)]
    origins: HashMap<String, String>,
    pub mode: Mode,
    #[serde(deserialize_with = "network")]
    pub network: ArchiveNetwork,
    pub data_dir: PathBuf,
    pub start_height: Option<u64>,
    #[serde(default)]
    pub bitcoin: BitcoinSettings,
    pub bind: String,
    #[serde(deserialize_with = "size")]
    pub memory: usize,
    pub max_connections: usize,
    #[serde(deserialize_with = "size")]
    pub max_response: usize,
    #[serde(deserialize_with = "duration")]
    pub reorg_window: Duration,
}

fn quantity(value: &str, units: &[(&str, usize)]) -> anyhow::Result<usize> {
    for (suffix, factor) in units {
        if let Some(n) = value.strip_suffix(suffix) {
            return n
                .parse::<usize>()
                .ok()
                .and_then(|n| n.checked_mul(*factor))
                .context("invalid or overflowing quantity");
        }
    }
    anyhow::bail!("invalid unit")
}
fn size<'de, D: serde::Deserializer<'de>>(d: D) -> Result<usize, D::Error> {
    quantity(
        &String::deserialize(d)?,
        &[("KiB", 1024), ("MiB", MIB), ("GiB", 1024 * MIB)],
    )
    .map_err(serde::de::Error::custom)
}
fn duration<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Duration, D::Error> {
    quantity(
        &String::deserialize(d)?,
        &[("s", 1), ("m", 60), ("h", 3600), ("d", 86400)],
    )
    .map(|s| Duration::from_secs(s as u64))
    .map_err(serde::de::Error::custom)
}
fn network<'de, D: serde::Deserializer<'de>>(d: D) -> Result<ArchiveNetwork, D::Error> {
    String::deserialize(d)?
        .parse()
        .map_err(serde::de::Error::custom)
}

fn setting_source(key: &str, value: &config::Value, flags: &[&str]) -> String {
    if flags.contains(&key) {
        format!("--{}", key.replace(['_', '.'], "-"))
    } else if value.origin() == Some("the environment") {
        format!("LIGHT_{}", key.to_uppercase().replace('.', "__"))
    } else {
        value.origin().unwrap_or("built-in default").to_owned()
    }
}

fn collect_origins(
    root: &config::Value,
    flags: &[&str],
) -> anyhow::Result<HashMap<String, String>> {
    let config::ValueKind::Table(table) = &root.kind else {
        anyhow::bail!("configuration root must be a table");
    };
    let mut sources = HashMap::new();
    for (key, value) in table {
        if key == "bitcoin" {
            if let config::ValueKind::Table(table) = &value.kind {
                for (key, value) in table {
                    let full = format!("bitcoin.{key}");
                    let source = setting_source(&full, value, flags);
                    sources.insert(full, source);
                }
                continue;
            }
        }
        let source = setting_source(key, value, flags);
        sources.insert(key.clone(), source);
    }
    Ok(sources)
}

impl Settings {
    pub(super) fn load(cli: Cli) -> anyhow::Result<Self> {
        Self::resolve(cli, std::env::vars().collect())
    }
    fn resolve(cli: Cli, env: HashMap<String, String>) -> anyhow::Result<Self> {
        let explicit = cli
            .config
            .clone()
            .or_else(|| env.get("LIGHT_CONFIG").map(PathBuf::from));
        let directory = cli
            .data_dir
            .clone()
            .or_else(|| env.get("LIGHT_DATA_DIR").map(PathBuf::from))
            .unwrap_or_else(|| PathBuf::from("./lightdata"));
        let file = explicit
            .clone()
            .unwrap_or_else(|| directory.join("light.toml"));
        let mut builder = config::Config::builder()
            .set_default("mode", "serve")?
            .set_default("network", "mainnet")?
            .set_default("data_dir", "./lightdata")?
            .set_default("bind", "127.0.0.1:3000")?
            .set_default("memory", "2GiB")?
            .set_default("max_connections", 100)?
            .set_default("max_response", "4MiB")?
            .set_default("reorg_window", "3d")?;
        if explicit.is_some() || file.exists() {
            builder = builder
                .add_source(config::File::from(file.clone()).format(config::FileFormat::Toml));
        }
        // LIGHT_CONFIG chooses the file; it is not a Settings key.
        let mut env = env;
        env.remove("LIGHT_CONFIG");
        let rpc_user = env.remove("LIGHT_BITCOIN__RPC_USER");
        let rpc_password = env.remove("LIGHT_BITCOIN__RPC_PASSWORD");
        builder = builder.add_source(
            config::Environment::with_prefix("LIGHT")
                .prefix_separator("_")
                .separator("__")
                .source(Some(env.clone())),
        );
        let mut flags = Vec::new();
        macro_rules! set {
            ($field:ident, $key:literal) => {
                if let Some(value) = cli.$field {
                    builder = builder.set_override($key, value)?;
                    flags.push($key);
                }
            };
        }
        set!(mode, "mode");
        set!(network, "network");
        if let Some(path) = cli.data_dir {
            builder = builder.set_override(
                "data_dir",
                path.to_str().context("--data-dir is not UTF-8")?,
            )?;
            flags.push("data_dir");
        }
        set!(start_height, "start_height");
        set!(bitcoin_ipc, "bitcoin.ipc");
        set!(bitcoin_rest, "bitcoin.rest");
        set!(bitcoin_rpc, "bitcoin.rpc");
        set!(bind, "bind");
        set!(memory, "memory");
        set!(max_connections, "max_connections");
        set!(max_response, "max_response");
        set!(reorg_window, "reorg_window");
        let resolved = builder.build().with_context(|| {
            format!(
                "configuration file {} / LIGHT_* environment / CLI",
                file.display()
            )
        })?;
        let origins = collect_origins(&resolved.cache, &flags)?;
        let mut settings: Self = resolved.try_deserialize().map_err(|err| {
            let key = match &err {
                config::ConfigError::Type { key, .. } | config::ConfigError::At { key, .. } => {
                    key.as_deref()
                }
                config::ConfigError::NotFound(key) => Some(key.as_str()),
                _ => None,
            };
            if let Some(key) = key {
                let source = origins
                    .get(key)
                    .map(String::as_str)
                    .unwrap_or("configuration");
                anyhow::anyhow!("configuration {source}, key {key}: invalid value")
            } else {
                anyhow::anyhow!(
                    "configuration (file {}, LIGHT_* environment, CLI): {err}",
                    file.display()
                )
            }
        })?;
        settings.origins = origins;
        settings.bitcoin.rpc_user = rpc_user;
        settings.bitcoin.rpc_password = rpc_password;
        Ok(settings)
    }
    pub(super) fn archive(&self) -> PathBuf {
        self.data_dir.join("archive")
    }
    pub(super) fn index_dir(&self) -> PathBuf {
        self.data_dir.join("index")
    }
    fn window_blocks(&self) -> anyhow::Result<usize> {
        let secs = self.reorg_window.as_secs();
        anyhow::ensure!(
            (86400..=28 * 86400).contains(&secs) && secs % 600 == 0,
            "--reorg-window must be 1d..28d in whole 10-minute blocks"
        );
        Ok((secs / 600) as usize)
    }
    pub(super) fn validate(&self) -> anyhow::Result<MemoryBudget> {
        self.validate_inner().map_err(|error| {
            let message = error.to_string();
            let mut origins = self
                .origins
                .iter()
                .filter(|(key, _)| {
                    message.contains(&format!("--{}", key.replace(['_', '.'], "-")))
                        || message.contains(key.as_str())
                })
                .collect::<Vec<_>>();
            origins.sort_by_key(|(key, _)| *key);
            let context = origins
                .into_iter()
                .map(|(key, source)| format!("{key} from {source}"))
                .collect::<Vec<_>>()
                .join(", ");
            if context.is_empty() {
                error
            } else {
                anyhow::anyhow!("{message} ({context})")
            }
        })
    }
    fn validate_inner(&self) -> anyhow::Result<MemoryBudget> {
        self.window_blocks()?;
        anyhow::ensure!(
            (1..=1000).contains(&self.max_connections),
            "--max-connections must be 1..1000"
        );
        anyhow::ensure!(
            (64 * 1024..=64 * MIB).contains(&self.max_response),
            "--max-response must be 64KiB..64MiB"
        );
        anyhow::ensure!(
            !self.bitcoin.proxy_blocks || self.max_response >= 4_000_000,
            "block proxy requires --max-response of at least 4,000,000 bytes"
        );
        anyhow::ensure!(
            !self.bitcoin.proxy_blocks
                || (matches!(self.mode, Mode::Serve | Mode::Live) && self.bitcoin.rest.is_some()),
            "bitcoin.proxy_blocks requires bitcoin.rest and serve or live mode"
        );
        anyhow::ensure!(
            self.bitcoin.rpc.is_none() || self.mode == Mode::Live,
            "bitcoin.rpc requires --mode live"
        );
        anyhow::ensure!(
            self.mode == Mode::Serve || self.bitcoin.rest.is_some(),
            "indexing requires --bitcoin-rest"
        );
        #[cfg(not(feature = "ipc"))]
        anyhow::ensure!(
            self.bitcoin.ipc.is_none(),
            "IPC source requires the ipc build feature"
        );
        self.bind
            .parse::<std::net::SocketAddr>()
            .context("invalid --bind")?;
        MemoryBudget::new(self)
    }
    fn config(&self, budget: MemoryBudget) -> anyhow::Result<IndexerConfig> {
        Ok(IndexerConfig {
            archive_dir: self.archive(),
            index_db_dir: self.index_dir(),
            network: self.network,
            start_height: self.start_height,
            bootstrap_check_only: self.mode == Mode::Check,

            fetch_blocks: (2 * cores()).min(64),
            reorg_window_blocks: self.window_blocks()?,
            work_limits: budget.pipeline,
            ram_bytes: budget.ram_bytes,
            spentness_bytes: budget.spentness_bytes,
            ram_items: BufferLimits::default().items,
            rocks_memory: budget.rocks,
            once: self.mode == Mode::Once,
        })
    }
    pub(super) fn build(
        &self,
        budget: MemoryBudget,
    ) -> anyhow::Result<(IndexerConfig, SourceBundle)> {
        let config = self.config(budget)?;
        let rest = self
            .bitcoin
            .rest
            .clone()
            .context("indexing requires --bitcoin-rest")?;
        let limits = config.work_limits;
        #[cfg(feature = "ipc")]
        if let Some(socket) = &self.bitcoin.ipc {
            let source = Arc::new(IpcSource::connect_with_threads(
                socket.clone(),
                cores().min(8),
            )?);
            let undo_source = Arc::new(
                RestSource::new(rest)
                    .with_undo_limits(limits.undo_wire_bytes, limits.undo_owned_bytes)?,
            );
            return Ok((
                config,
                SourceBundle {
                    source: source.clone(),
                    watcher: source,
                    undo_source,
                },
            ));
        }
        let source = btc_data_sources::build(&SourceSpec {
            rest_urls: vec![rest],
            rest_undo_limits: Some((limits.undo_wire_bytes, limits.undo_owned_bytes)),
            ..SourceSpec::default()
        })?;
        Ok((
            config,
            SourceBundle {
                source: source.clone(),
                watcher: Arc::new(PollingTipWatcher::new(
                    source.clone(),
                    Duration::from_secs(10),
                )),
                undo_source: source,
            },
        ))
    }
    pub(super) fn rpc_credentials(&self) -> anyhow::Result<(String, String)> {
        match (&self.bitcoin.rpc_user, &self.bitcoin.rpc_password) {
            (Some(user), Some(password)) => return Ok((user.clone(), password.clone())),
            (None, None) => {}
            _ => anyhow::bail!("set both LIGHT_BITCOIN__RPC_USER and LIGHT_BITCOIN__RPC_PASSWORD"),
        }
        let directory = self
            .bitcoin
            .ipc
            .as_deref()
            .and_then(Path::parent)
            .map(Path::to_path_buf)
            .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".bitcoin")))
            .context("cannot locate Bitcoin Core cookie; configure RPC credentials")?;
        let chain_dir = match self.network {
            ArchiveNetwork::Mainnet => None,
            ArchiveNetwork::Testnet3 => Some("testnet3"),
            ArchiveNetwork::Testnet4 => Some("testnet4"),
            ArchiveNetwork::Signet => Some("signet"),
            ArchiveNetwork::Regtest => Some("regtest"),
        };
        let directory = match chain_dir {
            Some(chain) if !directory.ends_with(chain) => directory.join(chain),
            _ => directory,
        };
        let path = directory.join(".cookie");
        read_cookie(&path)
    }
}
fn read_cookie(path: &Path) -> anyhow::Result<(String, String)> {
    let value = std::fs::read_to_string(path)
        .with_context(|| format!("read Bitcoin Core RPC cookie {}", path.display()))?;
    let (user, password) = value
        .trim_end()
        .split_once(':')
        .context("invalid Bitcoin Core RPC cookie")?;
    anyhow::ensure!(
        !user.is_empty() && !password.is_empty(),
        "invalid Bitcoin Core RPC cookie"
    );
    Ok((user.to_owned(), password.to_owned()))
}
pub(super) fn cores() -> usize {
    std::thread::available_parallelism().map_or(1, usize::from)
}

#[derive(Debug, Clone, Copy)]
pub(super) struct MemoryBudget {
    pub pipeline: PipelineLimits,
    pub ram_bytes: usize,
    pub window_ceiling: usize,
    pub spentness_bytes: usize,
    pub rocks: RocksMemoryConfig,
    pub serving_cache_bytes: usize,
    pub connections: usize,
}
impl MemoryBudget {
    // Reserve room for growth in both phases, up to the entire u32 tID space.
    fn spentness_reservation(total: usize) -> usize {
        (total / 16).clamp(128 * MIB, btc_data_archive::bitmap::MAX_SPENTNESS_BYTES)
    }

    fn new(settings: &Settings) -> anyhow::Result<Self> {
        let total = settings.memory;
        anyhow::ensure!(
            (MIN_MEMORY..=MAX_MEMORY).contains(&total),
            "--memory must be 1GiB..64GiB (512MiB pending real-node measurements)"
        );
        let spentness_bytes = Self::spentness_reservation(total);
        let available = total - spentness_bytes;
        let per_request = settings.max_response + REQUEST_SCRATCH;
        // Account for the eventual running phase before starting the sync. The actual
        // window size is checked when it is known. No configured running limit is reduced.
        let connections = if matches!(settings.mode, Mode::Serve | Mode::Live) {
            settings.max_connections * per_request
        } else {
            0
        };
        let required = if settings.mode == Mode::Serve {
            connections
        } else {
            ((connections + DECODE_RESERVE) * 10).div_ceil(9)
        };
        anyhow::ensure!(available>=required,"--memory must be at least {} MiB for {} connections of {} MiB; lower --max-connections or --max-response (RAM window additional)",(required + spentness_bytes).div_ceil(MIB),settings.max_connections,settings.max_response.div_ceil(MIB));
        if settings.mode == Mode::Serve {
            return Ok(Self {
                pipeline: PipelineLimits::default(),
                ram_bytes: 0,
                window_ceiling: 0,
                spentness_bytes,
                rocks: RocksMemoryConfig::default(),
                serving_cache_bytes: available - connections,
                connections: settings.max_connections,
            });
        }
        let rest = available;
        let index = rest * 15 / 100;
        let proportional_decode = rest * 35 / 100;
        let decode_bytes = proportional_decode.max(DECODE_RESERVE);
        let ram_bytes = rest * 45 / 100 - (decode_bytes - proportional_decode);
        let memtable = index / 3;
        Ok(Self {
            pipeline: PipelineLimits {
                working_bytes: decode_bytes,
                ..PipelineLimits::default()
            }
            .validate()?,
            ram_bytes,
            window_ceiling: ram_bytes,
            spentness_bytes,
            rocks: RocksMemoryConfig {
                cache_bytes: index - memtable,
                memtable_total_bytes: memtable,
                ..RocksMemoryConfig::default()
            }
            .validate()?,
            serving_cache_bytes: 0,
            connections: 0,
        })
    }
    pub(super) fn running(
        settings: &Settings,
        sample: (usize, usize, usize),
    ) -> anyhow::Result<Self> {
        let (measured, count, largest) = sample;
        let blocks = settings.window_blocks()?;
        // For a short chain, project from the observed average. Add room for the
        // six mature-block commit cadence and vector/admission accounting overhead.
        // Empty samples have no measured average; use 1 MiB/block as an explicit
        // planning estimate, not as a guarantee that all future windows fit.
        let average = if count == 0 {
            MIB
        } else {
            measured.div_ceil(count)
        };
        let projected = measured.max(
            average
                .checked_mul(blocks)
                .context("window projection overflow")?,
        );
        let ram_bytes = projected
            .checked_add(6 * largest.max(average))
            .and_then(|n| n.checked_add(2 * MIB))
            .context("window reservation overflow")?;
        let connections = if settings.mode == Mode::Live {
            settings.max_connections
        } else {
            0
        };
        let connection_bytes = connections * (settings.max_response + REQUEST_SCRATCH);
        let fixed = ram_bytes
            .checked_add(DECODE_RESERVE)
            .and_then(|n| n.checked_add(connection_bytes))
            .context("running memory overflow")?;
        let total = settings.memory;
        let spentness_bytes = Self::spentness_reservation(total);
        let available = total - spentness_bytes;
        let required = fixed
            .checked_mul(10)
            .context("running minimum overflow")?
            .div_ceil(9);
        anyhow::ensure!(available >= required, "--memory must be at least {} MiB for {} connections of {} MiB and the measured/projected {} MiB RAM window; lower --max-connections or --max-response", (required + spentness_bytes).div_ceil(MIB), connections, settings.max_response.div_ceil(MIB),ram_bytes.div_ceil(MIB));
        let index = available / 10;
        let window_pool = available - index - DECODE_RESERVE - connection_bytes;
        let window_ceiling = window_pool.min(btc_data_indexer::tip_buffer::TIP_BUFFER_BYTES);
        anyhow::ensure!(
            ram_bytes <= window_ceiling,
            "measured RAM window exceeds internal byte ceiling"
        );
        let ram_bytes = if settings.mode == Mode::Live {
            ram_bytes
        } else {
            window_ceiling
        };
        let memtable = index / 3;
        let pipeline = PipelineLimits {
            working_bytes: DECODE_RESERVE,
            ..PipelineLimits::default()
        }
        .validate()?;
        let rocks = RocksMemoryConfig {
            cache_bytes: index - memtable,
            memtable_total_bytes: memtable,
            ..RocksMemoryConfig::default()
        }
        .validate()?;
        BufferLimits {
            bytes: ram_bytes,
            ..BufferLimits::default()
        }
        .validate()?;
        Ok(Self {
            pipeline,
            ram_bytes,
            window_ceiling,
            spentness_bytes,
            rocks,
            serving_cache_bytes: if settings.mode == Mode::Live {
                window_pool - ram_bytes
            } else {
                0
            },
            connections,
        })
    }
    pub(super) fn print_running(self, settings: &Settings, sample: (usize, usize, usize)) {
        tracing::info!(
            "spentness bitmap reservation {} MiB",
            self.spentness_bytes / MIB
        );
        tracing::info!(
            window_ceiling_bytes = self.window_ceiling,
            "running RAM window growth ceiling"
        );
        tracing::info!("memory {} MiB, running: window {} blocks = {} MiB measured ({} MiB reserved), decoding {} MiB, index cache+buffers {} MiB; serving {} connections x {} MiB, response cache {} MiB",settings.memory/MIB,sample.1,sample.0.div_ceil(MIB),self.ram_bytes.div_ceil(MIB),self.pipeline.working_bytes/MIB,(self.rocks.cache_bytes+self.rocks.memtable_total_bytes)/MIB,self.connections,(settings.max_response+REQUEST_SCRATCH).div_ceil(MIB),self.serving_cache_bytes/MIB);
    }
    pub(super) fn print(self, settings: &Settings) {
        tracing::info!(
            "spentness bitmap reservation {} MiB",
            self.spentness_bytes / MIB
        );
        if settings.mode == Mode::Serve {
            tracing::info!(
                "memory {} MiB, serve: {} connections x {} MiB, response cache {} MiB",
                settings.memory / MIB,
                self.connections,
                (settings.max_response + REQUEST_SCRATCH).div_ceil(MIB),
                self.serving_cache_bytes / MIB
            );
        } else {
            tracing::info!("memory {} MiB, initial sync: window/batch {} MiB, decoding {} MiB, index cache+buffers {} MiB, serving stopped until catch-up",settings.memory/MIB,self.ram_bytes/MIB,self.pipeline.working_bytes/MIB,(self.rocks.cache_bytes+self.rocks.memtable_total_bytes)/MIB);
            tracing::info!(
                "recovery: reorg window {} blocks ({} days nominal), historical batch at most {} blocks",
                settings.reorg_window.as_secs() / 600,
                settings.reorg_window.as_secs() / 86400,
                btc_data_indexer::pipeline::HISTORICAL_COMMIT_BLOCKS
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn settings(flags: &[&str], env: &[(&str, &str)]) -> anyhow::Result<Settings> {
        let cli =
            Cli::try_parse_from(std::iter::once("light-server").chain(flags.iter().copied()))?;
        Settings::resolve(
            cli,
            env.iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect(),
        )
    }
    #[test]
    fn layered_configuration_and_unknown_keys() {
        let dir = crate::test_support::TestDir::new("config-layering");
        let path = dir.path().join("light.toml");
        std::fs::write(
            &path,
            "network='regtest'\nmemory='8GiB'\nmax_connections=12\n[bitcoin]\nrest='http://file'\n",
        )
        .unwrap();
        let p = path.to_str().unwrap();
        let result = settings(
            &["--config", p, "--max-connections", "22"],
            &[
                ("LIGHT_MAX_CONNECTIONS", "17"),
                ("LIGHT_MEMORY", "4GiB"),
                ("LIGHT_BITCOIN__REST", "http://env"),
            ],
        )
        .unwrap();
        assert_eq!(result.mode, Mode::Serve);
        assert_eq!(result.network, ArchiveNetwork::Regtest);
        assert_eq!(result.memory, 4 * 1024 * MIB);
        assert_eq!(result.max_connections, 22);
        assert_eq!(result.bitcoin.rest.as_deref(), Some("http://env"));
        let result = settings(&[], &[("LIGHT_CONFIG", p)]).unwrap();
        assert_eq!(result.max_connections, 12);
        assert_eq!(result.memory, 8 * 1024 * MIB);
        std::fs::write(&path, "typo=1").unwrap();
        assert!(settings(&["--config", p], &[]).is_err());
        std::fs::remove_file(path).unwrap();
        assert!(settings(&[], &[("LIGHT_TYPO", "1")]).is_err());
    }
    #[test]
    fn budgets_and_units() {
        for (size, expected) in [("2GiB", 2048), ("8GiB", 8192), ("64GiB", 65536)] {
            let s = settings(
                &[
                    "--mode",
                    "live",
                    "--bitcoin-rest",
                    "http://localhost:8332",
                    "--memory",
                    size,
                ],
                &[],
            )
            .unwrap();
            let b = s.validate().unwrap();
            assert_eq!(s.memory, expected * MIB);
            assert_eq!(s.window_blocks().unwrap(), 432);
            let remaining = s.memory - b.spentness_bytes;
            assert_eq!(b.ram_bytes, remaining * 45 / 100);
            assert_eq!(b.pipeline.working_bytes, remaining * 35 / 100);
            assert_eq!(
                b.rocks.cache_bytes + b.rocks.memtable_total_bytes,
                remaining * 15 / 100
            );
            assert_eq!(b.connections, 0);
            assert_eq!(b.serving_cache_bytes, 0);
        }
        let small = settings(&["--memory", "512MiB"], &[]).unwrap();
        assert!(small
            .validate()
            .unwrap_err()
            .to_string()
            .contains("512MiB pending"));
        let s = settings(
            &[
                "--mode",
                "live",
                "--bitcoin-rest",
                "http://localhost",
                "--memory",
                "1GiB",
            ],
            &[],
        )
        .unwrap();
        assert!(s
            .validate()
            .unwrap_err()
            .to_string()
            .contains("100 connections"));
        assert!(settings(&["--memory", "2GB"], &[]).is_err());
        assert!(settings(&["--reorg-window", "nonsense"], &[]).is_err());
        let s = settings(&["--reorg-window", "72h", "--max-response", "64KiB"], &[]).unwrap();
        assert_eq!(s.window_blocks().unwrap(), 432);
        assert_eq!(s.max_response, 65536);
        assert!(Cli::try_parse_from(["light-server", "--archive-delay-blocks", "1008"]).is_err());
    }
    #[test]
    fn running_phase_uses_window_measurement_and_full_connection_budget() {
        for size in ["2GiB", "8GiB"] {
            let s = settings(
                &[
                    "--mode",
                    "live",
                    "--bitcoin-rest",
                    "http://localhost",
                    "--memory",
                    size,
                ],
                &[],
            )
            .unwrap();
            let sample = (300 * MIB, 425, 2 * MIB);
            let b = MemoryBudget::running(&s, sample).unwrap();
            assert_eq!(b.connections, 100);
            assert!(b.ram_bytes >= sample.0);
            assert_eq!(b.pipeline.working_bytes, 320 * MIB);
            assert_eq!(
                b.rocks.cache_bytes + b.rocks.memtable_total_bytes,
                (s.memory - b.spentness_bytes) / 10
            );
            assert_eq!(
                b.ram_bytes
                    + b.spentness_bytes
                    + b.pipeline.working_bytes
                    + b.rocks.cache_bytes
                    + b.rocks.memtable_total_bytes
                    + b.connections * (s.max_response + REQUEST_SCRATCH)
                    + b.serving_cache_bytes,
                s.memory
            );
            if size == "2GiB" {
                assert!(MemoryBudget::running(&s, (2 * 1024 * MIB, 425, 2 * MIB))
                    .unwrap_err()
                    .to_string()
                    .contains("measured/projected"));
            }
        }
    }
    #[test]
    fn running_window_can_reclaim_live_cache_and_index_only_uses_pool() {
        let sample = (196 * MIB, 432, MIB);
        let mut ceilings = Vec::new();
        for size in ["2GiB", "4GiB", "8GiB"] {
            let live = settings(
                &[
                    "--mode",
                    "live",
                    "--bitcoin-rest",
                    "http://localhost",
                    "--memory",
                    size,
                ],
                &[],
            )
            .unwrap();
            let budget = MemoryBudget::running(&live, sample).unwrap();
            assert_eq!(
                budget.window_ceiling,
                budget.ram_bytes + budget.serving_cache_bytes
            );
            assert!(budget.window_ceiling > budget.ram_bytes);
            ceilings.push(budget.window_ceiling);
            let index = settings(
                &[
                    "--mode",
                    "index",
                    "--bitcoin-rest",
                    "http://localhost",
                    "--memory",
                    size,
                ],
                &[],
            )
            .unwrap();
            let budget = MemoryBudget::running(&index, sample).unwrap();
            assert_eq!(budget.ram_bytes, budget.window_ceiling);
            assert_eq!(budget.serving_cache_bytes, 0);
            assert_eq!(
                budget.ram_bytes
                    + budget.spentness_bytes
                    + budget.pipeline.working_bytes
                    + budget.rocks.cache_bytes
                    + budget.rocks.memtable_total_bytes,
                index.memory
            );
        }
        assert!(ceilings.windows(2).all(|pair| pair[0] < pair[1]));
    }

    #[test]
    fn one_gib_index_budget_preserves_minimum_decode_reservation() {
        let s = settings(
            &[
                "--memory",
                "1GiB",
                "--mode",
                "index",
                "--bitcoin-rest",
                "http://localhost",
            ],
            &[],
        )
        .unwrap();
        let b = s.validate().unwrap();
        assert_eq!(b.pipeline.working_bytes, DECODE_RESERVE);
        assert!(
            b.spentness_bytes
                + b.ram_bytes
                + b.pipeline.working_bytes
                + b.rocks.cache_bytes
                + b.rocks.memtable_total_bytes
                <= s.memory
        );
    }

    #[test]
    fn serve_budget_reserves_both_bitmaps_before_cache() {
        let s = settings(&["--memory", "2GiB"], &[]).unwrap();
        let b = s.validate().unwrap();
        assert_eq!(b.spentness_bytes, 128 * MIB);
        assert_eq!(
            b.spentness_bytes
                + b.serving_cache_bytes
                + b.connections * (s.max_response + REQUEST_SCRATCH),
            s.memory
        );
        assert!(btc_data_archive::bitmap::spentness_bytes(350_000_000) <= b.spentness_bytes);
        assert_eq!(
            MemoryBudget::spentness_reservation(8 * 1024 * MIB),
            512 * MIB
        );
        assert_eq!(
            MemoryBudget::spentness_reservation(64 * 1024 * MIB),
            btc_data_archive::bitmap::MAX_SPENTNESS_BYTES
        );
    }

    #[test]
    fn cookie_auth() {
        let dir = crate::test_support::TestDir::new("config-cookie");
        let path = dir.path().join(".cookie");
        std::fs::write(&path, "__cookie__:a:b\n").unwrap();
        assert_eq!(
            read_cookie(&path).unwrap(),
            ("__cookie__".into(), "a:b".into())
        );
        std::fs::remove_file(path).unwrap();
        let s = settings(
            &[],
            &[
                ("LIGHT_BITCOIN__RPC_USER", "alice"),
                ("LIGHT_BITCOIN__RPC_PASSWORD", "pw"),
            ],
        )
        .unwrap();
        assert_eq!(s.rpc_credentials().unwrap(), ("alice".into(), "pw".into()));
    }
}
