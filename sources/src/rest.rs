//! Bitcoin Core REST source.
//!
//! Uses Bitcoin Core's REST interface instead of JSON-RPC for block payloads.
//! This is intended for local/trusted nodes started with `-rest=1`.
//!
//! Endpoints used:
//! - `GET /rest/blockhashbyheight/<height>.hex`
//! - `GET /rest/block/<hash>.bin`
//! - `GET /rest/chaininfo.json`
//!
//! Compared with JSON-RPC `getblock <hash> 0`, `/rest/block/<hash>.bin`
//! returns raw consensus bytes directly, avoiding the JSON envelope and hex
//! decoding of the full block body.

use crate::block::{decode_spent_txouts_payload_limited, BlockSpentTxOuts, RawBlockFrame};
use crate::source::BlockSource;
use async_trait::async_trait;
use btc_data_core::hash::{from_display_hex, to_display_hex};
use bytes::Bytes;
use futures::{stream, StreamExt};
use serde::Deserialize;
use std::time::{Duration, Instant};
use tracing::Instrument;

pub struct RestSource {
    base: String,
    client: reqwest::Client,
    undo_wire_bytes: usize,
    undo_owned_bytes: usize,
}

#[derive(Debug, Deserialize)]
struct ChainInfo {
    blocks: u64,
}

impl RestSource {
    /// `base` is the Bitcoin Core HTTP base URL, usually the RPC/REST port,
    /// e.g. `http://127.0.0.1:8332` or `http://127.0.0.1:18443`.
    pub fn new(base: impl Into<String>) -> Self {
        let base = normalize_base(base.into());
        Self {
            base,
            undo_wire_bytes: 32 * 1024 * 1024,
            undo_owned_bytes: 64 * 1024 * 1024,
            client: reqwest::Client::builder()
                .timeout(std::time::Duration::from_secs(180))
                .pool_max_idle_per_host(64)
                .user_agent("bitcoin-data/0.1")
                .build()
                .expect("http client"),
        }
    }

    pub fn with_undo_limits(mut self, wire: usize, owned: usize) -> anyhow::Result<Self> {
        anyhow::ensure!(
            (1..=256 * 1024 * 1024).contains(&wire) && (1..=512 * 1024 * 1024).contains(&owned),
            "invalid undo limits"
        );
        self.undo_wire_bytes = wire;
        self.undo_owned_bytes = owned;
        Ok(self)
    }

    fn url(&self, path: &str) -> String {
        format!("{}{}", self.base, path)
    }

    async fn get_text(&self, path: &str) -> anyhow::Result<String> {
        Ok(String::from_utf8(
            self.get_bytes(path, 1024 * 1024).await?.to_vec(),
        )?)
    }

    async fn get_bytes(&self, path: &str, limit: usize) -> anyhow::Result<Bytes> {
        let started = Instant::now();
        let url = self.url(path);
        let mut resp = self.client.get(&url).send().await?;
        anyhow::ensure!(
            resp.status().is_success(),
            "REST {} for {}",
            resp.status(),
            url
        );
        anyhow::ensure!(
            resp.content_length().is_none_or(|n| n <= limit as u64),
            "REST body exceeds byte limit"
        );
        let mut body = Vec::new();
        while let Some(chunk) = resp.chunk().await? {
            let len = body
                .len()
                .checked_add(chunk.len())
                .ok_or_else(|| anyhow::anyhow!("REST body overflow"))?;
            anyhow::ensure!(len <= limit, "REST body exceeds byte limit");
            if len > body.capacity() {
                let capacity = len.max(body.capacity().saturating_mul(2)).min(limit);
                body.try_reserve_exact(capacity - body.len())?;
            }
            body.extend_from_slice(&chunk);
        }
        if started.elapsed() > Duration::from_secs(1) {
            tracing::warn!(
                endpoint = path,
                elapsed_ms = started.elapsed().as_millis(),
                "slow REST request"
            );
        }
        Ok(Bytes::from(body))
    }

