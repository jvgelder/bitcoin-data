use super::*;

async fn prepare_for_test(
    read: &MempoolRead,
    source: &dyn TweakSource,
) -> anyhow::Result<Arc<TweakBatch>> {
    let permit = Arc::new(tokio::sync::Semaphore::new(1)).try_acquire_owned()?;
    prepare_mempool_tweaks(&Arc::new(read.clone()), source, permit, None).await
}

use bitcoin::hashes::Hash;
use std::borrow::Cow;
// sha2 is an independent reference implementation for these digests.
use crate::mempool::TemplateEntry;
use bitcoin::{
    absolute::LockTime, consensus::serialize, transaction::Version, Amount, ScriptBuf, Sequence,
    Transaction, TxIn, TxOut, Txid, Witness,
};
use sha2::{Digest, Sha256};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

fn taproot() -> ScriptBuf {
    let mut bytes = vec![0x51, 0x20];
    bytes.extend(
        hex::decode("79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798").unwrap(),
    );
    ScriptBuf::from_bytes(bytes)
}
fn outpoint(n: u8) -> OutPoint {
    OutPoint {
        txid: Txid::from_byte_array([n; 32]),
        vout: 0,
    }
}
fn transaction(inputs: Vec<OutPoint>) -> Transaction {
    Transaction {
        version: Version::TWO,
        lock_time: LockTime::ZERO,
        input: inputs
            .into_iter()
            .map(|previous_output| TxIn {
                previous_output,
                script_sig: ScriptBuf::new(),
                sequence: Sequence::MAX,
                witness: Witness::from_slice(&[vec![1u8; 64]]),
            })
            .collect(),
        output: vec![TxOut {
            value: Amount::from_sat(1000),
            script_pubkey: taproot(),
        }],
    }
}
fn metadata(txs: &[Transaction]) -> MempoolRead {
    MempoolRead {
        network: "regtest".into(),
        tip_height: 1,
        tip_hash: "ab".repeat(32),
        sequence: 1,
        order: txs.iter().map(Transaction::compute_txid).collect(),
        entries: txs
            .iter()
            .map(|tx| {
                (
                    tx.compute_txid(),
                    TemplateEntry::from_raw(tx.compute_txid(), &serialize(tx)).unwrap(),
                )
            })
            .collect(),
    }
}
struct Fake {
    scripts: BTreeMap<OutPoint, Vec<u8>>,
    prevout_calls: AtomicUsize,
    prevout_batches: AtomicUsize,
    invalid: AtomicBool,
}
impl Fake {
    fn new(_txs: &[Transaction], confirmed: &[OutPoint]) -> Self {
        Self {
            scripts: confirmed
                .iter()
                .map(|p| (*p, taproot().into_bytes()))
                .collect(),
            prevout_calls: AtomicUsize::new(0),
            prevout_batches: AtomicUsize::new(0),
            invalid: AtomicBool::new(false),
        }
    }
}
#[async_trait]
impl TweakSource for Fake {
    async fn confirmed_scripts(
        &self,
        points: &[OutPoint],
        _: &MempoolRead,
    ) -> anyhow::Result<Vec<Vec<u8>>> {
        assert!(points.len() <= PREVOUT_BATCH_SIZE);
        self.prevout_batches.fetch_add(1, Ordering::SeqCst);
        self.prevout_calls.fetch_add(points.len(), Ordering::SeqCst);
        points
            .iter()
            .map(|p| {
                self.scripts
                    .get(p)
                    .cloned()
                    .context("confirmed prevout missing")
            })
            .collect()
    }
    async fn validate(&self, _: &MempoolRead) -> anyhow::Result<()> {
        ensure!(!self.invalid.load(Ordering::SeqCst), "snapshot changed");
        Ok(())
    }
}

#[tokio::test]
async fn confirmed_and_unconfirmed_prevouts_use_the_indexer_scan_point() {
    let parent = transaction(vec![outpoint(1)]);
    let child = transaction(vec![
        OutPoint {
            txid: parent.compute_txid(),
            vout: 0,
        },
        outpoint(2),
    ]);
    let txs = vec![parent, child.clone()];
    let read = metadata(&txs);
    let source = Fake::new(&txs, &[outpoint(1), outpoint(2)]);
    let result = prepare_for_test(&read, &source).await.unwrap();
    assert_eq!(source.prevout_calls.load(Ordering::SeqCst), 2);
    // Independent full preimage: batch prefixes must retain each transaction's
    // compressed scan point order and must not accumulate previous output keys.
    let tag = Sha256::digest(b"bitcoindata/mempool-output/v1");
    for tx in &txs {
        let entry = &result.entries[&tx.compute_txid().to_string()];
        let TweakOutcome::Computed(point) = &entry.outcome else {
            panic!("expected scan point")
        };
        for output in &entry.outputs {
            let preimage = [
                tag.as_slice(),
                tag.as_slice(),
                point.as_bytes(),
                &tx.output[output.vout as usize].script_pubkey.as_bytes()[2..],
            ]
            .concat();
            assert_eq!(
                output.fingerprint,
                <[u8; 16]>::try_from(&Sha256::digest(preimage)[..16]).unwrap()
            );
        }
    }
    let inputs = child
        .input
        .iter()
        .map(|input| TxInputContext {
            previous_output: input.previous_output,
            script_sig: Cow::Borrowed(input.script_sig.as_bytes()),
            witness: input.witness.iter().map(Cow::Borrowed).collect(),
            prevout: Some(classify_script(taproot().as_bytes())),
        })
        .collect::<Vec<_>>();
    let ScanPointStatus::Computed(expected) = compute_tx_scan_point(&inputs).unwrap() else {
        panic!("expected point")
    };
    assert_eq!(
        result.entries[&child.compute_txid().to_string()].outcome,
        TweakOutcome::Computed(expected)
    );
}

