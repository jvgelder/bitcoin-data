//! Ordered production indexer -> archive policy/cache -> independently encoded wire.
use crate::archive_reader::FileArchive;
use crate::p2tr_indexer::{
    BlockScanInput, ChunkLookups, P2trIndexerState, TxInputScan, TxOutputScan, TxScanInput,
};
use crate::policy::{CutThrough, ResponsePolicy};
use bitcoin::hashes::Hash;
use btc_data_archive::manifest::{ChainTip, Manifest};
use serde_json::Value;
use std::{fs, path::PathBuf};
fn base() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../fixtures/pruning-safety")
}
use crate::fixture_json::{array as bytes, n};
fn scan_input(v: &Value) -> BlockScanInput {
    let mut hash = bytes::<32>(v, "block_hash");
    hash.reverse();
    let mut previous = bytes::<32>(v, "previous_block_hash");
    previous.reverse();
    BlockScanInput {
        height: n(v, "height"),
        block_hash: bitcoin::BlockHash::from_byte_array(hash),
        previous_block_hash: bitcoin::BlockHash::from_byte_array(previous),
        txs: v["txs"]
            .as_array()
            .unwrap()
            .iter()
            .map(|tx| TxScanInput {
                txid: bitcoin::Txid::from_byte_array(bytes::<32>(tx, "txid_internal")),
                inputs: tx["inputs"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|i| TxInputScan {
                        previous_output: bitcoin::OutPoint {
                            txid: bitcoin::Txid::from_byte_array(bytes::<32>(i, "txid_internal")),
                            vout: n(i, "vout").try_into().unwrap(),
                        },
                        spends_script_path: false,
                    })
                    .collect(),
                outputs: tx["outputs"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|o| TxOutputScan {
                        vout: n(o, "vout").try_into().unwrap(),
                        xonly_key: bytes::<32>(o, "key"),
                    })
                    .collect(),
                silent_payment_tweak: tx["tweak"].as_str().map(|key| {
                    let raw: [u8; 33] = hex::decode(key).unwrap().try_into().unwrap();
                    raw.into()
                }),
                deferred_tweak_inputs: None,
            })
            .collect(),
    }
}
#[test]
fn later_k_group_and_spent_ids_survive_every_supported_policy() {
    let source: Value =
        serde_json::from_slice(&fs::read(base().join("inputs.json")).unwrap()).unwrap();
    let expected: Value =
        serde_json::from_slice(&fs::read(base().join("expectations.json")).unwrap()).unwrap();
    for scenario in source["scenarios"].as_array().unwrap() {
        let name = scenario["name"].as_str().unwrap();
        let root = crate::test_support::TestDir::new(name);
        let archive = FileArchive::new(root.path());
        let archive_writer = btc_data_archive::Archive::new(root.path());
        let blocks = scenario["blocks"].as_array().unwrap();
        let mut state =
            P2trIndexerState::restore_at_next_tid(n(&blocks[0], "first_tid").try_into().unwrap());
        let seeds = scenario["reuse_first_seen"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| {
                (
                    bytes::<32>(v, "key"),
                    crate::p2tr_indexer::ReuseEntry::at(n(v, "height")),
                )
            });
        let mut lookups = ChunkLookups::new([], seeds);
        for (i, input) in blocks.iter().enumerate() {
            let applied = state.apply_block(scan_input(input), &mut lookups).unwrap();
            assert_eq!(
                u64::from(applied.storage_block.p2tr_output_count),
                n(input, "p2tr_output_count")
            );
            if i == 0 {
                assert_eq!(applied.storage_block.tweaks[0].output_count, 3);
                assert_eq!(applied.storage_block.outputs.len(), 3);
            }
            if i == blocks.len() - 1 {
                assert_eq!(
                    u64::from(
                        btc_data_archive::elias_delta::decode_spent_tids(
                            &applied.storage_block.spent_tids,
                            1
                        )
                        .unwrap()[0]
                    ),
                    n(scenario, "expected_spent_tid")
                );
            }
            let spends = applied
                .spent_utxos
                .iter()
                .map(|spend| btc_data_archive::bitmap::Spend {
                    tid: spend.tid,
                    script_path: spend.status.is_script_path_spent(),
                })
                .collect::<Vec<_>>();
            archive_fixture::publish(
                &archive_writer,
                &applied.storage_block,
                if i == 0 {
                    0
                } else {
                    applied.storage_block.first_tid
                },
                &spends,
            )
            .unwrap();
        }
        let tip = blocks.last().unwrap();
        archive_writer
            .write_manifest(&Manifest {
                network: "regtest".to_owned(),
                start_height: n(&blocks[0], "height"),

                tip: Some(ChainTip {
                    height: n(tip, "height"),
                    block_hash: tip["block_hash"].as_str().unwrap().to_owned(),
                }),
            })
            .unwrap();
        for case in expected["cases"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|c| c["scenario"] == name)
        {
            let policy = ResponsePolicy {
                cutthrough: case["cut"].as_bool().unwrap().then(|| CutThrough {
                    start_height: n(case, "cut_start"),
                }),

                full_output_keys: case["full_output_keys"].as_bool().unwrap(),
                include_spent_ids: true,
                served_tip: Some(n(case, "snapshot")),
            };
            let mut messages = Vec::new();
            for block in case["blocks"].as_array().unwrap() {
                let height = n(block, "height");
                let served = archive
                    .read_block_with_policy_from_committed_manifest(height, policy)
                    .unwrap();
                let payload = served.payload.clone();
                let file = format!("{}-{height}.capnp", case["name"].as_str().unwrap());
                if std::env::var_os("UPDATE_SERVING_POLICY_FIXTURES").as_deref()
                    == Some(std::ffi::OsStr::new("1"))
                {
                    fs::write(base().join(&file), &payload).unwrap();
                }
                assert_eq!(
                    payload.as_ref(),
                    fs::read(base().join(file)).unwrap().as_slice(),
                    "{}",
                    case["name"]
                );
                assert_eq!(
                    payload,
                    archive
                        .clone()
                        .read_block_with_policy_from_committed_manifest(height, policy)
                        .unwrap()
                        .payload
                );
                messages.push(payload.to_vec());
            }
            let range = crate::encoding::range::frame_range(&messages).unwrap();
            let range_path = base().join(format!("{}.range", case["name"].as_str().unwrap()));
            if std::env::var_os("UPDATE_SERVING_POLICY_FIXTURES").as_deref()
                == Some(std::ffi::OsStr::new("1"))
            {
                fs::write(&range_path, &range).unwrap();
            }
            assert_eq!(range, fs::read(range_path).unwrap());
        }
    }
}