    async fn get_block_hashes_by_height(
        &self,
        start_height: u64,
        count: usize,
    ) -> anyhow::Result<Vec<[u8; 32]>> {
        let mut hashes = stream::iter((0..count).map(|offset| start_height + offset as u64))
            .map(|height| async move { (height, self.get_block_hash(height).await) })
            .buffer_unordered(count.min(16))
            .collect::<Vec<(u64, anyhow::Result<[u8; 32]>)>>()
            .await;

        hashes.sort_by_key(|(height, _)| *height);
        hashes
            .into_iter()
            .map(|(_, result)| result)
            .collect::<anyhow::Result<Vec<_>>>()
    }

    async fn get_blocks_raw(&self, hashes: &[[u8; 32]]) -> anyhow::Result<Vec<Bytes>> {
        let mut blocks = stream::iter(hashes.iter().copied().enumerate())
            .map(|(index, hash)| async move { (index, self.get_block_raw(hash).await) })
            .buffer_unordered(hashes.len().min(16))
            .collect::<Vec<(usize, anyhow::Result<Bytes>)>>()
            .await;

        blocks.sort_by_key(|(index, _)| *index);
        blocks
            .into_iter()
            .map(|(_, result)| result)
            .collect::<anyhow::Result<Vec<_>>>()
    }
}

fn normalize_base(mut base: String) -> String {
    while base.ends_with('/') {
        base.pop();
    }
    base
}

fn decode_rest_binary_or_hex(bytes: Bytes, what: &str) -> anyhow::Result<Bytes> {
    let start = bytes
        .iter()
        .position(|b| !b.is_ascii_whitespace())
        .unwrap_or(bytes.len());
    let end = bytes
        .iter()
        .rposition(|b| !b.is_ascii_whitespace())
        .map_or(start, |n| n + 1);
    let trimmed = &bytes[start..end];

    if !trimmed.is_empty()
        && (trimmed.len() % 2 == 0)
        && trimmed.iter().all(|b| b.is_ascii_hexdigit())
    {
        let decoded = hex::decode(trimmed).map_err(|e| {
            anyhow::anyhow!("REST {what} looked like hex but failed to decode: {e}")
        })?;
        return Ok(Bytes::from(decoded));
    }

    Ok(bytes)
}

#[async_trait]
impl BlockSource for RestSource {
    async fn get_block_hash(&self, height: u64) -> anyhow::Result<[u8; 32]> {
        let text = self
            .get_text(&format!("/rest/blockhashbyheight/{height}.hex"))
            .await?;
        // Core REST returns display order; the workspace stores internal order.
        from_display_hex(&text)
            .map_err(|e| anyhow::anyhow!("{}: block hash for height {height}: {e}", self.base))
    }

    async fn get_block_raw(&self, hash: [u8; 32]) -> anyhow::Result<Bytes> {
        let hash_hex = to_display_hex(hash);
        self.get_bytes(&format!("/rest/block/{hash_hex}.bin"), 4_000_000)
            .await
    }

    async fn get_block_spent_txouts(
        &self,
        hash: [u8; 32],
    ) -> anyhow::Result<Option<BlockSpentTxOuts>> {
        let hash_hex = to_display_hex(hash);
        let bytes = self
            .get_bytes(
                &format!("/rest/spenttxouts/{hash_hex}.bin"),
                self.undo_wire_bytes,
            )
            .await?;
        let bytes = decode_rest_binary_or_hex(bytes, "spenttxouts")?;
        Ok(Some(decode_spent_txouts_payload_limited(
            bytes.as_ref(),
            self.undo_owned_bytes,
            1_000_000,
        )?))
    }

    async fn get_block_by_height(
        &self,
        height: u64,
    ) -> anyhow::Result<crate::block::RawBlockFrame> {
        let hash = self
            .get_block_hash(height)
            .instrument(tracing::debug_span!(target: "btc_data_profile", "rest_hash", height))
            .await?;
        let (bytes, spent_txouts) = tokio::try_join!(
            self.get_block_raw(hash)
                .instrument(tracing::debug_span!(target: "btc_data_profile", "rest_block", height)),
            self.get_block_spent_txouts(hash)
                .instrument(tracing::debug_span!(target: "btc_data_profile", "rest_undo", height)),
        )?;
        Ok(crate::block::RawBlockFrame {
            height,
            hash,
            bytes,
            spent_txouts,
        })
    }