#[tokio::test]
async fn cached_tweaks_require_matching_witness_and_tip_and_still_validate() {
    let tx = transaction(vec![outpoint(1)]);
    let mut read = metadata(std::slice::from_ref(&tx));
    let source = Fake::new(std::slice::from_ref(&tx), &[outpoint(1)]);
    let first = prepare_for_test(&read, &source).await.unwrap();
    assert_eq!(source.prevout_calls.load(Ordering::SeqCst), 1);
    read.sequence += 1;
    let workers = Arc::new(tokio::sync::Semaphore::new(1));
    let second = prepare_mempool_tweaks(
        &Arc::new(read.clone()),
        &source,
        workers.clone().try_acquire_owned().unwrap(),
        Some(first.clone()),
    )
    .await
    .unwrap();
    assert_eq!(first.entries, second.entries);
    assert_eq!(second.mempool_sequence, read.sequence);
    assert_eq!(source.prevout_calls.load(Ordering::SeqCst), 1);
    source.invalid.store(true, Ordering::SeqCst);
    assert!(prepare_mempool_tweaks(
        &Arc::new(read.clone()),
        &source,
        workers.clone().try_acquire_owned().unwrap(),
        Some(second.clone())
    )
    .await
    .is_err());
    source.invalid.store(false, Ordering::SeqCst);
    read.tip_hash = "cd".repeat(32);
    let third = prepare_mempool_tweaks(
        &Arc::new(read.clone()),
        &source,
        workers.try_acquire_owned().unwrap(),
        Some(second),
    )
    .await
    .unwrap();
    assert_eq!(third.tip_hash, read.tip_hash);
    assert_eq!(source.prevout_calls.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn missing_prevouts_and_snapshot_races_fail_without_returning_a_batch() {
    let tx = transaction(vec![outpoint(1), outpoint(2)]);
    let read = metadata(std::slice::from_ref(&tx));
    let source = Fake::new(std::slice::from_ref(&tx), &[outpoint(1)]);
    assert!(prepare_for_test(&read, &source)
        .await
        .unwrap_err()
        .to_string()
        .contains("prevout missing"));
    let source = Fake::new(&[tx], &[outpoint(1), outpoint(2)]);
    source.invalid.store(true, Ordering::SeqCst);
    assert!(prepare_for_test(&read, &source).await.is_err());
    source.invalid.store(false, Ordering::SeqCst);
    assert!(prepare_for_test(&read, &source).await.is_ok());
}

#[tokio::test]
async fn rejects_identity_and_parent_index_mismatches() {
    let parent = transaction(vec![outpoint(1)]);
    let child = transaction(vec![OutPoint {
        txid: parent.compute_txid(),
        vout: 1,
    }]);
    let txs = vec![parent, child];
    let read = metadata(&txs);
    let source = Fake::new(&txs, &[outpoint(1)]);
    assert!(prepare_for_test(&read, &source)
        .await
        .unwrap_err()
        .to_string()
        .contains("vout"));
    let tx = transaction(vec![outpoint(1)]);
    let source = Fake::new(std::slice::from_ref(&tx), &[outpoint(1)]);
    let id = tx.compute_txid();
    assert!(TemplateEntry::from_raw(id, &serialize(&transaction(vec![outpoint(9)]))).is_err());
    let mut read = metadata(std::slice::from_ref(&tx));
    let entry = read.entries.remove(&id).unwrap();
    let wrong_id = Txid::from_byte_array([0; 32]);
    read.entries.insert(wrong_id, entry);
    read.order = vec![wrong_id];
    assert!(prepare_for_test(&read, &source)
        .await
        .unwrap_err()
        .to_string()
        .contains("txid"));
}

#[tokio::test]
async fn no_taproot_outputs_and_ineligible_inputs_are_explicit_distinct_results() {
    let mut tx = transaction(vec![outpoint(1)]);
    tx.output[0].script_pubkey = ScriptBuf::new();
    let source = Fake::new(std::slice::from_ref(&tx), &[]);
    let read = metadata(&[tx]);
    let result = prepare_for_test(&read, &source).await.unwrap();
    assert!(matches!(
        result.entries.values().next().unwrap().outcome,
        TweakOutcome::NoTaprootOutputs
    ));
    assert_eq!(source.prevout_calls.load(Ordering::SeqCst), 0);
    let tx = transaction(vec![outpoint(1)]);
    let mut source = Fake::new(std::slice::from_ref(&tx), &[]);
    source.scripts.insert(outpoint(1), vec![0x51]);
    let read = metadata(&[tx]);
    let result = prepare_for_test(&read, &source).await.unwrap();
    assert!(matches!(
        result.entries.values().next().unwrap().outcome,
        TweakOutcome::Ineligible(ScanPointIneligibleReason::NoEligibleInputs)
    ));
}

#[test]
fn work_and_response_limits_fail_closed() {
    let mut work = TweakPreparationWork::default();
    assert!(work.charge_bytes(MAX_WORK_BYTES + 1).is_err());
}

#[tokio::test]
async fn confirmed_prevout_work_is_split_into_bounded_batches() {
    let points = (1..=129).map(outpoint).collect::<Vec<_>>();
    let tx = transaction(points.clone());
    let read = metadata(std::slice::from_ref(&tx));
    let source = Fake::new(&[tx], &points);
    prepare_for_test(&read, &source).await.unwrap();
    assert_eq!(source.prevout_calls.load(Ordering::SeqCst), 129);
    assert_eq!(source.prevout_batches.load(Ordering::SeqCst), 2);
}
