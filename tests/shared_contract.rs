use crate::archive_fixture;
use crate::encoding::{
    capnp::encode_light_block, fingerprints::pack_truncated_output_hash_from_keys,
};
// Shared independent semantic oracle, checked by production Rust and browser TS.
use crate::archive_reader::FileArchive;
use crate::policy::{CutThrough, ResponsePolicy};
use bitcoin::hashes::Hash;
use btc_data_archive::manifest::{ChainTip, Manifest};
use btc_data_archive::model::{StoredLightBlock, StoredOutputEntry, TweakEntry};
use btc_data_core::output_status::OutputStatus;
use serde_json::{json, Value};
use std::{fs, path::PathBuf};

fn fixtures() -> PathBuf {
    // Both the native library and isolated harness are inside the same repository.
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(
        if env!("CARGO_PKG_NAME") == "bitcoindata-serving-checks" {
            "../../tests/fixtures/shared-v1"
        } else {
            "../tests/fixtures/shared-v1"
        },
    )
}
fn oracle() -> Value {
    serde_json::from_slice(&fs::read(fixtures().join("expectations.json")).unwrap()).unwrap()
}
use crate::fixture_json::{array, n, rows};
fn stored(v: &Value) -> (StoredLightBlock, Vec<OutputStatus>) {
    let block_hash = bitcoin::BlockHash::from_byte_array(array::<32>(v, "block_hash_internal"));
    let mut outputs = Vec::new();
    let mut statuses = Vec::new();
    let tweaks = rows(v, "groups")
        .iter()
        .filter(|group| !rows(group, "outputs").is_empty())
        .map(|group| {
            for output in rows(group, "outputs") {
                outputs.push(StoredOutputEntry {
                    tid: n(output, "tid").try_into().unwrap(),
                    key: btc_data_archive::model::output_key::OutputKey::new(
                        block_hash,
                        array::<32>(output, "key"),
                    ),
                });
                statuses.push(match output["spent_height"].as_u64() {
                    None => OutputStatus::UNSPENT,
                    Some(height) => OutputStatus::spent(
                        height.try_into().unwrap(),
                        output["key_path"].as_bool().unwrap(),
                    ),
                });
            }
            TweakEntry {
                output_count: rows(group, "outputs").len().try_into().unwrap(),
                tweak: array::<33>(group, "tweak").into(),
            }
        })
        .collect();
    let spent_tids = btc_data_archive::elias_delta::encode_spent_tids(
        rows(v, "spends")
            .iter()
            .map(|spend| u32::try_from(n(spend, "tid")).unwrap()),
    )
    .unwrap();
    (
        StoredLightBlock {
            height: n(v, "height"),
            block_hash,
            previous_block_hash: bitcoin::BlockHash::from_byte_array(array::<32>(
                v,
                "previous_block_hash_internal",
            )),
            first_tid: n(v, "first_tid").try_into().unwrap(),
            p2tr_output_count: n(v, "p2tr_output_count").try_into().unwrap(),
            tweaks,
            outputs,
            spent_tids,
            script_spent_tids: Box::default(),
        },
        statuses,
    )
}

// Build the wire encoder input from the independent expected result, not from
// the serving filter, and compare its packed bytes to archive serving below.
use crate::shared_wire_input::expected_input;

