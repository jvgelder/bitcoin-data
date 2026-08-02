use super::*;
use crate::p2tr_indexer::{CreatedUtxo, SpendLookup, SpentUtxo, TxOutputScan, TxScanInput};
use bitcoin::hashes::Hash;
use bitcoin::OutPoint;
use btc_data_archive::model::{StoredOutputEntry, TweakEntry};
use btc_data_core::types::TxTweak;
fn block(h: u64) -> AppliedBlock {
    let key = [h as u8; 32];
    let mut point = [0u8; 33];
    point[0] = 2;
    point[1..].copy_from_slice(&[1; 32]);
    AppliedBlock {
        storage_block: StoredLightBlock {
            height: h,
            block_hash: bitcoin::BlockHash::from_byte_array([h as u8; 32]),
            previous_block_hash: bitcoin::BlockHash::from_byte_array(
                [h.saturating_sub(1) as u8; 32],
            ),
            first_tid: h as u32,
            p2tr_output_count: 1,
            tweaks: vec![TweakEntry {
                output_count: 1,
                tweak: TxTweak::from(point),
            }],
            outputs: vec![StoredOutputEntry {
                tid: h as u32,
                key: btc_data_archive::model::output_key::OutputKey::new(
                    bitcoin::BlockHash::from_byte_array([h as u8; 32]),
                    key,
                ),
            }],
            spent_tids: Box::default(),
            script_spent_tids: Box::default(),
        },
        reuse_updates: vec![(key, crate::p2tr_indexer::ReuseEntry::at(h))],
        created_utxos: vec![CreatedUtxo {
            outpoint: OutPoint {
                txid: bitcoin::Txid::from_byte_array([h as u8; 32]),
                vout: 0,
            },
            lookup: SpendLookup {
                tid: h as u32,
                eligible: true,
            },
        }],
        spent_utxos: vec![],
    }
}
#[test]
fn pending_prefix_keeps_younger_overlay_without_committed_duplicates() {
    let mut b = TipBuffer::new(BufferLimits::default()).unwrap();
    b.stage(block(1)).unwrap();
    b.stage(block(2)).unwrap();
    let mut spend = block(3);
    spend.spent_utxos = vec![SpentUtxo {
        outpoint: OutPoint {
            txid: bitcoin::Txid::from_byte_array([1; 32]),
            vout: 0,
        },
        tid: 1,
        eligible: true,
        status: OutputStatus::spent(3, true),
    }];
    b.stage(spend).unwrap();
    assert_eq!(b.spend_state(1, Some(2)), SpendState::Unspent);
    assert_eq!(b.spend_state(1, Some(3)), SpendState::KeyPath);
    let prefix = b.take_prefix(1);
    assert_eq!(prefix[0].storage_block.first_tid, 1);

    assert!(b.read(1).is_none());
    assert!(b.read(2).is_some());
    assert_eq!(b.spend_state(1, None), SpendState::KeyPath);
    assert_eq!(b.pending_len(), 2);
    b.clear();
    assert_eq!(b.accounted_bytes(), 0);
}
#[test]
fn small_byte_item_caps_reject_before_applying_and_allow_flush() {
    let mut b = TipBuffer::new(BufferLimits {
        blocks: 2,
        bytes: 4096,
        items: 10,
    })
    .unwrap();
    assert!(!b.admit(3, 1, 1));
    assert!(!b.admit(1, usize::MAX, 1));
    assert!(!b.admit(1, 1, 11));
    b.stage(block(1)).unwrap();
    assert!(!b.admit(1, 4096, 1));
    b.take_pending();

    b.stage(block(2)).unwrap();
    assert!(b.accounted_bytes() <= 4096);
}
#[test]
fn preflight_dominates_actual_index_record_and_lookup_allowance() {
    let a = block(1);
    let decoded = BlockScanInput {
        height: 1,
        block_hash: bitcoin::BlockHash::from_byte_array([1; 32]),
        previous_block_hash: bitcoin::BlockHash::from_byte_array([0; 32]),
        txs: vec![TxScanInput {
            txid: bitcoin::Txid::from_byte_array([1; 32]),
            inputs: vec![],
            outputs: vec![TxOutputScan {
                vout: 0,
                xonly_key: [1; 32],
            }],
            silent_payment_tweak: None,
            deferred_tweak_inputs: None,
        }],
    };
    let (bytes, items) = estimate(&[decoded]).unwrap();
    assert!(bytes >= applied_weight(&a));
    assert!(items >= applied_items(&a));
}
#[test]
fn bad_continuity_duplicate_spend_and_limits_fail_closed() {
    for limits in [
        BufferLimits {
            blocks: TIP_BUFFER_BLOCKS + 1,
            ..Default::default()
        },
        BufferLimits {
            bytes: 0,
            ..Default::default()
        },
        BufferLimits {
            items: 0,
            ..Default::default()
        },
    ] {
        assert!(TipBuffer::new(limits).is_err());
    }
    let mut b = TipBuffer::new(BufferLimits::default()).unwrap();
    b.stage(block(1)).unwrap();
    assert!(b.stage(block(3)).is_err());
    let mut second = block(2);
    let spend = SpentUtxo {
        outpoint: OutPoint {
            txid: bitcoin::Txid::from_byte_array([1; 32]),
            vout: 0,
        },
        tid: 1,
        eligible: true,
        status: OutputStatus::spent(2, false),
    };
    second.spent_utxos = vec![spend, spend];
    assert!(b.stage(second).is_err());
    b.clear();
    assert_eq!(b.pending_len(), 0);
}

