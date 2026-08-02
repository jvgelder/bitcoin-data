//! Run with a Bitcoin Core RPC node:
//! RPC_PASSWORD=... cargo run -p btc-data-server --example cache_mempool_template -- \
//!   http://127.0.0.1:8332 rpcuser mainnet
//!
//! This uses the same source, template builder and cache as the production server.
//! The RPC source uses Bitcoin Core getblocktemplate.
use btc_data_server::mempool::{rpc::RpcMempoolSource, MempoolConfig, MempoolService};
use btc_data_sources::rpc_client::BitcoinRpc;
use std::sync::Arc;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let mut args = std::env::args().skip(1);
    let url = args
        .next()
        .ok_or_else(|| anyhow::anyhow!("expected RPC URL"))?;
    let user = args
        .next()
        .ok_or_else(|| anyhow::anyhow!("expected RPC username"))?;
    let network = args
        .next()
        .ok_or_else(|| anyhow::anyhow!("expected archive network"))?;
    let password = std::env::var("RPC_PASSWORD")?;

    let config = MempoolConfig::default();
    let source = Arc::new(RpcMempoolSource::new(
        BitcoinRpc::new(url, user, password),
        &network,
    )?);
    let cache = MempoolService::new(config, source)?;

    cache.refresh().await?; // Bitcoin Core RPC + selection + fingerprint generation, once.
    let (first, age) = cache.template_snapshot().await?; // No RPC here.
    let (second, _) = cache.template_snapshot().await?; // Same cached bytes.
    assert!(Arc::ptr_eq(&first, &second));
    println!("template bytes={} cache_age_seconds={age}", first.len());
    // The response is packed Cap’n Proto, not UTF-8.
    println!("packed template cached successfully");
    Ok(())
}
