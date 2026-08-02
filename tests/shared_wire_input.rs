//! Build encoder input solely from the independent JSON semantic oracle.
use crate::fixture_json::{array, bytes, n, rows};
use crate::model::{LightBlock, TweakBucket};
use bitcoin::hashes::Hash;
use btc_data_core::types::TxTweak;
use serde_json::Value;
pub(crate) fn expected_input(v: &Value) -> LightBlock {
    let mut buckets: Vec<TweakBucket> = Vec::new();
    for tweak in rows(v, "tweaks") {
        let count = n(tweak, "output_count").try_into().unwrap();
        let key: TxTweak = array::<33>(tweak, "tweak").into();
        if let Some(bucket) = buckets.last_mut().filter(|b| b.output_count == count) {
            bucket.tweaks.push(key);
        } else {
            buckets.push(TweakBucket {
                output_count: count,
                tweaks: vec![key],
            });
        }
    }
    let mut hash = array::<32>(v, "block_hash");
    let mut previous = array::<32>(v, "previous_block_hash");
    hash.reverse();
    previous.reverse();
    LightBlock {
        spent_tids: {
            let ids = rows(v, "spent_ids");
            if ids.is_empty() {
                Box::default()
            } else {
                let mut bytes = (ids.len() as u32).to_le_bytes().to_vec();
                bytes.extend(hex::decode(v["spent_hex"].as_str().unwrap()).unwrap());
                bytes.into_boxed_slice()
            }
        },
        full_output_keys: v["full_output_keys_hex"]
            .as_str()
            .map(|s| hex::decode(s).unwrap())
            .unwrap_or_default(),
        height: n(v, "height"),
        block_hash: bitcoin::BlockHash::from_byte_array(hash),
        previous_block_hash: bitcoin::BlockHash::from_byte_array(previous),
        first_tid: n(v, "first_tid").try_into().unwrap(),
        p2tr_output_count: n(v, "p2tr_output_count").try_into().unwrap(),
        tweak_buckets: buckets,
        truncated_output_hashes: if v["full_output_keys_hex"]
            .as_str()
            .is_some_and(|s| !s.is_empty())
        {
            Vec::new()
        } else {
            bytes(v, "fingerprint_hex")
        },
    }
}
