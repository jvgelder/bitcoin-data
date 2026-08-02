//! Optional raw-block proxy. The upstream is chosen once by the operator;
//! requests contain only a block hash or height, never a node address.
use axum::{
    extract::{ConnectInfo, Path, Request, State},
    http::{header, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
    Router,
};
use bitcoin::{block::Header, consensus::deserialize, hashes::Hash, BlockHash};
use btc_data_core::archive_network::ArchiveNetwork;
use btc_data_sources::source::BlockSource;
use std::{
    net::SocketAddr,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
mod rate_limit;
use rate_limit::RateLimiter;
use tokio::sync::Semaphore;

const MAX_BLOCK_BYTES: usize = 4_000_000;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Clone)]
struct ProxyState {
    source: Arc<dyn BlockSource>,
    requests: Arc<Semaphore>,
    rate_limit: Arc<Mutex<RateLimiter>>,
}

/// Check the configured node's network before exposing any proxy routes.
pub async fn router(
    source: Arc<dyn BlockSource>,
    network: ArchiveNetwork,
) -> anyhow::Result<Router> {
    let expected = bitcoin::blockdata::constants::genesis_block(network.bitcoin_network())
        .block_hash()
        .to_byte_array();
    let actual = tokio::time::timeout(REQUEST_TIMEOUT, source.get_block_hash(0))
        .await
        .map_err(|_| anyhow::anyhow!("block proxy genesis check timed out"))?
        .map_err(|_| anyhow::anyhow!("block proxy genesis lookup failed"))?;
    anyhow::ensure!(actual == expected, "block proxy source network mismatch");
    let state = ProxyState {
        source,
        requests: Arc::new(Semaphore::new(2)),
        rate_limit: Arc::new(Mutex::new(RateLimiter::new(Instant::now()))),
    };
    Ok(Router::new()
        .route("/block/{hash}/raw", get(raw_block))
        .route("/block-height/{height}", get(block_hash))
        .route_layer(middleware::from_fn_with_state(
            state.clone(),
            limit_requests,
        ))
        .with_state(state))
}

async fn limit_requests(State(state): State<ProxyState>, request: Request, next: Next) -> Response {
    // Use the socket peer, never client-controlled forwarding headers.
    let Some(ConnectInfo(peer)) = request.extensions().get::<ConnectInfo<SocketAddr>>() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            "block proxy client identity unavailable",
        )
            .into_response();
    };
    let result = match state.rate_limit.lock() {
        Ok(mut limiter) => limiter.allow(peer.ip(), Instant::now()),
        Err(_) => {
            return (StatusCode::SERVICE_UNAVAILABLE, "block proxy unavailable").into_response()
        }
    };
    if let Err(retry_after) = result {
        return (
            StatusCode::TOO_MANY_REQUESTS,
            [(header::RETRY_AFTER, retry_after.to_string())],
            "block proxy rate limit reached",
        )
            .into_response();
    }
    if request.uri().query().is_some() {
        return (
            StatusCode::BAD_REQUEST,
            "block proxy accepts no query parameters",
        )
            .into_response();
    }
    let Ok(permit) = state.requests.try_acquire_owned() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            [(header::RETRY_AFTER, "1")],
            "block proxy busy",
        )
            .into_response();
    };
    let response = match tokio::time::timeout(REQUEST_TIMEOUT, next.run(request)).await {
        Ok(response) => response,
        Err(_) => (StatusCode::GATEWAY_TIMEOUT, "block proxy source timed out").into_response(),
    };
    crate::routes::hold_response(response, permit)
}