#[test]
fn estimated_chunks_bound_real_ordered_indexing_across_a_full_window() {
    use crate::p2tr_indexer::{ChunkLookups, P2trIndexerState};
    for outputs in [0u32, 1, 4, 17, 1000] {
        let mut state = P2trIndexerState::new();
        let mut buffer = TipBuffer::new(BufferLimits::default()).unwrap();
        for h in 1..=144 {
            let decoded = BlockScanInput {
                height: h,
                block_hash: bitcoin::BlockHash::from_byte_array([h as u8; 32]),
                previous_block_hash: bitcoin::BlockHash::from_byte_array(
                    [h.saturating_sub(1) as u8; 32],
                ),
                txs: vec![TxScanInput {
                    txid: bitcoin::Txid::from_byte_array([h as u8; 32]),
                    inputs: vec![],
                    outputs: (0..outputs)
                        .map(|vout| {
                            let mut key = [0u8; 32];
                            key[..8].copy_from_slice(&h.to_le_bytes());
                            key[8..12].copy_from_slice(&vout.to_le_bytes());
                            TxOutputScan {
                                vout,
                                xonly_key: key,
                            }
                        })
                        .collect(),
                    silent_payment_tweak: Some(TxTweak::from({
                        let mut point = [1; 33];
                        point[0] = 2;
                        point
                    })),
                    deferred_tweak_inputs: None,
                }],
            };
            let (bytes, items) = estimate(std::slice::from_ref(&decoded)).unwrap();
            if !buffer.admit(1, bytes, items) {
                let p = buffer.take_pending();

                state.evict_committed_outpoints(
                    p.iter()
                        .flat_map(|b| b.created_utxos.iter().map(|u| u.outpoint)),
                );
            }
            assert!(buffer.admit(1, bytes, items));
            let applied = state
                .apply_block(decoded, &mut ChunkLookups::default())
                .unwrap();
            assert!(applied_weight(&applied) <= bytes);
            assert!(applied_items(&applied) <= items);
            buffer.stage(applied).unwrap();
            assert!(buffer.accounted_bytes() <= TIP_BUFFER_BYTES);
        }
    }
}

#[test]
fn large_single_output_group_fits_default_preflight_budget() {
    let decoded = BlockScanInput {
        height: 1,
        block_hash: bitcoin::BlockHash::from_byte_array([1; 32]),
        previous_block_hash: bitcoin::BlockHash::from_byte_array([0; 32]),
        txs: vec![TxScanInput {
            txid: bitcoin::Txid::from_byte_array([1; 32]),
            inputs: vec![],
            outputs: (0..20000u32)
                .map(|vout| TxOutputScan {
                    vout,
                    xonly_key: [1; 32],
                })
                .collect(),
            silent_payment_tweak: None,
            deferred_tweak_inputs: None,
        }],
    };
    let (bytes, items) = estimate(&[decoded]).unwrap();
    let mut buffer = TipBuffer::new(BufferLimits::default()).unwrap();
    assert!(buffer.admit(1, bytes, items));
}

