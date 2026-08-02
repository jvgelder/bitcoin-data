use super::*;
use crate::{
    mempool::tweaks::{PreparedTweak, TweakBatch, TweakOutcome},
    mempool::{MempoolConfig, MempoolRead, MempoolSource, TemplateEntry},
};
use async_trait::async_trait;
use bitcoin::hashes::Hash;
use btc_data_core::types::TxTweak;
use serde_json::Value;
use std::collections::BTreeMap;
fn fixture() -> Value {
    serde_json::from_str(include_str!("../../../tests/fixtures/mempool-packed.json")).unwrap()
}
struct Source {
    sequence: u64,
    present: bool,
}
#[async_trait]
impl MempoolSource for Source {
    async fn read(&self) -> anyhow::Result<MempoolRead> {
        let f = fixture();
        let tx = bitcoin::Transaction {
            version: bitcoin::transaction::Version::TWO,
            lock_time: bitcoin::absolute::LockTime::ZERO,
            input: vec![
                bitcoin::TxIn {
                    previous_output: bitcoin::OutPoint {
                        txid: bitcoin::Txid::from_byte_array([9; 32]),
                        vout: 1,
                    },
                    ..Default::default()
                },
                bitcoin::TxIn {
                    previous_output: bitcoin::OutPoint {
                        txid: bitcoin::Txid::from_byte_array([10; 32]),
                        vout: 0,
                    },
                    ..Default::default()
                },
            ],
            output: vec![bitcoin::TxOut {
                value: bitcoin::Amount::from_sat(1000),
                script_pubkey: bitcoin::ScriptBuf::new(),
            }],
        };
        let id = tx.compute_txid();
        let entry = TemplateEntry::from_raw(id, &bitcoin::consensus::serialize(&tx))?;
        Ok(MempoolRead {
            network: "regtest".into(),
            tip_height: 1,
            tip_hash: f["rpcTipHash"].as_str().unwrap().into(),
            sequence: self.sequence,
            order: if self.present { vec![id] } else { vec![] },
            entries: if self.present {
                BTreeMap::from([(id, entry)])
            } else {
                BTreeMap::new()
            },
        })
    }
    async fn prepare_tweaks(
        &self,
        read: &Arc<MempoolRead>,
    ) -> anyhow::Result<Option<Arc<TweakBatch>>> {
        let f = fixture();
        let g = &f["groups"][0];
        let entry = PreparedTweak {
            wtxid: read
                .entries
                .values()
                .next()
                .map(|entry| entry.wtxid.to_string())
                .unwrap_or_default(),
            outcome: TweakOutcome::Computed(TxTweak::from(
                <[u8; 33]>::try_from(hex::decode(g["scanPoint"].as_str().unwrap()).unwrap())
                    .unwrap(),
            )),
            outputs: vec![crate::model::MempoolOutput {
                vout: 0,
                value_sat: g["outputs"][0]["valueSat"].as_u64().unwrap(),
                fingerprint: hex::decode(g["outputs"][0]["fingerprint"].as_str().unwrap())
                    .unwrap()
                    .try_into()
                    .unwrap(),
            }],
        };
        Ok(Some(Arc::new(TweakBatch {
            tip_hash: read.tip_hash.clone(),
            mempool_sequence: read.sequence,
            entries: if self.present {
                BTreeMap::from([(read.order[0].to_string(), entry)])
            } else {
                BTreeMap::new()
            },
        })))
    }
}
async fn get(service: &MempoolService) -> (u16, Vec<u32>, Vec<u8>) {
    service.refresh().await.unwrap();
    decode(&service.template_snapshot().await.unwrap().0)
}
fn decode(bytes: &[u8]) -> (u16, Vec<u32>, Vec<u8>) {
    let message =
        btc_data_archive::encoding::shared::read_packed(bytes, 4 * 1024 * 1024, "template")
            .unwrap();
    let block = message
        .get_root::<crate::light_capnp::mempool_light_block::Reader>()
        .unwrap();
    let count = block.get_spent_tid_count();
    let mut stream = if count == 0 {
        Vec::new()
    } else {
        u32::from(count).to_le_bytes().to_vec()
    };
    stream.extend_from_slice(block.get_spent_tids().unwrap());
    let mut ids = Vec::new();
    btc_data_archive::elias_delta::visit_spent_tids(&stream, 50_000, |tid| {
        ids.push(tid);
        Ok(())
    })
    .unwrap();
    (
        block.get_output_count(),
        ids,
        block.get_amounts().unwrap().to_vec(),
    )
}
#[tokio::test]
async fn refresh_replaces_the_full_cached_template() {
    let first = MempoolService::new(
        MempoolConfig::default(),
        Arc::new(Source {
            sequence: 1,
            present: true,
        }),
    )
    .unwrap();
    let present = get(&first).await;
    assert_eq!(present.0, 1);
    assert_eq!(present.2, 1000u64.to_le_bytes());
    let absent = MempoolService::new(
        MempoolConfig::default(),
        Arc::new(Source {
            sequence: 2,
            present: false,
        }),
    )
    .unwrap();
    assert_eq!(get(&absent).await.0, 0);
    let restored = MempoolService::new(
        MempoolConfig::default(),
        Arc::new(Source {
            sequence: 3,
            present: true,
        }),
    )
    .unwrap();
    assert_eq!(get(&restored).await, present);
}
#[tokio::test]
async fn http_query_validation() {
    use tower::ServiceExt;
    let service = Arc::new(
        MempoolService::new(
            MempoolConfig::default(),
            Arc::new(Source {
                sequence: 1,
                present: true,
            }),
        )
        .unwrap(),
    );
    let route = router(service.clone());
    for path in [
        "/mempool/template?depth=0",
        "/mempool/template?depth=2",
        "/mempool/template?cursor=bad",
        "/mempool/template?wallet=x",
    ] {
        let r = route
            .clone()
            .oneshot(
                axum::http::Request::builder()
                    .uri(path)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::BAD_REQUEST);
    }
}
#[tokio::test]
async fn failed_first_refresh_keeps_cache_unavailable() {
    struct Bad;
    #[async_trait]
    impl MempoolSource for Bad {
        async fn read(&self) -> anyhow::Result<MempoolRead> {
            anyhow::bail!("RPC unavailable")
        }
    }
    let service = MempoolService::new(MempoolConfig::default(), Arc::new(Bad)).unwrap();
    assert!(service.refresh().await.is_err());
    assert!(service.template_snapshot().await.is_err());
}

