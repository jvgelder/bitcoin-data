//! Bitcoin Core getblocktemplate adapter. No custom mempool ranking or transaction RPCs.
use crate::mempool::{
    tweaks::{
        prepare_mempool_tweaks, TweakBatch, TweakPreparationWork, TweakSource,
        MAX_RAW_TRANSACTION_BYTES,
    },
    MempoolRead, MempoolSource, TemplateEntry, MAX_TEMPLATE_TRANSACTIONS,
};
use anyhow::Context;
use async_trait::async_trait;
use bitcoin::hashes::{sha256, Hash, HashEngine};
use btc_data_sources::rpc_client::BitcoinRpc;
use serde::Deserialize;
use serde_json::json;
use std::{collections::BTreeMap, sync::Arc};

const MAX_RPC_BYTES: usize = 128 * 1024 * 1024;
pub struct RpcMempoolSource {
    rpc: BitcoinRpc,
    expected_network: String,
    tweak_workers: Arc<tokio::sync::Semaphore>,
    previous_tweaks: tokio::sync::Mutex<Option<Arc<TweakBatch>>>,
}
#[derive(Deserialize, PartialEq, Eq)]
struct Tip {
    chain: String,
    blocks: u64,
    bestblockhash: String,
}
#[derive(Deserialize)]
struct BlockTemplate {
    previousblockhash: String,
    height: u64,
    transactions: Vec<TemplateTransaction>,
}
#[derive(Deserialize)]
struct TemplateTransaction {
    data: String,
    txid: bitcoin::Txid,
}
impl RpcMempoolSource {
    pub fn new(rpc: BitcoinRpc, archive_network: &str) -> anyhow::Result<Self> {
        let expected_network = match archive_network {
            "mainnet" | "bitcoin" | "main" => "main",
            "testnet3" | "testnet" | "test" => "test",
            "testnet4" => "testnet4",
            "signet" => "signet",
            "regtest" => "regtest",
            _ => anyhow::bail!("unsupported archive network for template RPC"),
        }
        .to_owned();
        Ok(Self {
            rpc,
            expected_network,
            tweak_workers: Arc::new(tokio::sync::Semaphore::new(1)),
            previous_tweaks: tokio::sync::Mutex::new(None),
        })
    }
    async fn tip(&self) -> anyhow::Result<Tip> {
        let tip: Tip = self
            .rpc
            .call_limited("getblockchaininfo", json!([]), 64 * 1024)
            .await?;
        anyhow::ensure!(
            tip.chain == self.expected_network,
            "template RPC network does not match archive"
        );
        Ok(tip)
    }

    async fn template(&self, tip: &Tip) -> anyhow::Result<BlockTemplate> {
        let template: BlockTemplate = self
            .rpc
            .call_limited(
                "getblocktemplate",
                json!([{"rules":["segwit"]}]),
                MAX_RPC_BYTES,
            )
            .await?;
        anyhow::ensure!(
            template.previousblockhash == tip.bestblockhash
                && tip.blocks.checked_add(1) == Some(template.height),
            "template does not match chain tip"
        );
        anyhow::ensure!(
            template.transactions.len() <= MAX_TEMPLATE_TRANSACTIONS,
            "template transaction limit exceeded"
        );
        Ok(template)
    }

    async fn verify_tip(&self, before: &Tip) -> anyhow::Result<()> {
        anyhow::ensure!(
            *before == self.tip().await?,
            "chain tip changed during template read"
        );
        Ok(())
    }
}

impl TemplateTransaction {
    fn raw(&self) -> anyhow::Result<Vec<u8>> {
        anyhow::ensure!(
            self.data.len() <= MAX_RAW_TRANSACTION_BYTES * 2,
            "template raw transaction too large"
        );
        Ok(hex::decode(&self.data)?)
    }
}

