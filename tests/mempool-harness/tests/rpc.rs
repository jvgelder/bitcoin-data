use axum::{
    body::Body, extract::State, http::HeaderMap, response::Response, routing::post, Json, Router,
};
use bitcoindata_mempool_checks::{
    mempool::rpc::RpcMempoolSource,
    mempool::{MempoolConfig, MempoolService, MempoolSource},
    rpc_client::BitcoinRpc,
};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

fn id(n: u64) -> String {
    format!("{n:064x}")
}
fn tweak_transaction() -> bitcoin::Transaction {
    use bitcoin::{
        absolute::LockTime, hashes::Hash, transaction::Version, Amount, OutPoint, ScriptBuf,
        Sequence, TxIn, TxOut, Txid, Witness,
    };
    let mut script = vec![0x51, 0x20];
    script.extend(
        hex::decode("79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798").unwrap(),
    );
    bitcoin::Transaction {
        version: Version::TWO,
        lock_time: LockTime::ZERO,
        input: vec![TxIn {
            previous_output: OutPoint {
                txid: Txid::from_byte_array([9; 32]),
                vout: 0,
            },
            script_sig: ScriptBuf::new(),
            sequence: Sequence::MAX,
            witness: Witness::from_slice(&[vec![1u8; 64]]),
        }],
        output: vec![TxOut {
            value: Amount::from_sat(1000),
            script_pubkey: ScriptBuf::from_bytes(script),
        }],
    }
}
struct MockState {
    mode: &'static str,
    requests: Mutex<Vec<Value>>,
    batch_sizes: Mutex<Vec<usize>>,
}
struct MockServer {
    url: String,
    state: Arc<MockState>,
    task: tokio::task::JoinHandle<()>,
}
impl Drop for MockServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}
async fn rpc(
    State(state): State<Arc<MockState>>,
    headers: HeaderMap,
    Json(request): Json<Value>,
) -> Response {
    assert_eq!(headers["authorization"], "Basic dGVzdDp0ZXN0");
    let response = match request {
        Value::Array(requests) => {
            state.batch_sizes.lock().unwrap().push(requests.len());
            let mut replies: Vec<_> = requests
                .into_iter()
                .map(|request| rpc_reply(&state, request))
                .collect();
            replies.reverse();
            if state.mode == "duplicate_batch_id" && replies.len() > 1 {
                replies[1]["id"] = replies[0]["id"].clone();
            }
            if state.mode == "missing_batch_id" {
                replies.pop();
            }
            Value::Array(replies)
        }
        request => rpc_reply(&state, request),
    };
    axum::response::IntoResponse::into_response(Json(response))
}
fn rpc_reply(state: &MockState, request: Value) -> Value {
    let step = {
        let mut requests = state.requests.lock().unwrap();
        requests.push(request.clone());
        requests.len()
    };
    if state.mode == "transient_tweak_validation" && step == 6 {
        assert_eq!(request["method"], "getblockchaininfo");
        return json!({"jsonrpc":"2.0", "id":request["id"],
            "error":{"code":-28,"message":"temporarily unavailable"}, "result":null});
    }
    let mut tx = tweak_transaction();
    if matches!(
        state.mode,
        "two_inputs" | "duplicate_batch_id" | "missing_batch_id"
    ) {
        let mut input = tx.input[0].clone();
        input.previous_output.vout = 1;
        tx.input.push(input);
    }
    let result = match request["method"].as_str().unwrap() {
        "noop" => Value::Null,
        "echo" => request["params"].clone(),
        "getblockchaininfo" => {
            json!({"chain": if state.mode == "network" {"main"} else {"regtest"}, "blocks":42,
            "bestblockhash": if (state.mode == "tip" && step >= 3) || (state.mode == "late_tip" && step >= 5) || (state.mode == "lagging_tip_moved" && step >= 6) {id(1000)} else {id(999)}})
        }
        "getblocktemplate" => {
            assert_eq!(request["params"], json!([{"rules":["segwit"]}]));
            if state.mode == "changed_witness" && step > 3 {
                tx.input[0].witness = bitcoin::Witness::from_slice(&[vec![2u8; 64]]);
            }
            let mut raw = hex::encode(bitcoin::consensus::serialize(&tx));
            if state.mode == "invalid_tx" {
                raw = "00".into();
            }
            json!({"previousblockhash": if state.mode == "wrong_tip" {id(998)} else {id(999)}, "height":43,
                "transactions": if state.mode == "empty" || (state.mode == "changed_membership" && step > 3) {vec![]} else {vec![json!({"txid":tx.compute_txid().to_string(),"data":raw})]} })
        }
        "getblockhash" => {
            assert_eq!(request["params"], json!([36]));
            json!(id(if state.mode == "lagging_fork" {
                997
            } else {
                998
            }))
        }
        "gettxout" => {
            assert_eq!(request["params"][2], false);
            if state.mode == "missing_prevout" {
                Value::Null
            } else {
                json!({"bestblock": if state.mode == "prevout_tip" {id(998)} else {id(999)}, "confirmations":1,
                "scriptPubKey":{"hex":hex::encode(tx.output[0].script_pubkey.as_bytes())}})
            }
        }
        _ => panic!("unexpected RPC method: {}", request["method"]),
    };
    json!({"jsonrpc":"2.0", "id": if state.mode == "id" {json!(0)} else {request["id"].clone()}, "error":null,"result":result})
}
async fn mock(mode: &'static str) -> MockServer {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let state = Arc::new(MockState {
        mode,
        requests: Mutex::new(Vec::new()),
        batch_sizes: Mutex::new(Vec::new()),
    });
    let app = Router::new()
        .route("/", post(rpc))
        .with_state(state.clone());
    let task = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    MockServer {
        url: format!("http://{address}"),
        state,
        task,
    }
}
#[tokio::test]
async fn template_read_uses_core_ordered_transactions_not_mempool_ranking() {
    let server = mock("stable").await;
    let source =
        RpcMempoolSource::new(BitcoinRpc::new(&server.url, "test", "test"), "regtest").unwrap();
    let read = source.read().await.unwrap();
    assert_eq!(read.tip_height, 42);
    assert_eq!(read.order, vec![tweak_transaction().compute_txid()]);
    assert_eq!(
        bitcoin::consensus::serialize(read.entries[&read.order[0]].transaction()),
        bitcoin::consensus::serialize(&tweak_transaction())
    );
    let requests = server.state.requests.lock().unwrap();
    assert_eq!(
        requests
            .iter()
            .map(|r| r["method"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec!["getblockchaininfo", "getblocktemplate", "getblockchaininfo"]
    );
}
#[tokio::test]
async fn rejects_invalid_templates_tip_races_and_wrong_network() {
    for mode in ["tip", "wrong_tip", "invalid_tx", "network"] {
        let server = mock(mode).await;
        let source =
            RpcMempoolSource::new(BitcoinRpc::new(&server.url, "test", "test"), "regtest").unwrap();
        assert!(source.read().await.is_err(), "{mode}");
    }
    assert!(RpcMempoolSource::new(BitcoinRpc::new("http://localhost", "", ""), "unknown").is_err());
}
#[tokio::test]
async fn serves_cached_template_and_rejects_depth_query() {
    use http_body_util::BodyExt;
    use tower::ServiceExt;
    let server = mock("stable").await;
    let source = Arc::new(
        RpcMempoolSource::new(BitcoinRpc::new(&server.url, "test", "test"), "regtest").unwrap(),
    );
    let service = Arc::new(MempoolService::new(MempoolConfig::default(), source).unwrap());
    let app = bitcoindata_mempool_checks::mempool::templates::router(service.clone());
    service.refresh().await.unwrap();
    let rpc_count = server.state.requests.lock().unwrap().len();
    for _ in 0..2 {
        let response = app
            .clone()
            .oneshot(
                axum::http::Request::builder()
                    .uri("/mempool/template")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), axum::http::StatusCode::OK);
        assert_eq!(
            response.headers()["content-type"],
            "application/octet-stream"
        );
        let body = response.into_body().collect().await.unwrap().to_bytes();
        let message =
            btc_data_archive::encoding::shared::read_packed(&body, 4 * 1024 * 1024, "template")
                .unwrap();
        let block = message
            .get_root::<bitcoindata_mempool_checks::light_capnp::mempool_light_block::Reader>()
            .unwrap();
        assert_eq!(block.get_output_count(), 1);
        assert_eq!(block.get_amounts().unwrap(), 1000u64.to_le_bytes());
    }
    assert_eq!(rpc_count, server.state.requests.lock().unwrap().len());
    let response = app
        .oneshot(
            axum::http::Request::builder()
                .uri("/mempool/template?depth=2")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), axum::http::StatusCode::BAD_REQUEST);
}
#[tokio::test]
async fn rejects_missing_or_mismatched_confirmed_prevouts() {
    for mode in ["missing_prevout", "prevout_tip"] {
        let server = mock(mode).await;
        let source = Arc::new(
            RpcMempoolSource::new(BitcoinRpc::new(&server.url, "test", "test"), "regtest").unwrap(),
        );
        let service = MempoolService::new(MempoolConfig::default(), source).unwrap();
        assert!(service.refresh().await.is_err(), "{mode}");
    }
}
#[tokio::test]
async fn rejects_bad_rpc_response_id() {
    let server = mock("id").await;
    assert!(BitcoinRpc::new(&server.url, "test", "test")
        .call_limited::<Value>("noop", json!([]), 1024)
        .await
        .is_err());
}

