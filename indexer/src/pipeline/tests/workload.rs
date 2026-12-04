//! Opt-in, deterministic full-pipeline workload for before/after comparisons.
//! Synthetic transactions exercise decode, undo, tweak generation, outpoint and
//! reuse lookup, ordered application, durable publication and the live tail.
use super::fixtures::{mock_source, test_indexer, test_store};
use crate::decode_pool::DecodePool;
use crate::pipeline::RuntimeConfig;
use crate::pipeline_limits::{PipelineLimits, MIB};
use crate::tip_buffer::{BufferLimits, SharedTipBuffer, TipBuffer};
use bitcoin::hashes::Hash;
use bitcoin::secp256k1::{PublicKey, Secp256k1, SecretKey};
use bitcoin::{
    absolute, transaction, Amount, OutPoint, ScriptBuf, Sequence, Transaction, TxIn, TxOut, Witness,
};
use btc_data_archive::Archive;
use btc_data_core::archive_network::ArchiveNetwork;
use btc_data_sources::block::{BlockSpentTxOuts, SpentTxOut};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use std::time::{Duration, Instant};

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "manual synthetic throughput benchmark; no wall-clock threshold"]
async fn synthetic_pipeline_workload() {
    const BLOCKS: usize = 1152;
    const LANES: usize = 32;
    const DELAY: usize = 144;
    let mut source = mock_source(BLOCKS);
    let secp = Secp256k1::new();
    let mut previous_hash = bitcoin::BlockHash::all_zeros();
    let mut previous_outputs: Vec<(OutPoint, TxOut)> = Vec::with_capacity(LANES);
    let mut raw_bytes = 0;
    for (height, frame) in Arc::get_mut(&mut source)
        .unwrap()
        .frames
        .iter_mut()
        .enumerate()
    {
        let mut block: bitcoin::Block =
            bitcoin::consensus::encode::deserialize(&frame.bytes).unwrap();
        block.header.prev_blockhash = previous_hash;
        let mut undo = vec![vec![]];
        let mut next = Vec::with_capacity(LANES);
        let mut previous = previous_outputs.into_iter();
        for lane in 0..LANES {
            let mut scalar = [0u8; 32];
            scalar[24..].copy_from_slice(&((height * LANES + lane + 1) as u64).to_be_bytes());
            let secret = SecretKey::from_slice(&scalar).unwrap();
            let (key, _) = PublicKey::from_secret_key(&secp, &secret).x_only_public_key();
            let mut script = vec![0x51, 0x20];
            script.extend(key.serialize());
            let output = TxOut {
                value: Amount::from_sat(1000),
                script_pubkey: ScriptBuf::from_bytes(script),
            };
            if height == 0 {
                block.txdata[0].output.push(output.clone());
                // The original non-P2TR coinbase output occupies vout zero.
                next.push((OutPoint::null(), output));
                continue;
            }
            let (previous_output, prevout) = previous.next().unwrap();
            let tx = Transaction {
                version: transaction::Version::TWO,
                lock_time: absolute::LockTime::ZERO,
                input: vec![TxIn {
                    previous_output,
                    script_sig: ScriptBuf::new(),
                    sequence: Sequence::MAX,
                    witness: Witness::from_slice(&[[0u8; 64]]),
                }],
                output: vec![output.clone()],
            };
            undo.push(vec![SpentTxOut {
                value_sat: prevout.value.to_sat(),
                script_pubkey: prevout.script_pubkey.to_bytes(),
            }]);
            next.push((OutPoint::new(tx.compute_txid(), 0), output));
            block.txdata.push(tx);
        }
        if height == 0 {
            let txid = block.txdata[0].compute_txid();
            for (lane, (point, _)) in next.iter_mut().enumerate() {
                *point = OutPoint::new(txid, (lane + 1) as u32);
            }
        }
        block.header.merkle_root = block.compute_merkle_root().unwrap();
        previous_hash = block.block_hash();
        frame.hash = previous_hash.to_byte_array();
        frame.bytes = bitcoin::consensus::encode::serialize(&block).into();
        frame.spent_txouts = Some(BlockSpentTxOuts { txs: undo });
        raw_bytes += frame.bytes.len();
        previous_outputs = next;
    }
    let limits = PipelineLimits {
        working_bytes: 1024 * MIB,
        ..PipelineLimits::default()
    }
    .validate()
    .unwrap();
    let dir = crate::test_support::TestDir::new("pipeline-workload");
    let archive = Archive::new(dir.path().join("archive"));
    let store = test_store(dir.path(), limits);
    let (_sender, shutdown) = tokio::sync::watch::channel(false);
    let mut indexer = test_indexer(
        source.clone(),
        archive,
        store,
        SharedTipBuffer::new(
            TipBuffer::new(BufferLimits {
                blocks: 1024,
                bytes: 128 * MIB,
                items: 1_000_000,
            })
            .unwrap(),
        ),
        RuntimeConfig {
            network: ArchiveNetwork::Regtest,
            start_height: 0,
            fetch_blocks: 16,
            reorg_window_blocks: DELAY,
            tip_commit_blocks: 6,
            commit_interval: Duration::from_secs(3600),
            limits,
            once: true,
        },
        shutdown,
    );
    indexer.decoder = DecodePool::with_parallelism(4);
    indexer.state.set_tweak_workers(4);
    let started = Instant::now();
    indexer.run().await.unwrap();
    let elapsed = started.elapsed();
    let durable = BLOCKS - DELAY + 1;
    assert_eq!(indexer.next_height, BLOCKS as u64);
    assert_eq!(indexer.state.next_tid(), (BLOCKS * LANES) as u32);
    assert_eq!(
        indexer.store.tip().unwrap().unwrap().height,
        (durable - 1) as u64
    );
    assert_eq!(indexer.ram.pending_len(), DELAY - 1);
    let mut fetches = source.fetches.lock().unwrap().clone();
    fetches.sort_unstable();
    assert_eq!(fetches, (0..BLOCKS as u64).collect::<Vec<_>>());
    let mut digest = Sha256::new();
    let mut tweaks = 0;
    for height in 0..durable as u64 {
        digest.update(std::fs::read(indexer.archive.block_path(height)).unwrap());
        tweaks += indexer.archive.read_block(height).unwrap().tweaks.len();
    }
    assert_eq!(tweaks, (durable - 1) * LANES);
    println!("pipeline_workload blocks={BLOCKS} tids={} durable={durable} raw_bytes={raw_bytes} fetches={} tweaks={tweaks} elapsed_ms={:.3} archive_sha256={}", BLOCKS * LANES, fetches.len(), elapsed.as_secs_f64() * 1000.0, hex::encode(digest.finalize()));
}