#[test]
fn shared_lookup_reports_blocks_being_committed() {
    let ram = SharedTipBuffer::new(
        TipBuffer::new(BufferLimits {
            blocks: 8,
            bytes: 1 << 20,
            items: 10_000,
        })
        .unwrap(),
    );
    for h in 1..=3 {
        ram.stage(block(h)).unwrap();
    }
    let height_of = |b: &StoredLightBlock| b.height;
    assert_eq!(ram.lookup(1, height_of), RamLookup::Found(1));
    let taken = ram.take_prefix(2);
    assert_eq!(taken.len(), 2);
    assert_eq!(ram.lookup(1, height_of), RamLookup::Committing);
    assert_eq!(ram.lookup(2, height_of), RamLookup::Committing);
    assert_eq!(ram.lookup(3, height_of), RamLookup::Found(3));
    ram.finish_commit();
    assert_eq!(ram.lookup(1, height_of), RamLookup::Missing);
    ram.take_prefix(1);
    ram.clear();
    assert_eq!(ram.lookup(3, height_of), RamLookup::Missing);
}

#[test]
fn pending_outpoint_lookup_overlays_creations_and_spends_and_rejects_commit_races() {
    let ram = SharedTipBuffer::new(TipBuffer::new(BufferLimits::default()).unwrap());
    let a = block(1);
    let spent_point = a.created_utxos[0].outpoint;
    ram.stage(a).unwrap();
    let mut b = block(2);
    let live_point = b.created_utxos[0].outpoint;
    let ineligible_point = OutPoint {
        txid: bitcoin::Txid::from_byte_array([9; 32]),
        vout: 0,
    };
    b.storage_block.p2tr_output_count = 2;
    b.created_utxos.push(CreatedUtxo {
        outpoint: ineligible_point,
        lookup: SpendLookup {
            tid: 3,
            eligible: false,
        },
    });
    let durable_point = OutPoint {
        txid: bitcoin::Txid::from_byte_array([0; 32]),
        vout: 0,
    };
    b.spent_utxos = vec![
        SpentUtxo {
            outpoint: spent_point,
            tid: 1,
            eligible: true,
            status: OutputStatus::spent(2, false),
        },
        SpentUtxo {
            outpoint: durable_point,
            tid: 0,
            eligible: true,
            status: OutputStatus::spent(2, false),
        },
    ];
    ram.stage(b).unwrap();
    let expected = (8, bitcoin::BlockHash::from_byte_array([8; 32]));
    let points = [spent_point, live_point, ineligible_point, durable_point];
    let generation = ram.outpoint_lookup_generation().unwrap();
    let durable = vec![(
        durable_point,
        SpendLookup {
            tid: 0,
            eligible: true,
        },
    )];
    let snapshot = ram
        .overlay_outpoint_lookup(generation, expected, None, &points, durable.clone())
        .unwrap();
    assert_eq!(
        snapshot.tip,
        Some((2, bitcoin::BlockHash::from_byte_array([2; 32])))
    );
    assert_eq!(snapshot.spends, vec![(live_point, 2)]);
    assert_eq!(snapshot.revision, ram.revision());
    assert!(ram
        .overlay_outpoint_lookup(
            generation,
            (2, bitcoin::BlockHash::from_byte_array([3; 32])),
            None,
            &points,
            durable.clone()
        )
        .is_err());
    let _prefix = ram.take_prefix(1);
    assert!(ram.outpoint_lookup_generation().is_err());
    assert!(ram
        .overlay_outpoint_lookup(generation, expected, None, &points, durable.clone())
        .is_err());
    ram.finish_commit();
    assert!(ram
        .overlay_outpoint_lookup(generation, expected, None, &points, durable.clone())
        .is_err());
    let generation = ram.outpoint_lookup_generation().unwrap();
    ram.clear();
    assert!(ram
        .overlay_outpoint_lookup(generation, expected, None, &points, durable)
        .is_err());
}