#[tokio::test]
async fn accepts_template_churn_but_rejects_tip_change() {
    for mode in ["changed_witness", "changed_membership", "late_tip"] {
        let server = mock(mode).await;
        let source =
            RpcMempoolSource::new(BitcoinRpc::new(&server.url, "test", "test"), "regtest").unwrap();
        let read = source.read().await.unwrap();
        assert_eq!(
            source.prepare_tweaks(&Arc::new(read)).await.is_ok(),
            mode != "late_tip",
            "{mode}"
        );
        let requests = server.state.requests.lock().unwrap();
        assert_eq!(
            requests
                .iter()
                .filter(|r| r["method"] == "getblocktemplate")
                .count(),
            1
        );
        assert_eq!(
            requests
                .iter()
                .filter(|r| r["method"] == "getblockchaininfo")
                .count(),
            3
        );
    }
}

#[tokio::test]
async fn confirmed_prevouts_are_batched_and_response_ids_are_checked() {
    for mode in ["two_inputs", "duplicate_batch_id", "missing_batch_id"] {
        let server = mock(mode).await;
        let source =
            RpcMempoolSource::new(BitcoinRpc::new(&server.url, "test", "test"), "regtest").unwrap();
        let read = source.read().await.unwrap();
        let result = source.prepare_tweaks(&Arc::new(read)).await;
        assert_eq!(result.is_ok(), mode == "two_inputs", "{mode}");
        assert_eq!(*server.state.batch_sizes.lock().unwrap(), vec![2]);
    }
    let server = mock("stable").await;
    let rpc = BitcoinRpc::new(&server.url, "test", "test");
    let params = vec![json!([1]), json!([2])];
    assert_eq!(
        rpc.call_batch_limited::<Value>("echo", params.clone(), 4096)
            .await
            .unwrap(),
        params
    );
    assert!(rpc
        .call_batch_limited::<Value>("echo", params, 1)
        .await
        .is_err());
    assert_eq!(
        rpc.call_limited::<Value>("noop", json!([]), 1024)
            .await
            .unwrap(),
        Value::Null
    );
}

