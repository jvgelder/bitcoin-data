//! Reproduce production packed bytes against independently sourced raw block lengths.
use bitcoin::hashes::Hash;
use bitcoindata_codec_checks::{encoding::capnp::encode_light_block, model::LightBlock};
fn main() {
    let base = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../fixtures/block-size");
    let fixture: serde_json::Value = serde_json::from_slice(
        &std::fs::read(base.join("bitcoin-core-blockfilters.json")).unwrap(),
    )
    .unwrap();
    let mut rows = Vec::new();
    for row in fixture.as_array().unwrap().iter().skip(1) {
        let height = row[0].as_u64().unwrap();
        let raw = hex::decode(row[2].as_str().unwrap()).unwrap();
        let mut hash: [u8; 32] = hex::decode(row[1].as_str().unwrap())
            .unwrap()
            .try_into()
            .unwrap();
        hash.reverse();
        let previous: [u8; 32] = raw[4..36].try_into().unwrap();
        let packed = encode_light_block(&LightBlock {
            full_output_keys: Vec::new(),
            spent_tids: Box::default(),

            height,
            block_hash: bitcoin::BlockHash::from_byte_array(hash),
            previous_block_hash: bitcoin::BlockHash::from_byte_array(previous),
            first_tid: 0,
            p2tr_output_count: 0,
            tweak_buckets: vec![],
            truncated_output_hashes: vec![],
        })
        .unwrap();
        rows.push(serde_json::json!({"height":height,"packedHex":hex::encode(&packed),"packedBytes":packed.len()}));
    }
    let bytes = serde_json::to_string_pretty(&rows).unwrap() + "\n";
    let output = base.join("production-packed.json");
    if std::env::args().any(|arg| arg == "--check") {
        assert_eq!(std::fs::read_to_string(output).unwrap(), bytes);
    } else {
        std::fs::write(output, bytes).unwrap();
    }
}
