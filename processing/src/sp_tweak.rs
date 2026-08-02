//! BIP352 Silent Payments transaction scan-point computation.
//!
//! The light archive derives one compressed public scan point per eligible
//! transaction and packs it on the wire as 32 x-coordinate bytes plus one
//! parity bit. For BIP352 v0 this point is `input_hash * A`, where
//! `A` is the sum of eligible input public keys and `input_hash` commits to the
//! lexicographically-smallest input outpoint plus `A`. A scanning wallet can then
//! compute `b_scan * (input_hash * A)` without downloading full transactions.
//!
//! Input classification (which prevouts contribute which key) is done on top of
//! rust-bitcoin; key parsing, the key sum and `input_hash * A` use rust-secp256k1
//! (libsecp256k1 via `bitcoin::secp256k1`), as libsecp256k1's silentpayments
//! module does internally.

use crate::script_classify::{classify_script, ScriptKind};
use crate::taproot::TAPROOT_NUMS_H_XONLY;
use bitcoin::hashes::{hash160, Hash};
use bitcoin::script::Instruction;
use bitcoin::secp256k1::{self, PublicKey, Scalar, Secp256k1, VerifyOnly, XOnlyPublicKey};
use bitcoin::taproot::ControlBlock;
use bitcoin::OutPoint;
use bitcoin::Script;
use btc_data_core::tagged_hash::TaggedSha256;
use btc_data_core::types::TxTweak;
use std::borrow::Cow;
use std::sync::LazyLock;

static SECP: LazyLock<Secp256k1<VerifyOnly>> = LazyLock::new(Secp256k1::verification_only);
static INPUTS_TAG: LazyLock<TaggedSha256> = LazyLock::new(|| TaggedSha256::new("BIP0352/Inputs"));

#[derive(Debug, Clone)]
pub struct TxInputContext<'a> {
    pub previous_output: OutPoint,
    /// Borrowed during live block decoding so script bytes are not duplicated.
    /// Tests and callers that build synthetic inputs can still use `Cow::Owned`.
    pub script_sig: Cow<'a, [u8]>,
    /// Witness elements borrow the decoded transaction in the hot path. Only
    /// the small vector of element references is allocated per transaction.
    pub witness: Vec<Cow<'a, [u8]>>,
    pub prevout: Option<ScriptKind>,
}