async fn raw_block(State(state): State<ProxyState>, Path(hash): Path<String>) -> Response {
    if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        return (StatusCode::BAD_REQUEST, "invalid block hash").into_response();
    }
    let Ok(hash) = hash.parse::<BlockHash>() else {
        return (StatusCode::BAD_REQUEST, "invalid block hash").into_response();
    };
    let Ok(bytes) = state.source.get_block_raw(hash.to_byte_array()).await else {
        return unavailable();
    };
    // Do not forward an oversized body or one whose header is not the requested block.
    if !(81..=MAX_BLOCK_BYTES).contains(&bytes.len())
        || !matches!(deserialize::<Header>(&bytes[..80]), Ok(header) if header.block_hash() == hash)
    {
        return unavailable();
    }
    (
        [
            (header::CONTENT_TYPE, "application/octet-stream"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        bytes,
    )
        .into_response()
}

async fn block_hash(State(state): State<ProxyState>, Path(height): Path<u64>) -> Response {
    match state.source.get_block_hash(height).await {
        Ok(hash) => (
            [(header::CACHE_CONTROL, "no-store")],
            BlockHash::from_byte_array(hash).to_string(),
        )
            .into_response(),
        Err(_) => unavailable(),
    }
}

fn unavailable() -> Response {
    // Never return upstream error messages: they may contain operator-only URLs.
    (StatusCode::BAD_GATEWAY, "block proxy source unavailable").into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        body::{to_bytes, Body},
        http::Request,
    };
    use bitcoin::{blockdata::constants::genesis_block, consensus::serialize, Network};
    use bytes::Bytes;
    use tower::ServiceExt;

    struct Source {
        genesis: bitcoin::Block,
    }
    #[async_trait::async_trait]
    impl BlockSource for Source {
        async fn get_block_hash(&self, height: u64) -> anyhow::Result<[u8; 32]> {
            anyhow::ensure!(height == 0, "private upstream URL");
            Ok(self.genesis.block_hash().to_byte_array())
        }
        async fn get_block_raw(&self, _: [u8; 32]) -> anyhow::Result<Bytes> {
            Ok(serialize(&self.genesis).into())
        }
        async fn get_best_height(&self) -> anyhow::Result<u64> {
            Ok(0)
        }
        fn name(&self) -> &str {
            "test source"
        }
    }

    #[tokio::test]
    async fn rejects_wrong_network_and_returns_only_requested_blocks() {
        let genesis = genesis_block(Network::Regtest);
        let hash = genesis.block_hash();
        let source = Arc::new(Source {
            genesis: genesis.clone(),
        });
        assert!(router(source.clone(), ArchiveNetwork::Mainnet)
            .await
            .is_err());
        let app = router(source, ArchiveNetwork::Regtest).await.unwrap();
        for (path, status) in [
            (format!("/block/{hash}/raw"), StatusCode::OK),
            ("/block-height/0".into(), StatusCode::OK),
            (
                format!("/block/{hash}/raw?url=http://elsewhere"),
                StatusCode::BAD_REQUEST,
            ),
            ("/block/not-a-hash/raw".into(), StatusCode::BAD_REQUEST),
            (
                format!("/block/{}/raw", BlockHash::all_zeros()),
                StatusCode::BAD_GATEWAY,
            ),
            ("/block-height/1".into(), StatusCode::BAD_GATEWAY),
            ("/rpc".into(), StatusCode::NOT_FOUND),
        ] {
            let response = app
                .clone()
                .oneshot(
                    Request::builder()
                        .uri(&path)
                        .extension(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 12345))))
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), status, "{path}");
            let body = to_bytes(response.into_body(), MAX_BLOCK_BYTES)
                .await
                .unwrap();
            if path == format!("/block/{hash}/raw") {
                assert_eq!(body.as_ref(), serialize(&genesis));
            }
            if path == "/block-height/0" {
                assert_eq!(body.as_ref(), hash.to_string().as_bytes());
            }
            assert!(!body.windows(7).any(|v| v == b"private"));
        }
    }

    #[tokio::test]
    async fn proxy_slots_are_held_by_bodies_and_excess_requests_fail_fast() {
        let genesis = genesis_block(Network::Regtest);
        let path = format!("/block/{}/raw", genesis.block_hash());
        let app = router(Arc::new(Source { genesis }), ArchiveNetwork::Regtest)
            .await
            .unwrap();
        let request = |ip| {
            Request::builder()
                .uri(&path)
                .extension(ConnectInfo(SocketAddr::from(([127, 0, 0, ip], 12345))))
                .body(Body::empty())
                .unwrap()
        };
        let first = app.clone().oneshot(request(1)).await.unwrap();
        let second = app.clone().oneshot(request(2)).await.unwrap();
        assert_eq!(first.status(), StatusCode::OK);
        assert_eq!(second.status(), StatusCode::OK);
        let busy = tokio::time::timeout(Duration::from_secs(1), app.clone().oneshot(request(3)))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(busy.status(), StatusCode::SERVICE_UNAVAILABLE);
        drop(first);
        assert_eq!(
            app.oneshot(request(4)).await.unwrap().status(),
            StatusCode::OK
        );
    }

    #[tokio::test]
    async fn limits_both_routes_and_ignores_forwarding_headers() {
        let genesis = genesis_block(Network::Regtest);
        let path = format!("/block/{}/raw", genesis.block_hash());
        let app = router(Arc::new(Source { genesis }), ArchiveNetwork::Regtest)
            .await
            .unwrap();
        // Each response is dropped before the next request, so this tests
        // rate limiting rather than the separate concurrency semaphore.
        for n in 0..7 {
            let response = app
                .clone()
                .oneshot(
                    Request::builder()
                        .uri(if n % 2 == 0 {
                            path.as_str()
                        } else {
                            "/block-height/0"
                        })
                        .extension(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 12000 + n))))
                        .header("x-forwarded-for", format!("192.0.2.{}", n + 1))
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(
                response.status(),
                if n < 6 {
                    StatusCode::OK
                } else {
                    StatusCode::TOO_MANY_REQUESTS
                }
            );
            if n == 6 {
                assert!(response.headers().contains_key(header::RETRY_AFTER));
            }
        }
        // Another six distinct peers exhaust the global burst. The denied
        // seventh request above did not spend a global token.
        for n in 0..7 {
            let response = app
                .clone()
                .oneshot(
                    Request::builder()
                        .uri("/block-height/0")
                        .extension(ConnectInfo(SocketAddr::from(([192, 0, 2, n + 1], 12345))))
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(
                response.status(),
                if n < 6 {
                    StatusCode::OK
                } else {
                    StatusCode::TOO_MANY_REQUESTS
                }
            );
        }
        let response = app
            .oneshot(
                Request::builder()
                    .uri("/block-height/0")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    }
}
