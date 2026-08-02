//! Common synthetic stored block for serving policy and archive tests.
use bitcoin::hashes::Hash;
use btc_data_archive::model::{StoredLightBlock, StoredOutputEntry, TweakEntry};

pub(crate) fn one_group_block(height: u64, output_count: u16) -> StoredLightBlock {
    assert!((1..=2).contains(&output_count));
    StoredLightBlock {
        height,
        block_hash: bitcoin::BlockHash::from_byte_array([1; 32]),
        previous_block_hash: bitcoin::BlockHash::from_byte_array([0; 32]),
        first_tid: 0,
        p2tr_output_count: u32::from(output_count),
        tweaks: vec![TweakEntry {
            output_count,
            tweak: crate::test_tweak::tweak(1),
        }],
        outputs: (0..u32::from(output_count))
            .map(|tid| StoredOutputEntry {
                tid,
                key: btc_data_archive::model::output_key::OutputKey::new(
                    bitcoin::BlockHash::from_byte_array([1; 32]),
                    [u8::try_from(tid + 2).expect("bounded fixture output"); 32],
                ),
            })
            .collect(),
        spent_tids: Box::default(),
        script_spent_tids: Box::default(),
    }
}
