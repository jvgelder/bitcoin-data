use super::*;
use bitcoin::{
    absolute::LockTime,
    block::{Header, Version},
    hashes::Hash,
    key::TweakedPublicKey,
    secp256k1::{PublicKey, Secp256k1, SecretKey},
    transaction, Amount, BlockHash, CompactTarget, OutPoint, ScriptBuf, Sequence, Transaction,
    TxIn, TxMerkleNode, TxOut, Txid, WPubkeyHash, WScriptHash, Witness, XOnlyPublicKey,
};
use btc_data_sources::block::SpentTxOut;

fn pubkey(seed: u8) -> PublicKey {
    let secret = SecretKey::from_slice(&[seed; 32]).unwrap();
    PublicKey::from_secret_key(&Secp256k1::new(), &secret)
}

fn xonly(seed: u8) -> XOnlyPublicKey {
    pubkey(seed).x_only_public_key().0
}

fn p2tr(seed: u8) -> ScriptBuf {
    ScriptBuf::new_p2tr_tweaked(TweakedPublicKey::dangerous_assume_tweaked(xonly(seed)))
}

fn out(seed: u8, sats: u64) -> TxOut {
    TxOut {
        value: Amount::from_sat(sats),
        script_pubkey: p2tr(seed),
    }
}

fn input(prev: OutPoint, witness: Vec<Vec<u8>>) -> TxIn {
    TxIn {
        previous_output: prev,
        script_sig: ScriptBuf::new(),
        sequence: Sequence::MAX,
        witness: Witness::from_slice(&witness),
    }
}

fn tx(inputs: Vec<TxIn>, outputs: Vec<TxOut>) -> Transaction {
    Transaction {
        version: transaction::Version::TWO,
        lock_time: LockTime::ZERO,
        input: inputs,
        output: outputs,
    }
}

fn block(prev: BlockHash, txdata: Vec<Transaction>) -> Block {
    Block {
        header: Header {
            version: Version::TWO,
            prev_blockhash: prev,
            merkle_root: TxMerkleNode::all_zeros(),
            time: 0,
            bits: CompactTarget::from_consensus(0x207fffff),
            nonce: 0,
        },
        txdata,
    }
}

fn spent(script: ScriptBuf, sats: u64) -> SpentTxOut {
    SpentTxOut {
        value_sat: sats,
        script_pubkey: script.to_bytes(),
    }
}

fn config() -> FilterConfig {
    FilterConfig {
        start: 1,
        end: 1,
        observe_until: 2,
        low_value_sats: 1000,
        value_thresholds: vec![1000, 100_000],
        reuse_window_blocks: 1008,
        max_tracked_outputs: 100,
    }
}

struct Scenario {
    blocks: Vec<(Block, BlockSpentTxOuts)>,
}

/// Block 1: coinbase pays K0; eligible tx A pays K1 (500 sat) and K2;
/// ineligible tx B (P2WSH input) pays K1 again. Block 2 spends A:1 via the
/// script path and A:0 via the key path.
fn scenario() -> Scenario {
    let coinbase = tx(
        vec![input(OutPoint::null(), vec![])],
        vec![out(10, 5_000_000_000)],
    );
    let funding = OutPoint::new(Txid::from_byte_array([7; 32]), 0);
    let p2wpkh = ScriptBuf::new_p2wpkh(&WPubkeyHash::hash(&pubkey(3).serialize()));
    let a = tx(
        vec![input(
            funding,
            vec![vec![0x30; 71], pubkey(3).serialize().to_vec()],
        )],
        vec![out(1, 500), out(2, 50_000)],
    );
    let p2wsh = ScriptBuf::new_p2wsh(&WScriptHash::hash(&[0x51]));
    let b = tx(
        vec![input(
            OutPoint::new(Txid::from_byte_array([8; 32]), 1),
            vec![vec![0x51]],
        )],
        vec![out(1, 20_000)],
    );
    let undo1 = BlockSpentTxOuts {
        txs: vec![vec![spent(p2wpkh, 60_000)], vec![spent(p2wsh, 30_000)]],
    };
    let a_id = a.compute_txid();
    let block1 = block(BlockHash::all_zeros(), vec![coinbase, a, b]);

    let coinbase2 = tx(vec![input(OutPoint::null(), vec![])], vec![]);
    let control = {
        let mut c = vec![0xc0];
        c.extend_from_slice(&xonly(9).serialize());
        c
    };
    let c = tx(
        vec![
            input(OutPoint::new(a_id, 1), vec![vec![1], vec![0x51], control]),
            input(OutPoint::new(a_id, 0), vec![vec![0x42; 64]]),
        ],
        vec![out(4, 40_000)],
    );
    let undo2 = BlockSpentTxOuts {
        txs: vec![vec![spent(p2tr(2), 50_000), spent(p2tr(1), 500)]],
    };
    let block2 = block(block1.block_hash(), vec![coinbase2, c]);
    Scenario {
        blocks: vec![(block1, undo1), (block2, undo2)],
    }
}

fn run(config: FilterConfig) -> Result<Report> {
    let mut stats = FilterStats::new(config)?;
    for (offset, (block, undo)) in scenario().blocks.iter().enumerate() {
        stats.process_block(1 + offset as u64, block, Some(undo))?;
    }
    assert!(stats.is_done());
    Ok(stats.finish())
}

fn combination<'a>(report: &'a Report, label: &str) -> &'a Combination {
    report
        .summary
        .combinations
        .iter()
        .find(|c| c.filters == label)
        .unwrap()
}