#[tokio::test]
async fn lagging_index_requires_canonical_ancestor_and_stable_tip() {
    for mode in ["stable", "lagging_fork", "lagging_tip_moved"] {
        let server = mock(mode).await;
        let source =
            RpcMempoolSource::new(BitcoinRpc::new(&server.url, "test", "test"), "regtest").unwrap();
        let read = Arc::new(source.read().await.unwrap());
        let result = source
            .check_indexed_ancestor(&read, 36, id(998).parse().unwrap())
            .await;
        assert_eq!(result.is_ok(), mode != "lagging_fork", "{mode}");
        if result.is_ok() {
            assert_eq!(
                source.prepare_tweaks(&read).await.is_ok(),
                mode == "stable",
                "{mode}"
            );
        }
        let requests = server.state.requests.lock().unwrap();
        assert_eq!(
            requests
                .iter()
                .filter(|r| r["method"] == "getblocktemplate")
                .count(),
            1
        );
        assert_eq!(
            requests
                .iter()
                .filter(|r| r["method"] == "getblockhash")
                .count(),
            1
        );
    }
}

#[tokio::test]
async fn refresh_reuses_only_unchanged_transaction_scan_data() {
    for (mode, expected_prevouts) in [
        ("stable", 1),
        ("changed_witness", 2),
        ("changed_membership", 1),
    ] {
        let server = mock(mode).await;
        let source = Arc::new(
            RpcMempoolSource::new(BitcoinRpc::new(&server.url, "test", "test"), "regtest").unwrap(),
        );
        let service = MempoolService::new(MempoolConfig::default(), source).unwrap();
        service.refresh().await.unwrap();
        service.refresh().await.unwrap();
        let requests = server.state.requests.lock().unwrap();
        assert_eq!(
            requests
                .iter()
                .filter(|r| r["method"] == "gettxout")
                .count(),
            expected_prevouts,
            "{mode}"
        );
        assert_eq!(
            requests
                .iter()
                .filter(|r| r["method"] == "getblocktemplate")
                .count(),
            2
        );
    }
}

#[tokio::test]
async fn failed_same_tip_tweak_validation_keeps_the_previous_scan_cache() {
    let server = mock("transient_tweak_validation").await;
    let source =
        RpcMempoolSource::new(BitcoinRpc::new(&server.url, "test", "test"), "regtest").unwrap();
    let read = Arc::new(source.read().await.unwrap());
    source.prepare_tweaks(&read).await.unwrap().unwrap();
    assert!(source.prepare_tweaks(&read).await.is_err());
    source.prepare_tweaks(&read).await.unwrap().unwrap();
    let requests = server.state.requests.lock().unwrap();
    assert_eq!(
        requests
            .iter()
            .filter(|r| r["method"] == "gettxout")
            .count(),
        1
    );
}