#[tokio::test]
async fn multiple_requests_reuse_one_refresh_and_failed_refresh_keeps_cached_snapshot() {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    struct CountingSource {
        reads: AtomicUsize,
        fail: AtomicBool,
    }
    #[async_trait]
    impl MempoolSource for CountingSource {
        async fn read(&self) -> anyhow::Result<MempoolRead> {
            self.reads.fetch_add(1, Ordering::Relaxed);
            if self.fail.load(Ordering::Relaxed) {
                anyhow::bail!("simulated RPC failure");
            }
            Source {
                sequence: 1,
                present: true,
            }
            .read()
            .await
        }
        async fn prepare_tweaks(
            &self,
            read: &Arc<MempoolRead>,
        ) -> anyhow::Result<Option<Arc<TweakBatch>>> {
            Source {
                sequence: 1,
                present: true,
            }
            .prepare_tweaks(read)
            .await
        }
    }

    let source = Arc::new(CountingSource {
        reads: AtomicUsize::new(0),
        fail: AtomicBool::new(false),
    });
    let service = MempoolService::new(MempoolConfig::default(), source.clone()).unwrap();
    assert!(service.template_snapshot().await.is_err());
    service.refresh().await.unwrap();
    let (first, _) = service.template_snapshot().await.unwrap();
    let (second, _) = service.template_snapshot().await.unwrap();
    assert!(Arc::ptr_eq(&first, &second));
    assert_eq!(source.reads.load(Ordering::Relaxed), 1);

    source.fail.store(true, Ordering::Relaxed);
    assert!(service.refresh().await.is_err());
    let (after_failure, _) = service.template_snapshot().await.unwrap();
    assert!(Arc::ptr_eq(&first, &after_failure));
    assert_eq!(source.reads.load(Ordering::Relaxed), 2);
}

struct FakePendingLookup {
    fail: std::sync::atomic::AtomicBool,
    requested: std::sync::Mutex<Vec<bitcoin::OutPoint>>,
    revision: std::sync::atomic::AtomicU64,
}
#[async_trait]
impl crate::mempool::PendingSpendLookup for FakePendingLookup {
    async fn lookup(
        &self,
        inputs: Vec<bitcoin::OutPoint>,
        tip_height: u64,
        tip_hash: bitcoin::BlockHash,
    ) -> anyhow::Result<crate::mempool::PendingSpendSnapshot> {
        if self.fail.load(std::sync::atomic::Ordering::Relaxed) {
            anyhow::bail!("lookup unavailable")
        }
        *btc_data_core::sync::lock_unpoisoned(&self.requested) = inputs.clone();
        Ok(crate::mempool::PendingSpendSnapshot {
            tip: Some((tip_height, tip_hash)),
            revision: self.revision(),
            spends: inputs
                .into_iter()
                .filter(|point| point.txid.as_byte_array() == &[9; 32])
                .map(|point| (point, 71))
                .collect(),
        })
    }
    fn revision(&self) -> u64 {
        self.revision.load(std::sync::atomic::Ordering::Relaxed)
    }
}

#[tokio::test]
async fn pending_spent_ids_are_derived_from_indexed_inputs() {
    let lookup = Arc::new(FakePendingLookup {
        fail: std::sync::atomic::AtomicBool::new(false),
        requested: std::sync::Mutex::new(Vec::new()),
        revision: std::sync::atomic::AtomicU64::new(0),
    });
    let source = Arc::new(Source {
        sequence: 1,
        present: true,
    });
    let service = MempoolService::new(MempoolConfig::default(), source)
        .unwrap()
        .with_pending_spend_lookup(lookup.clone());
    let snapshot = get(&service).await;
    assert_eq!(snapshot.1, vec![71]);
    // Both confirmed and unconfirmed-parent inputs are submitted without
    // confirmation-status filtering. Only the indexed outpoint returns an ID.
    {
        let requested = btc_data_core::sync::lock_unpoisoned(&lookup.requested);
        assert_eq!(requested.len(), 2);
        assert!(requested
            .iter()
            .any(|point| point.txid.as_byte_array() == &[9; 32]));
        assert!(requested
            .iter()
            .any(|point| point.txid.as_byte_array() == &[10; 32]));
    }
    lookup
        .fail
        .store(true, std::sync::atomic::Ordering::Relaxed);
    assert!(service.refresh().await.is_err());
    // A failed refresh must not partially replace the previously valid cache.
    assert_eq!(
        decode(&service.template_snapshot().await.unwrap().0).1,
        vec![71]
    );
    lookup
        .revision
        .fetch_add(2, std::sync::atomic::Ordering::Relaxed);
    assert!(
        service.template_snapshot().await.is_err(),
        "reorg must invalidate cached pending tIDs"
    );
}