#[async_trait]
impl MempoolSource for RpcMempoolSource {
    async fn read(&self) -> anyhow::Result<MempoolRead> {
        let before = self.tip().await?;
        let template = self.template(&before).await?;
        let mut entries = BTreeMap::new();
        let mut work = TweakPreparationWork::default();
        let mut order = Vec::with_capacity(template.transactions.len());
        let mut digest = sha256::Hash::engine();
        digest.input(template.previousblockhash.as_bytes());
        for entry in template.transactions {
            let raw = entry.raw()?;
            let value = TemplateEntry::from_raw(entry.txid, &raw)?;
            work.charge_entry(&value)?;
            let txid = entry.txid;
            digest.input(txid.to_string().as_bytes());
            digest.input(value.wtxid.to_string().as_bytes());
            anyhow::ensure!(
                entries.insert(txid, value).is_none(),
                "duplicate template txid"
            );
            order.push(txid);
        }
        // The public template does not expose the mempool sequence. Use a deterministic
        // fingerprint of the selected transactions for existing snapshot identity fields.
        let hash = sha256::Hash::from_engine(digest).to_byte_array();
        let sequence = u64::from_le_bytes(hash[..8].try_into()?);
        self.verify_tip(&before).await?;
        Ok(MempoolRead {
            network: before.chain,
            tip_height: before.blocks,
            tip_hash: before.bestblockhash,
            sequence,
            order,
            entries,
        })
    }
    async fn prepare_tweaks(
        &self,
        read: &Arc<MempoolRead>,
    ) -> anyhow::Result<Option<Arc<TweakBatch>>> {
        let permit = self
            .tweak_workers
            .clone()
            .try_acquire_owned()
            .context("previous tweak worker still running")?;
        let mut previous = self.previous_tweaks.lock().await;
        // Keep the last validated observation on same-tip failures and
        // cancellation; a different tip must never reuse old prevouts.
        if previous
            .as_ref()
            .is_some_and(|batch| batch.tip_hash != read.tip_hash)
        {
            *previous = None;
        }
        let batch = prepare_mempool_tweaks(read, self, permit, previous.clone()).await?;
        *previous = Some(Arc::clone(&batch));
        Ok(Some(batch))
    }

    async fn check_indexed_ancestor(
        &self,
        read: &MempoolRead,
        height: u64,
        hash: bitcoin::BlockHash,
    ) -> anyhow::Result<()> {
        anyhow::ensure!(height <= read.tip_height, "indexed tip ahead of template");
        if height == read.tip_height {
            anyhow::ensure!(
                hash == read.tip_hash.parse::<bitcoin::BlockHash>()?,
                "indexed tip differs from template"
            );
            return Ok(());
        }
        // The indexer may briefly trail the node while applying new blocks. Check ancestry using
        // only a bounded hash RPC. Preparation checks the original tip again.
        let canonical: String = self
            .rpc
            .call_limited("getblockhash", json!([height]), 64 * 1024)
            .await?;
        anyhow::ensure!(
            hash == canonical.parse::<bitcoin::BlockHash>()?,
            "indexed tip is not on template chain"
        );
        Ok(())
    }
}
#[async_trait]
impl TweakSource for RpcMempoolSource {
    async fn confirmed_scripts(
        &self,
        outpoints: &[bitcoin::OutPoint],
        read: &MempoolRead,
    ) -> anyhow::Result<Vec<Vec<u8>>> {
        #[derive(Deserialize)]
        struct ConfirmedOutput {
            bestblock: String,
            confirmations: u64,
            #[serde(rename = "scriptPubKey")]
            script_pubkey: Script,
        }
        #[derive(Deserialize)]
        struct Script {
            hex: String,
        }
        let params = outpoints
            .iter()
            .map(|outpoint| json!([outpoint.txid.to_string(), outpoint.vout, false]))
            .collect();
        let results: Vec<Option<ConfirmedOutput>> = self
            .rpc
            .call_batch_limited("gettxout", params, outpoints.len() * 64 * 1024)
            .await?;
        results
            .into_iter()
            .map(|result| {
                let output = result.ok_or_else(|| {
                    anyhow::anyhow!("confirmed prevout missing; refusing partial tweak")
                })?;
                anyhow::ensure!(
                    output.bestblock == read.tip_hash,
                    "prevout chain tip mismatch"
                );
                anyhow::ensure!(output.confirmations > 0, "prevout is not confirmed");
                anyhow::ensure!(
                    output.script_pubkey.hex.len() <= 20_000,
                    "prevout script too large"
                );
                Ok(hex::decode(output.script_pubkey.hex)?)
            })
            .collect()
    }
    async fn validate(&self, read: &MempoolRead) -> anyhow::Result<()> {
        let observed = Tip {
            chain: read.network.clone(),
            blocks: read.tip_height,
            bestblockhash: read.tip_hash.clone(),
        };
        self.verify_tip(&observed).await
    }
}