fn assert_semantics(payload: &[u8], expected: &Value) {
    let message = capnp::serialize_packed::read_message(
        &mut std::io::Cursor::new(payload),
        capnp::message::ReaderOptions::new(),
    )
    .unwrap();
    let block = message
        .get_root::<crate::light_capnp::light_block::Reader>()
        .unwrap();
    let display = |bytes: &[u8]| hex::encode(bytes.iter().rev().copied().collect::<Vec<_>>());
    let decoded = crate::encoding::capnp::decode_light_block(payload).unwrap();
    let tweaks = decoded.tweak_buckets.iter().flat_map(|bucket| {
        bucket.tweaks.iter().map(|tweak| json!({"output_count": bucket.output_count, "tweak": hex::encode(tweak.as_bytes())}))
    }).collect::<Vec<_>>();
    assert_eq!(u64::from(block.get_height()), n(expected, "height"));
    assert_eq!(
        display(block.get_block_hash().unwrap()),
        expected["block_hash"]
    );
    assert_eq!(
        display(block.get_previous_block_hash().unwrap()),
        expected["previous_block_hash"]
    );
    assert_eq!(u64::from(block.get_first_tid()), n(expected, "first_tid"));
    assert_eq!(
        u64::from(block.get_p2tr_output_count()),
        n(expected, "p2tr_output_count")
    );
    assert_eq!(tweaks, rows(expected, "tweaks"));
    assert_eq!(
        usize::from(block.get_spent_tid_count()),
        rows(expected, "spent_ids").len()
    );
    assert_eq!(
        hex::encode(block.get_spent_tids().unwrap()),
        expected["spent_hex"]
    );
    assert_eq!(
        hex::encode(block.get_truncated_output_hashes().unwrap()),
        expected["fingerprint_hex"]
    );
}

fn golden(name: &str, payload: &[u8]) {
    let path = fixtures().join(name);
    if std::env::var_os("UPDATE_SHARED_FIXTURES").as_deref() == Some(std::ffi::OsStr::new("1")) {
        fs::write(&path, payload).unwrap();
    }
    assert_eq!(fs::read(&path).unwrap(), payload, "golden mismatch: {name}");
}