    async fn get_best_height(&self) -> anyhow::Result<u64> {
        let text = self.get_text("/rest/chaininfo.json").await?;
        let info: ChainInfo = serde_json::from_str(&text)?;
        Ok(info.blocks)
    }

    async fn get_blocks_spent_txouts(
        &self,
        hashes: &[[u8; 32]],
    ) -> anyhow::Result<Vec<Option<BlockSpentTxOuts>>> {
        let mut undo = stream::iter(hashes.iter().copied().enumerate())
            .map(|(index, hash)| async move { (index, self.get_block_spent_txouts(hash).await) })
            .buffer_unordered(hashes.len().min(16))
            .collect::<Vec<(usize, anyhow::Result<Option<BlockSpentTxOuts>>)>>()
            .await;

        undo.sort_by_key(|(index, _)| *index);
        undo.into_iter()
            .map(|(_, result)| result)
            .collect::<anyhow::Result<Vec<_>>>()
    }

    async fn get_block_range_by_height(
        &self,
        start_height: u64,
        count: usize,
    ) -> anyhow::Result<Vec<RawBlockFrame>> {
        let hashes = self.get_block_hashes_by_height(start_height, count).await?;
        let (blocks, spent_txouts) = tokio::try_join!(
            self.get_blocks_raw(&hashes),
            self.get_blocks_spent_txouts(&hashes),
        )?;
        if blocks.len() != hashes.len() {
            anyhow::bail!(
                "REST batch returned {} blocks for {} hashes",
                blocks.len(),
                hashes.len()
            );
        }
        if spent_txouts.len() != hashes.len() {
            anyhow::bail!(
                "REST batch returned {} spenttxouts entries for {} hashes",
                spent_txouts.len(),
                hashes.len()
            );
        }

        Ok(hashes
            .into_iter()
            .zip(blocks)
            .zip(spent_txouts)
            .enumerate()
            .map(|(offset, ((hash, bytes), spent_txouts))| RawBlockFrame {
                height: start_height + offset as u64,
                hash,
                bytes,
                spent_txouts,
            })
            .collect())
    }

    fn supports_block_range_batches(&self) -> bool {
        true
    }

    fn supports_block_spent_txouts(&self) -> bool {
        true
    }

    fn name(&self) -> &str {
        &self.base
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn response(body: &'static [u8]) -> (String, std::thread::JoinHandle<()>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = std::thread::spawn(move || {
            use std::io::{Read, Write};
            let (mut s, _) = listener.accept().unwrap();
            s.set_read_timeout(Some(std::time::Duration::from_secs(5)))
                .unwrap();
            let mut request = [0; 4096];
            let _ = s.read(&mut request);
            let _ = s.write_all(body);
        });
        (format!("http://{addr}"), handle)
    }
    #[tokio::test]
    async fn http_body_limits_include_chunked_responses() {
        for (body,limit,ok) in [
            (b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\n1234".as_slice(),4,true),
            (b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\n1234".as_slice(),3,false),
            (b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n2\r\n12\r\n2\r\n34\r\n0\r\n\r\n".as_slice(),3,false),
        ] {
            let (url,handle)=response(body);
            assert_eq!(RestSource::new(url).get_bytes("/",limit).await.is_ok(),ok);
            handle.join().unwrap();
        }
    }
    #[tokio::test]
    async fn configured_undo_wire_and_owned_limits_are_used() {
        let body = b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n\x01\x00";
        for (wire, owned, ok) in [(1, 1024, false), (2, 1, false), (2, 1024, true)] {
            let (url, handle) = response(body);
            let source = RestSource::new(url).with_undo_limits(wire, owned).unwrap();
            assert_eq!(source.get_block_spent_txouts([0; 32]).await.is_ok(), ok);
            handle.join().unwrap();
        }
    }
}