use crate::shared_wire_input;
#[test]
fn unsafe_comparison_sizes_match_the_production_encoder() {
    let expected: Value =
        serde_json::from_slice(&fs::read(base().join("expectations.json")).unwrap()).unwrap();
    for case in expected["counterexamples"].as_array().unwrap() {
        // Deliberately adversarial encoder inputs for the negative browser tests;
        // these are never emitted by the production whole-group serving policy.
        let input = shared_wire_input::expected_input(&case["block"]);
        let path = base().join(case["file"].as_str().unwrap());
        let encoded = crate::encoding::capnp::encode_light_block(&input);
        if case["file"]
            .as_str()
            .unwrap()
            .contains("keep-count-missing-hash")
        {
            // These deliberately malformed historical fixtures must remain
            // available to client negative tests, but neither codec accepts them.
            assert!(encoded.is_err());
            assert!(crate::encoding::capnp::decode_light_block(&fs::read(path).unwrap()).is_err());
            continue;
        }
        let payload = encoded.unwrap();
        if std::env::var_os("UPDATE_SERVING_POLICY_FIXTURES").as_deref()
            == Some(std::ffi::OsStr::new("1"))
        {
            fs::write(&path, &payload).unwrap();
        }
        assert_eq!(payload, fs::read(path).unwrap());
        if std::env::var_os("UPDATE_SERVING_POLICY_FIXTURES").is_none() {
            assert_eq!(payload.len() as u64, n(case, "packed_bytes"));
        }
    }
}

use crate::archive_fixture;