#[test]
fn shared_archive_encoder_and_range_contract() {
    let oracle = oracle();
    let root = crate::test_support::TestDir::new("shared-contract");
    let archive = FileArchive::new(root.path());
    use btc_data_archive::bitmap::Spend;
    let blocks = rows(&oracle, "blocks");
    let mut pending =
        std::collections::BTreeMap::<u64, std::collections::BTreeMap<u32, bool>>::new();
    for block in blocks {
        let (input, statuses) = stored(block);
        for (output, status) in input.outputs.iter().zip(statuses) {
            if !status.is_unspent() {
                pending
                    .entry(u64::from(status.spent_height()))
                    .or_default()
                    .insert(output.tid, !status.spent_via_key_path());
            }
        }
        btc_data_archive::elias_delta::visit_spent_tids(&input.spent_tids, 1_000_000, |tid| {
            pending
                .entry(input.height)
                .or_default()
                .entry(tid)
                .or_insert(false);
            Ok(())
        })
        .unwrap();
    }
    let mut previous_next_tid = 0;
    let mut key_streams = std::collections::BTreeMap::new();
    for block in blocks {
        let (mut input, _) = stored(block);
        let spends = pending
            .remove(&input.height)
            .unwrap_or_default()
            .into_iter()
            .map(|(tid, script_path)| Spend { tid, script_path })
            .collect::<Vec<_>>();
        input.spent_tids = btc_data_archive::elias_delta::encode_spent_tids(
            spends
                .iter()
                .filter(|spend| !spend.script_path)
                .map(|spend| spend.tid),
        )
        .unwrap();
        input.script_spent_tids = btc_data_archive::elias_delta::encode_spent_tids(
            spends
                .iter()
                .filter(|spend| spend.script_path)
                .map(|spend| spend.tid),
        )
        .unwrap();
        key_streams.insert(input.height, input.spent_tids.clone());
        archive_fixture::publish(archive.archive(), &input, previous_next_tid, &spends).unwrap();
        previous_next_tid = input.next_tid().unwrap();
        assert_eq!(archive.archive().read_block(input.height).unwrap(), input);
        let tip = block; // Check each oracle at its actual committed publication.
        let mut tip_hash = array::<32>(tip, "block_hash_internal");
        tip_hash.reverse();
        archive
            .archive()
            .write_manifest(&Manifest {
                network: "regtest".to_owned(),
                start_height: n(&blocks[0], "height"),

                tip: Some(ChainTip {
                    height: n(tip, "height"),
                    block_hash: hex::encode(tip_hash),
                }),
            })
            .unwrap();
        for case in rows(&oracle, "cases")
            .iter()
            .filter(|case| n(case, "snapshot") == n(tip, "height"))
        {
            let name = case["name"].as_str().unwrap();
            let policy = ResponsePolicy {
                full_output_keys: false,
                include_spent_ids: true,
                cutthrough: case["cut"].as_bool().unwrap().then(|| CutThrough {
                    start_height: n(case, "cut_start"),
                }),
                served_tip: Some(n(case, "snapshot")),
            };
            let mut messages = Vec::new();
            for expected in rows(case, "blocks") {
                let height = n(expected, "height");
                let encoded = encode_light_block(&expected_input(expected)).unwrap();
                assert_semantics(&encoded, expected);
                let served = archive
                    .read_block_with_policy_from_committed_manifest(height, policy)
                    .unwrap();
                // The original wire oracle deliberately includes script-path IDs in
                // its synthetic spend stream. The codec must still encode those
                // bytes exactly, but the archive now serves disjoint key-path IDs.
                let mut serving_input = expected_input(expected);
                serving_input.spent_tids = key_streams[&height].clone();
                let serving_encoded = encode_light_block(&serving_input).unwrap();
                assert_eq!(
                    served.payload.as_ref(),
                    serving_encoded.as_slice(),
                    "serving oracle mismatch: {name}/{height}"
                );
                // Exercise the real shared cache with the same policy key.
                assert_eq!(
                    archive
                        .clone()
                        .read_block_with_policy_from_committed_manifest(height, policy)
                        .unwrap()
                        .payload
                        .as_ref(),
                    serving_encoded.as_slice()
                );
                golden(&format!("{name}-{height}.capnp"), &encoded);
                messages.push(encoded);
            }
            golden(
                &format!("{name}.range"),
                &crate::encoding::range::frame_range(&messages).unwrap(),
            );
        }
    }
    // Once the archive advances, historical bitmap requests must fail.
    let stale = ResponsePolicy {
        served_tip: Some(n(&blocks[0], "height")),
        ..ResponsePolicy::default()
    };
    let error = archive
        .read_block_with_policy_from_committed_manifest(n(&blocks[0], "height"), stale)
        .unwrap_err();
    assert!(error
        .downcast_ref::<crate::archive_reader::LiveChainChanged>()
        .is_some());
    golden(
        "empty.range",
        &crate::encoding::range::frame_range(&[]).unwrap(),
    );
}

#[test]
fn shared_spent_and_fingerprint_codec_oracles() {
    let oracle = oracle();
    for vector in rows(&oracle, "spent_vectors") {
        let ids: Vec<u32> = rows(vector, "ids")
            .iter()
            .map(|v| v.as_u64().unwrap().try_into().unwrap())
            .collect();
        let encoded = btc_data_archive::elias_delta::encode_spent_tids(ids.clone()).unwrap();
        let mut expected = ids.clone();
        expected.sort_unstable();
        assert_eq!(
            btc_data_archive::elias_delta::decode_spent_tids(&encoded, ids.len()).unwrap(),
            expected
        );
        assert_eq!(
            hex::encode(encoded.get(4..).unwrap_or_default()),
            vector["hex"]
        );
    }
    for vector in rows(&oracle, "fingerprint_vectors") {
        let keys: Vec<[u8; 32]> = rows(vector, "keys")
            .iter()
            .map(|v| {
                hex::decode(v.as_str().unwrap())
                    .unwrap()
                    .try_into()
                    .unwrap()
            })
            .collect();
        let encoded = pack_truncated_output_hash_from_keys(
            bitcoin::BlockHash::from_byte_array(array::<32>(
                &oracle["blocks"][0],
                "block_hash_internal",
            )),
            keys.iter(),
            n(vector, "width").try_into().unwrap(),
        )
        .unwrap();
        assert_eq!(hex::encode(encoded), vector["hex"]);
    }
}