#[test]
fn flags_each_filter_from_blocks_and_undo() {
    let report = run(config()).unwrap();
    let t = &report.summary.totals;
    assert_eq!((t.p2tr_txs, t.eligible_txs, t.p2tr_outputs), (3, 1, 4));
    assert_eq!((t.non_eligible, t.low_value, t.reused), (2, 1, 1));
    assert_eq!(
        (
            t.script_path_spent,
            t.key_path_spent,
            t.unspent_at_observe_until
        ),
        (1, 1, 2)
    );
    let reasons: Vec<_> = report
        .summary
        .eligibility
        .iter()
        .map(|e| (e.eligibility, e.txs, e.p2tr_outputs))
        .collect();
    assert!(reasons.contains(&(Eligibility::Eligible, 1, 2)));
    assert!(reasons.contains(&(Eligibility::Coinbase, 1, 1)));
    assert!(reasons.contains(&(Eligibility::NoEligibleInputs, 1, 1)));
    let histogram: Vec<_> = report
        .summary
        .value_histogram
        .iter()
        .map(|b| b.outputs)
        .collect();
    assert_eq!(histogram, [1, 2, 1]);
}

#[test]
fn combinations_keep_outputs_and_eligible_tweaks() {
    let report = run(config()).unwrap();
    let none = combination(&report, "none");
    assert_eq!(
        (none.retained_outputs, none.retained_eligible_tweaks),
        (4, 1)
    );
    assert_eq!(none.full_key_model_bytes, 4 * 32 + 33);
    let n = combination(&report, "N");
    assert_eq!((n.retained_outputs, n.retained_eligible_tweaks), (2, 1));
    let all = combination(&report, "N+V+R+S");
    assert_eq!((all.retained_outputs, all.retained_eligible_tweaks), (0, 0));
    // Low value and script path remove both of A's outputs; ineligible outputs stay.
    let vs = combination(&report, "V+S");
    assert_eq!((vs.retained_outputs, vs.retained_eligible_tweaks), (2, 0));
    assert_eq!(report.blocks.len(), 1);
    assert_eq!(report.blocks[0].retained_outputs, {
        let mut expected = [0u64; COMBINATIONS];
        for (mask, slot) in expected.iter_mut().enumerate() {
            *slot = report.summary.combinations[mask].retained_outputs;
        }
        expected
    });
}

#[test]
fn csv_has_one_row_per_creation_height() {
    let report = run(config()).unwrap();
    let mut csv = Vec::new();
    report.write_csv(&mut csv).unwrap();
    let text = String::from_utf8(csv).unwrap();
    let lines: Vec<_> = text.lines().collect();
    assert_eq!(lines.len(), 2);
    assert!(lines[0].starts_with("height,p2tr_txs,eligible_txs,p2tr_outputs,non_eligible"));
    assert!(lines[0].contains("kept_outputs_N+V+R+S"));
    assert_eq!(lines[0].split(',').count(), lines[1].split(',').count());
    assert!(lines[1].starts_with("1,3,1,4,2,1,1,1,"));
}

#[test]
fn reuse_window_zero_still_counts_same_block_reuse() {
    let report = run(FilterConfig {
        reuse_window_blocks: 0,
        ..config()
    })
    .unwrap();
    assert_eq!(report.summary.totals.reused, 1);
}

#[test]
fn spends_after_observe_until_are_not_seen() {
    let mut stats = FilterStats::new(FilterConfig {
        observe_until: 1,
        ..config()
    })
    .unwrap();
    let scenario = scenario();
    let (block, undo) = &scenario.blocks[0];
    stats.process_block(1, block, Some(undo)).unwrap();
    assert!(stats.is_done());
    let totals = stats.finish().summary.totals;
    assert_eq!(
        (totals.script_path_spent, totals.unspent_at_observe_until),
        (0, 4)
    );
}

#[test]
fn rejects_gaps_disconnected_blocks_missing_undo_and_overflow() {
    let scenario = scenario();
    let (block1, undo1) = &scenario.blocks[0];
    let (block2, undo2) = &scenario.blocks[1];
    let mut stats = FilterStats::new(config()).unwrap();
    assert!(stats.process_block(2, block2, Some(undo2)).is_err());
    assert!(stats.process_block(1, block1, None).is_err());
    let short = BlockSpentTxOuts {
        txs: undo1.txs[..1].to_vec(),
    };
    assert!(stats.process_block(1, block1, Some(&short)).is_err());
    let mut stats = FilterStats::new(config()).unwrap();
    stats.process_block(1, block1, Some(undo1)).unwrap();
    let mut other = block2.clone();
    other.header.prev_blockhash = BlockHash::all_zeros();
    assert!(stats.process_block(2, &other, Some(undo2)).is_err());

    let capped = FilterStats::new(FilterConfig {
        max_tracked_outputs: 2,
        ..config()
    })
    .unwrap()
    .process_block(1, block1, Some(undo1));
    assert!(capped.is_err());
    assert!(FilterStats::new(FilterConfig {
        observe_until: 0,
        ..config()
    })
    .is_err());
}

#[test]
fn labels_cover_all_combinations() {
    assert_eq!(mask_label(0), "none");
    assert_eq!(mask_label(NON_ELIGIBLE | SCRIPT_PATH), "N+S");
    let labels: std::collections::HashSet<_> = (0..16).map(mask_label).collect();
    assert_eq!(labels.len(), 16);
}
