//! Deterministic two-output indexed blocks shared by durability tests and workload.
use bitcoin::{hashes::Hash, OutPoint};
use bitcoindata_index_store_checks::p2tr_indexer::{
    AppliedBlock, CreatedUtxo, ReuseEntry, SpendLookup,
};
use btc_data_archive::model::{StoredLightBlock, StoredOutputEntry, TweakEntry};
use btc_data_core::types::TxTweak;
pub(crate) fn id(h: u64) -> [u8; 32] {
    let mut b = [0u8; 32];
    b[..8].copy_from_slice(&h.to_le_bytes());
    b
}
pub(crate) fn record(h: u64) -> AppliedBlock {
    let mut point = [1; 33];
    point[0] = 2;
    let outputs = (0..2u32)
        .map(|i| {
            let mut key = id(h);
            key[8..12].copy_from_slice(&i.to_le_bytes());
            StoredOutputEntry {
                tid: ((h - 1) * 2) as u32 + i,
                key: btc_data_archive::model::output_key::OutputKey::new(
                    bitcoin::BlockHash::from_byte_array(id(h)),
                    key,
                ),
            }
        })
        .collect::<Vec<_>>();
    AppliedBlock {
        storage_block: StoredLightBlock {
            height: h,
            block_hash: bitcoin::BlockHash::from_byte_array(id(h)),
            previous_block_hash: bitcoin::BlockHash::from_byte_array(id(h - 1)),
            first_tid: ((h - 1) * 2) as u32,
            p2tr_output_count: 2,
            tweaks: vec![TweakEntry {
                output_count: 2,
                tweak: TxTweak::from(point),
            }],
            outputs: outputs.clone(),
            spent_tids: Box::default(),
            script_spent_tids: Box::default(),
        },
        reuse_updates: outputs
            .iter()
            .map(|o| (o.key.original(), ReuseEntry::at(h)))
            .collect(),
        created_utxos: (0..2)
            .map(|i| CreatedUtxo {
                outpoint: OutPoint {
                    txid: bitcoin::Txid::from_byte_array(id(h)),
                    vout: i,
                },
                lookup: SpendLookup {
                    tid: ((h - 1) * 2) as u32 + i,
                    eligible: true,
                },
            })
            .collect(),
        spent_utxos: vec![],
    }
}