impl<'a> TxInputContext<'a> {
    /// Borrow scripts and witness elements from the transaction input while
    /// retaining an explicitly classified prevout script.
    pub fn borrowed(input: &'a bitcoin::TxIn, prevout: Option<ScriptKind>) -> Self {
        Self {
            previous_output: input.previous_output,
            script_sig: Cow::Borrowed(input.script_sig.as_bytes()),
            witness: input.witness.iter().map(Cow::Borrowed).collect(),
            prevout,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScanPointIneligibleReason {
    /// No eligible input public key material was found after script/witness
    /// classification. This is normal for non-BIP352-capable spends.
    NoEligibleInputs,
    /// BIP352 v0 excludes transactions that spend witness versions greater
    /// than one.
    WitnessVersionGreaterThanOne,
    /// Eligible keys existed, but libsecp256k1 rejected the aggregate: the key
    /// sum is the point at infinity, or the input hash is zero / not below the
    /// curve order. A sender must fail in both cases, so no valid BIP352 output
    /// can exist under this transaction. Worth logging; normally adversarial.
    NotSilentPaymentsAggregate,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScanPointStatus {
    /// The transaction cannot create BIP352 outputs because no eligible input
    /// material was found or a BIP352 v0 exclusion applies.
    Ineligible { reason: ScanPointIneligibleReason },
    /// At least one non-coinbase input is missing prevout context. Computing a
    /// partial scan point would be incorrect, so the indexer must omit it.
    MissingPrevout { missing_count: usize },
    /// A real 33-byte compressed public scan point was computed.
    Computed(TxTweak),
}

/// Retain only the classified keys and smallest outpoint required for deferred
/// tweak derivation. No scriptSig or witness bytes survive this stage.
#[derive(Debug, Clone, Default)]
pub struct PreparedScanInputs {
    input_count: usize,
    missing_count: usize,
    smallest_outpoint: Option<[u8; 36]>,
    excluded_version: bool,
    keys: EligibleKeys,
}

impl PreparedScanInputs {
    pub fn input_count(&self) -> usize {
        self.input_count
    }

    pub fn heap_bytes(&self) -> Option<usize> {
        self.keys
            .xonly
            .capacity()
            .checked_mul(32)?
            .checked_add(self.keys.compressed.capacity().checked_mul(33)?)
    }

    pub fn compute(&self) -> Result<ScanPointStatus, secp256k1::Error> {
        let Some(outpoint) = self.smallest_outpoint else {
            return Ok(ScanPointStatus::Ineligible {
                reason: ScanPointIneligibleReason::NoEligibleInputs,
            });
        };
        if self.missing_count > 0 {
            return Ok(ScanPointStatus::MissingPrevout {
                missing_count: self.missing_count,
            });
        }
        if self.excluded_version {
            return Ok(ScanPointStatus::Ineligible {
                reason: ScanPointIneligibleReason::WitnessVersionGreaterThanOne,
            });
        }
        if self.keys.xonly.is_empty() && self.keys.compressed.is_empty() {
            return Ok(ScanPointStatus::Ineligible {
                reason: ScanPointIneligibleReason::NoEligibleInputs,
            });
        }
        match tweak_data(&outpoint, &self.keys.xonly, &self.keys.compressed)? {
            Some(point) => Ok(ScanPointStatus::Computed(TxTweak::from(point))),
            None => Ok(ScanPointStatus::Ineligible {
                reason: ScanPointIneligibleReason::NotSilentPaymentsAggregate,
            }),
        }
    }

    fn observe(&mut self, input: &TxInputContext<'_>) {
        self.input_count += 1;
        // Preserve the exclusion rule even for synthetic null inputs.
        if matches!(
            input.prevout,
            Some(ScriptKind::WitnessUnknown {
                version: 2..=16,
                ..
            })
        ) {
            self.excluded_version = true;
        }
        if input.previous_output.is_null() {
            return;
        }
        let outpoint = serialize_outpoint(input);
        self.smallest_outpoint = Some(
            self.smallest_outpoint
                .map_or(outpoint, |old| old.min(outpoint)),
        );
        let Some(prevout) = input.prevout.as_ref() else {
            self.missing_count += 1;
            return;
        };
        if !self.excluded_version {
            collect_bip352_input_key(input, prevout, &mut self.keys);
        }
    }

    /// Process one borrowed input at a time, keeping no witness allocations.
    pub fn from_transaction(
        tx: &bitcoin::Transaction,
        kinds: impl IntoIterator<Item = ScriptKind>,
    ) -> Self {
        let mut prepared = Self::default();
        let mut kinds = kinds.into_iter();
        for input in &tx.input {
            prepared.observe(&TxInputContext::borrowed(input, kinds.next()));
        }
        prepared
    }
}

pub fn prepare_scan_inputs<'a, 'b>(
    inputs: impl IntoIterator<Item = &'b TxInputContext<'a>>,
) -> PreparedScanInputs
where
    'a: 'b,
{
    let mut prepared = PreparedScanInputs::default();
    for input in inputs {
        prepared.observe(input);
    }
    prepared
}

pub fn compute_tx_scan_point(
    inputs: &[TxInputContext<'_>],
) -> Result<ScanPointStatus, secp256k1::Error> {
    prepare_scan_inputs(inputs).compute()
}

/// BIP352 tweak data `input_hash * A` as a 33-byte compressed point.
///
/// `smallest_outpoint` is the lexicographically smallest serialized outpoint of
/// all non-coinbase inputs (txid internal order || vout LE). `Ok(None)` when no
/// Silent Payments output can exist: `A` is the point at infinity, or the input
/// hash is zero / not below the curve order. Malformed keys are an error.
fn tweak_data(
    smallest_outpoint: &[u8; 36],
    xonly_keys: &[[u8; 32]],
    compressed_keys: &[[u8; 33]],
) -> Result<Option<[u8; 33]>, secp256k1::Error> {
    let mut keys = Vec::with_capacity(xonly_keys.len() + compressed_keys.len());
    for key in xonly_keys {
        keys.push(XOnlyPublicKey::from_slice(key)?.public_key(secp256k1::Parity::Even));
    }
    for key in compressed_keys {
        if !matches!(key[0], 2 | 3) {
            return Err(secp256k1::Error::InvalidPublicKey);
        }
        keys.push(PublicKey::from_slice(key)?);
    }
    let refs: Vec<&PublicKey> = keys.iter().collect();
    let sum = match PublicKey::combine_keys(&refs) {
        Ok(sum) => sum,
        Err(secp256k1::Error::InvalidPublicKeySum) => return Ok(None),
        Err(error) => return Err(error),
    };
    let input_hash = INPUTS_TAG.digest_slices(&[smallest_outpoint, &sum.serialize()]);
    let Ok(scalar) = Scalar::from_be_bytes(input_hash) else {
        return Ok(None);
    };
    Ok(sum
        .mul_tweak(&SECP, &scalar)
        .ok()
        .map(|point| point.serialize()))
}

/// Eligible input keys: x-only (taproot) and compressed.
#[derive(Debug, Clone, Default)]
struct EligibleKeys {
    /// Taproot output keys (x-only, even Y per BIP340).
    xonly: Vec<[u8; 32]>,
    /// Compressed keys from P2WPKH, P2SH-P2WPKH and P2PKH spends.
    compressed: Vec<[u8; 33]>,
}

fn collect_bip352_input_key(
    input: &TxInputContext<'_>,
    prevout: &ScriptKind,
    keys: &mut EligibleKeys,
) {
    match *prevout {
        ScriptKind::P2tr { xonly_key } => {
            if !is_nums_script_path_spend(&input.witness) {
                keys.xonly.push(xonly_key);
            }
        }
        ScriptKind::P2wpkh { hash160 } => {
            keys.compressed.extend(p2wpkh_input_pubkey(input, hash160))
        }
        ScriptKind::P2sh { hash160 } => keys
            .compressed
            .extend(p2sh_p2wpkh_input_pubkey(input, hash160)),
        ScriptKind::P2pkh { hash160 } => keys.compressed.extend(p2pkh_input_pubkey(input, hash160)),
        ScriptKind::P2pk
        | ScriptKind::P2a
        | ScriptKind::P2wsh { .. }
        | ScriptKind::WitnessUnknown { .. }
        | ScriptKind::OpReturn
        | ScriptKind::Other => {}
    }
}

/// Script-path spend whose internal key is the BIP341 NUMS point: not eligible.
fn is_nums_script_path_spend<T: AsRef<[u8]>>(witness: &[T]) -> bool {
    taproot_script_path_internal_key(witness) == Some(TAPROOT_NUMS_H_XONLY)
}

fn p2wpkh_input_pubkey(input: &TxInputContext<'_>, expected_hash: [u8; 20]) -> Option<[u8; 33]> {
    compressed_pubkey_matching_hash(input.witness.last()?.as_ref(), expected_hash)
}

fn p2sh_p2wpkh_input_pubkey(
    input: &TxInputContext<'_>,
    expected_script_hash: [u8; 20],
) -> Option<[u8; 33]> {
    // BIP141 requires exactly the canonical push of the witness program.
    let [0x16, redeem_script @ ..] = input.script_sig.as_ref() else {
        return None;
    };
    let ScriptKind::P2wpkh {
        hash160: pubkey_hash,
    } = classify_script(redeem_script)
    else {
        return None;
    };
    if hash160_bytes(redeem_script) != expected_script_hash {
        return None;
    }
    p2wpkh_input_pubkey(input, pubkey_hash)
}

/// The last push that is a compressed key hashing to the prevout's hash160.
fn p2pkh_input_pubkey(input: &TxInputContext<'_>, expected_hash: [u8; 20]) -> Option<[u8; 33]> {
    parse_script_pushes(input.script_sig.as_ref())
        .filter_map(|push| compressed_pubkey_matching_hash(push, expected_hash))
        .last()
}

/// Shape and hash match only; curve validity is checked by libsecp256k1.
fn compressed_pubkey_matching_hash(bytes: &[u8], expected_hash: [u8; 20]) -> Option<[u8; 33]> {
    let key: [u8; 33] = bytes.try_into().ok()?;
    (matches!(key[0], 0x02 | 0x03) && hash160_bytes(&key) == expected_hash).then_some(key)
}

fn taproot_script_path_internal_key<T: AsRef<[u8]>>(witness: &[T]) -> Option<[u8; 32]> {
    let (_, control_block_bytes) = crate::taproot::script_path_items(witness.len(), |index| {
        witness.get(index).map(AsRef::as_ref)
    })?;
    let control_block = ControlBlock::decode(control_block_bytes).ok()?;
    Some(control_block.internal_key.serialize())
}

fn serialize_outpoint(input: &TxInputContext<'_>) -> [u8; 36] {
    let mut outpoint = [0u8; 36];
    outpoint[..32].copy_from_slice(input.previous_output.txid.as_byte_array());
    outpoint[32..].copy_from_slice(&input.previous_output.vout.to_le_bytes());
    outpoint
}

fn hash160_bytes(bytes: &[u8]) -> [u8; 20] {
    hash160::Hash::hash(bytes).to_byte_array()
}

fn parse_script_pushes(script: &[u8]) -> impl Iterator<Item = &[u8]> {
    Script::from_bytes(script)
        .instructions()
        .filter_map(|instruction| match instruction.ok()? {
            Instruction::PushBytes(bytes) => Some(bytes.as_bytes()),
            Instruction::Op(_) => None,
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::taproot::is_p2tr_script_path_spend_parts;
    use bitcoin::Txid;

    const GENERATOR_COMPRESSED: [u8; 33] = [
        0x02, 0x79, 0xbe, 0x66, 0x7e, 0xf9, 0xdc, 0xbb, 0xac, 0x55, 0xa0, 0x62, 0x95, 0xce, 0x87,
        0x0b, 0x07, 0x02, 0x9b, 0xfc, 0xdb, 0x2d, 0xce, 0x28, 0xd9, 0x59, 0xf2, 0x81, 0x5b, 0x16,
        0xf8, 0x17, 0x98,
    ];
    const GENERATOR_XONLY: [u8; 32] = [
        0x79, 0xbe, 0x66, 0x7e, 0xf9, 0xdc, 0xbb, 0xac, 0x55, 0xa0, 0x62, 0x95, 0xce, 0x87, 0x0b,
        0x07, 0x02, 0x9b, 0xfc, 0xdb, 0x2d, 0xce, 0x28, 0xd9, 0x59, 0xf2, 0x81, 0x5b, 0x16, 0xf8,
        0x17, 0x98,
    ];
    const NEGATED_GENERATOR_COMPRESSED: [u8; 33] = [
        0x03, 0x79, 0xbe, 0x66, 0x7e, 0xf9, 0xdc, 0xbb, 0xac, 0x55, 0xa0, 0x62, 0x95, 0xce, 0x87,
        0x0b, 0x07, 0x02, 0x9b, 0xfc, 0xdb, 0x2d, 0xce, 0x28, 0xd9, 0x59, 0xf2, 0x81, 0x5b, 0x16,
        0xf8, 0x17, 0x98,
    ];
    const DOUBLE_GENERATOR_COMPRESSED: [u8; 33] = [
        0x02, 0xc6, 0x04, 0x7f, 0x94, 0x41, 0xed, 0x7d, 0x6d, 0x30, 0x45, 0x40, 0x6e, 0x95, 0xc0,
        0x7c, 0xd8, 0x5c, 0x77, 0x8e, 0x4b, 0x8c, 0xef, 0x3c, 0xa7, 0xab, 0xac, 0x09, 0xb9, 0x5c,
        0x70, 0x9e, 0xe5,
    ];

    fn outpoint(n: u8) -> OutPoint {
        OutPoint {
            txid: Txid::from_byte_array([n; 32]),
            vout: 0,
        }
    }

    fn tx_input(
        n: u8,
        script_sig: Vec<u8>,
        witness: Vec<Vec<u8>>,
        prevout: Option<ScriptKind>,
    ) -> TxInputContext<'static> {
        TxInputContext {
            previous_output: outpoint(n),
            script_sig: Cow::Owned(script_sig),
            witness: witness.into_iter().map(Cow::Owned).collect(),
            prevout,
        }
    }

    #[test]
    fn scan_points_match_shared_bip352_receive_vectors() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../tests/fixtures/bip352-server-scan-points.json"
        ))
        .unwrap();
        let cases = fixture["cases"].as_array().unwrap();
        assert_eq!(cases.len(), 27);
        for case in cases {
            let inputs: Vec<_> = case["inputs"]
                .as_array()
                .unwrap()
                .iter()
                .map(|input| {
                    let mut txid = hex::decode(input["txid"].as_str().unwrap()).unwrap();
                    txid.reverse();
                    let witness_bytes =
                        hex::decode(input["txinwitness"].as_str().unwrap()).unwrap();
                    let witness = if witness_bytes.is_empty() {
                        bitcoin::Witness::default()
                    } else {
                        bitcoin::consensus::deserialize::<bitcoin::Witness>(&witness_bytes).unwrap()
                    };
                    TxInputContext {
                        previous_output: OutPoint {
                            txid: Txid::from_byte_array(<[u8; 32]>::try_from(txid).unwrap()),
                            vout: input["vout"].as_u64().unwrap().try_into().unwrap(),
                        },
                        script_sig: Cow::Owned(
                            hex::decode(input["scriptSig"].as_str().unwrap()).unwrap(),
                        ),
                        witness: witness
                            .iter()
                            .map(|item| Cow::Owned(item.to_vec()))
                            .collect(),
                        prevout: Some(classify_script(
                            &hex::decode(input["prevout"]["scriptPubKey"]["hex"].as_str().unwrap())
                                .unwrap(),
                        )),
                    }
                })
                .collect();
            let expected: [u8; 33] = hex::decode(case["scanPoint"].as_str().unwrap())
                .unwrap()
                .try_into()
                .unwrap();
            assert_eq!(
                compute_tx_scan_point(&inputs).unwrap(),
                ScanPointStatus::Computed(TxTweak::from(expected)),
                "{}",
                case["name"]
            );
        }
    }

    #[test]
    fn empty_prevouts_are_ineligible() {
        assert_eq!(
            compute_tx_scan_point(&[]).unwrap(),
            ScanPointStatus::Ineligible {
                reason: ScanPointIneligibleReason::NoEligibleInputs,
            }
        );
    }

    #[test]
    fn missing_prevout_blocks_partial_computation() {
        let status = compute_tx_scan_point(&[tx_input(1, Vec::new(), Vec::new(), None)]).unwrap();
        assert_eq!(status, ScanPointStatus::MissingPrevout { missing_count: 1 });
        let status = compute_tx_scan_point(&[
            tx_input(1, Vec::new(), Vec::new(), None),
            tx_input(2, Vec::new(), Vec::new(), None),
        ])
        .unwrap();
        assert_eq!(status, ScanPointStatus::MissingPrevout { missing_count: 2 });
    }

    #[test]
    fn p2tr_prevout_with_witness_computes_scan_point() {
        let status = compute_tx_scan_point(&[tx_input(
            1,
            Vec::new(),
            vec![vec![1; 64]],
            Some(ScriptKind::P2tr {
                xonly_key: GENERATOR_XONLY,
            }),
        )])
        .unwrap();

        match status {
            ScanPointStatus::Computed(tweak) => assert_eq!(tweak.as_bytes().len(), 33),
            other => panic!("expected computed scan point, got {other:?}"),
        }
    }

    #[test]
    fn p2wpkh_prevout_computes_scan_point_from_witness_pubkey() {
        let status = compute_tx_scan_point(&[tx_input(
            2,
            Vec::new(),
            vec![vec![1; 64], GENERATOR_COMPRESSED.to_vec()],
            Some(ScriptKind::P2wpkh {
                hash160: hash160_bytes(&GENERATOR_COMPRESSED),
            }),
        )])
        .unwrap();

        assert!(matches!(status, ScanPointStatus::Computed(_)));
    }

    #[test]
    fn nested_wpkh_requires_exact_canonical_redeem_push_and_matching_hashes() {
        let pubkey_hash = hash160_bytes(&GENERATOR_COMPRESSED);
        let redeem = [vec![0, 20], pubkey_hash.to_vec()].concat();
        let script_hash = hash160_bytes(&redeem);
        let canonical = [vec![22], redeem.clone()].concat();
        let check = |script_sig: Vec<u8>, expected, pubkey: [u8; 33]| {
            p2sh_p2wpkh_input_pubkey(
                &tx_input(
                    1,
                    script_sig,
                    vec![vec![1; 64], pubkey.to_vec()],
                    Some(ScriptKind::P2sh { hash160: expected }),
                ),
                expected,
            )
        };
        assert_eq!(
            check(canonical.clone(), script_hash, GENERATOR_COMPRESSED),
            Some(GENERATOR_COMPRESSED)
        );
        for malformed in [
            [vec![0], canonical.clone()].concat(),
            [canonical.clone(), vec![0]].concat(),
            [canonical.clone(), vec![0x4c]].concat(),
            [vec![0x4c, 22], redeem.clone()].concat(),
            [vec![21], redeem.clone()].concat(),
            canonical[..22].to_vec(),
        ] {
            assert_eq!(check(malformed, script_hash, GENERATOR_COMPRESSED), None);
        }
        assert_eq!(
            check(canonical.clone(), [0; 20], GENERATOR_COMPRESSED),
            None
        );
        assert_eq!(
            check(canonical, script_hash, DOUBLE_GENERATOR_COMPRESSED),
            None
        );
    }

    #[test]
    fn segwit_version_greater_than_one_makes_transaction_ineligible() {
        let status = compute_tx_scan_point(&[tx_input(
            3,
            Vec::new(),
            Vec::new(),
            Some(ScriptKind::WitnessUnknown {
                version: 2,
                program_len: 32,
            }),
        )])
        .unwrap();

        assert_eq!(
            status,
            ScanPointStatus::Ineligible {
                reason: ScanPointIneligibleReason::WitnessVersionGreaterThanOne,
            }
        );
    }

    #[test]
    fn segwit_v2_invalidates_transaction_even_with_an_eligible_input() {
        let status = compute_tx_scan_point(&[
            tx_input(
                3,
                Vec::new(),
                vec![vec![1; 64], GENERATOR_COMPRESSED.to_vec()],
                Some(ScriptKind::P2wpkh {
                    hash160: hash160_bytes(&GENERATOR_COMPRESSED),
                }),
            ),
            tx_input(
                4,
                Vec::new(),
                Vec::new(),
                Some(ScriptKind::WitnessUnknown {
                    version: 2,
                    program_len: 32,
                }),
            ),
        ])
        .unwrap();

        assert_eq!(
            status,
            ScanPointStatus::Ineligible {
                reason: ScanPointIneligibleReason::WitnessVersionGreaterThanOne,
            }
        );
    }

    #[test]
    fn intermediate_infinity_sum_does_not_reject_a_valid_final_sum() {
        let inputs = [
            (7, GENERATOR_COMPRESSED),
            (8, NEGATED_GENERATOR_COMPRESSED),
            (9, DOUBLE_GENERATOR_COMPRESSED),
        ]
        .map(|(n, pubkey)| {
            tx_input(
                n,
                Vec::new(),
                vec![vec![1; 64], pubkey.to_vec()],
                Some(ScriptKind::P2wpkh {
                    hash160: hash160_bytes(&pubkey),
                }),
            )
        });

        assert!(matches!(
            compute_tx_scan_point(&inputs).unwrap(),
            ScanPointStatus::Computed(_)
        ));
    }

    #[test]
    fn opposite_keys_are_not_a_silent_payments_aggregate() {
        let inputs =
            [(7, GENERATOR_COMPRESSED), (8, NEGATED_GENERATOR_COMPRESSED)].map(|(n, pubkey)| {
                tx_input(
                    n,
                    Vec::new(),
                    vec![vec![1; 64], pubkey.to_vec()],
                    Some(ScriptKind::P2wpkh {
                        hash160: hash160_bytes(&pubkey),
                    }),
                )
            });
        assert_eq!(
            compute_tx_scan_point(&inputs).unwrap(),
            ScanPointStatus::Ineligible {
                reason: ScanPointIneligibleReason::NotSilentPaymentsAggregate,
            }
        );
    }

    #[test]
    fn non_eligible_input_is_skipped_not_treated_as_missing() {
        // Regression: a tx spending an eligible P2WPKH input alongside a
        // non-eligible (e.g. P2WSH) input must still produce a scan point from
        // the eligible input. Previously the non-eligible prevout was never
        // stored, read back as `None`, and wrongly reported MissingPrevout,
        // dropping the tweak for the whole transaction.
        let status = compute_tx_scan_point(&[
            tx_input(
                4,
                Vec::new(),
                vec![vec![1; 64], GENERATOR_COMPRESSED.to_vec()],
                Some(ScriptKind::P2wpkh {
                    hash160: hash160_bytes(&GENERATOR_COMPRESSED),
                }),
            ),
            tx_input(5, Vec::new(), Vec::new(), Some(ScriptKind::Other)),
        ])
        .unwrap();

        assert!(matches!(status, ScanPointStatus::Computed(_)));
    }

    #[test]
    fn nums_script_path_with_annex_is_not_bip352_eligible() {
        let mut control_block = vec![0xc0];
        control_block.extend_from_slice(&TAPROOT_NUMS_H_XONLY);
        let status = compute_tx_scan_point(&[tx_input(
            6,
            Vec::new(),
            vec![vec![0x51], control_block, vec![0x50, 1, 2]],
            Some(ScriptKind::P2tr {
                xonly_key: GENERATOR_XONLY,
            }),
        )])
        .unwrap();

        assert_eq!(
            status,
            ScanPointStatus::Ineligible {
                reason: ScanPointIneligibleReason::NoEligibleInputs,
            }
        );
    }

    #[test]
    fn classifies_taproot_key_and_script_path_witnesses() {
        assert!(!is_p2tr_script_path_spend_parts(1, Some(&[1u8; 64])));
        assert!(!is_p2tr_script_path_spend_parts(2, Some(&[0x50, 1, 2])));
        assert!(is_p2tr_script_path_spend_parts(2, Some(&[0xc0; 33])));
        assert!(is_p2tr_script_path_spend_parts(3, Some(&[0x50, 1, 2])));
    }
    #[test]
    fn prepared_inputs_do_not_retain_large_nums_witnesses() {
        let mut input = bitcoin::TxIn {
            previous_output: OutPoint {
                txid: bitcoin::Txid::from_byte_array([1; 32]),
                vout: 0,
            },
            ..Default::default()
        };
        let mut control_block = vec![0xc0];
        control_block.extend_from_slice(&TAPROOT_NUMS_H_XONLY);
        input.witness.push(vec![0x51; 1024 * 1024]);
        input.witness.push(control_block);
        let eligible = bitcoin::TxIn {
            previous_output: OutPoint {
                txid: bitcoin::Txid::from_byte_array([2; 32]),
                vout: 0,
            },
            witness: bitcoin::Witness::from_slice(&[&[1; 64]]),
            ..Default::default()
        };
        let tx = bitcoin::Transaction {
            version: bitcoin::transaction::Version::TWO,
            lock_time: bitcoin::absolute::LockTime::ZERO,
            input: vec![input, eligible],
            output: vec![],
        };
        let kinds = [ScriptKind::P2tr {
            xonly_key: GENERATOR_XONLY,
        }; 2];
        let prepared = PreparedScanInputs::from_transaction(&tx, kinds);
        assert_eq!(prepared.input_count(), 2);
        assert!(prepared.heap_bytes().unwrap() <= 128);
        let expected = compute_tx_scan_point(&[
            TxInputContext::borrowed(&tx.input[0], Some(kinds[0])),
            TxInputContext::borrowed(&tx.input[1], Some(kinds[1])),
        ])
        .unwrap();
        drop(tx);
        assert!(matches!(expected, ScanPointStatus::Computed(_)));
        assert_eq!(prepared.compute().unwrap(), expected);
    }
}
