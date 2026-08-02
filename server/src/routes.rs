use crate::archive_reader::{ArchiveBackend, ServedBlock};
use crate::encoding::range::RANGE_HEADER_LEN;
use crate::policy::{CutThrough, ResponsePolicy};
use axum::body::Body;
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderName, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use bitcoin::hashes::Hash;
use btc_data_archive::manifest::{ChainTip, Manifest};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::net::SocketAddr;
use std::sync::Arc;

// Match the shared JS client limits (docs/CLIENT-LIMITS.md). Packed bytes alone
// cannot bound Cap'n Proto expansion.
const LIGHT_BLOCK_BYTES: usize = 4 * 1024 * 1024;
const LIGHT_RANGE_BYTES: usize = 16 * 1024 * 1024;
const LIGHT_BLOCK_EXPANSION_BYTES: usize = 16 * 1024 * 1024;
const RANGE_EXPANSION_BYTES: usize = 64 * 1024 * 1024;
const RANGE_MESSAGES: usize = LIGHT_RANGE_BYTES / 64;

pub struct ServerConfig {
    pub bind: String,
    pub max_response_bytes: usize,
    pub requests: Arc<tokio::sync::Semaphore>,
    pub mempool: Option<Arc<crate::mempool::MempoolService>>,
    pub block_proxy: Option<Router>,
}

#[derive(Clone)]
struct AppState {
    archive: Arc<dyn ArchiveBackend>,
    max_response_bytes: usize,
    requests: Arc<tokio::sync::Semaphore>,
}

#[derive(Debug, Serialize)]
struct ServedManifest {
    network: String,
    start_height: u64,
    tip: Option<ChainTip>,
}

#[derive(Debug)]
struct ApiError {
    status: StatusCode,
    message: String,
}

impl ApiError {
    fn bad_request(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            message: message.into(),
        }
    }
}

impl From<anyhow::Error> for ApiError {
    fn from(error: anyhow::Error) -> Self {
        Self {
            status: if error
                .downcast_ref::<crate::spentness::BitmapStartOutsideRange>()
                .is_some()
            {
                StatusCode::BAD_REQUEST
            } else if error
                .downcast_ref::<crate::archive_limits::ArchiveBusy>()
                .is_some()
            {
                StatusCode::SERVICE_UNAVAILABLE
            } else if error
                .downcast_ref::<crate::archive_reader::LiveChainChanged>()
                .is_some()
            {
                StatusCode::CONFLICT
            } else {
                StatusCode::INTERNAL_SERVER_ERROR
            },
            message: error.to_string(),
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.status, Json(json!({ "error": self.message }))).into_response()
    }
}

type ApiResult<T> = Result<T, ApiError>;

#[derive(Default, Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct PolicyQuery {
    cutthrough_start: Option<u64>,
    full_output_keys: Option<bool>,
    include_spent_ids: Option<bool>,
}

/// Range requests name only the first block. The server picks the end from its
/// byte and decode-work limits and reports it with `next_start`.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RangeQuery {
    start: u64,
    cutthrough_start: Option<u64>,
    full_output_keys: Option<bool>,
    include_spent_ids: Option<bool>,
}

impl RangeQuery {
    fn policy(&self) -> PolicyQuery {
        PolicyQuery {
            cutthrough_start: self.cutthrough_start,
            full_output_keys: self.full_output_keys,
            include_spent_ids: self.include_spent_ids,
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct ResolvedRequest {
    start: u64,
    /// Last block the server may return: the served tip or the block-count limit.
    end: u64,
    policy: ResponsePolicy,
}

struct LoadedRange {
    blocks: Vec<ServedBlock>,
    end: u64,
}

/// Owns starting the configured mempool service refresh loop before serving HTTP.
pub async fn serve(config: ServerConfig, archive: Arc<dyn ArchiveBackend>) -> anyhow::Result<()> {
    anyhow::ensure!(
        config.max_response_bytes > 0,
        "max_response_bytes must be positive"
    );
    anyhow::ensure!(
        (1..=1000).contains(&config.requests.available_permits()),
        "max_in_flight must be 1..1000"
    );
    anyhow::ensure!(
        config.max_response_bytes <= 64 * 1024 * 1024,
        "max_response_bytes must be at most 64 MiB"
    );
    let state = AppState {
        archive,
        max_response_bytes: config.max_response_bytes,
        requests: config.requests.clone(),
    };
    let mempool = config.mempool.map(|service| {
        service.start_refresh();
        crate::mempool::templates::router(service)
    });
    let app = http_router(state, mempool, config.block_proxy);
    let listener = tokio::net::TcpListener::bind(config.bind.parse::<SocketAddr>()?).await?;
    tracing::info!(address = %listener.local_addr()?, "HTTP server listening");
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await?;
    Ok(())
}

/// Apply CORS after all routes and their request limits have been installed,
/// including the router's fallback responses.
fn http_router(state: AppState, mempool: Option<Router>, block_proxy: Option<Router>) -> Router {
    let requests = state.requests.clone();
    let mut app = archive_router(state);
    for router in [mempool, block_proxy].into_iter().flatten() {
        app = app.merge(router.layer(axum::middleware::from_fn_with_state(
            requests.clone(),
            limit_other_requests,
        )));
    }
    app.layer(axum::middleware::from_fn(cors))
}

/// The public API is read-only and does not use browser credentials. Handle
/// preflight without entering archive recovery, proxy or request admission.
async fn cors(request: axum::extract::Request, next: axum::middleware::Next) -> Response {
    let preflight = request.method() == Method::OPTIONS
        && request.headers().contains_key(header::ORIGIN)
        && request
            .headers()
            .contains_key(header::ACCESS_CONTROL_REQUEST_METHOD);
    let mut response = if preflight {
        StatusCode::NO_CONTENT.into_response()
    } else {
        next.run(request).await
    };
    let headers = response.headers_mut();
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        HeaderValue::from_static("*"),
    );
    if preflight {
        headers.insert(
            header::ACCESS_CONTROL_ALLOW_METHODS,
            HeaderValue::from_static("GET, HEAD, OPTIONS"),
        );
        headers.insert(
            header::ACCESS_CONTROL_ALLOW_HEADERS,
            HeaderValue::from_static("Content-Type"),
        );
    } else {
        headers.insert(
            header::ACCESS_CONTROL_EXPOSE_HEADERS,
            HeaderValue::from_static(concat!(
                "x-bitcoin-block-height, x-bitcoin-block-hash, ",
                "x-bitcoindata-range-start, x-bitcoindata-range-end, x-bitcoindata-next-start, ",
                "x-bitcoindata-tip-height, x-bitcoindata-tip-hash, ",
                "x-bitcoindata-bit-count, x-bitcoindata-bits-remaining, ",
                "x-bitcoindata-mempool-age, x-bitcoindata-mempool-max-age, Retry-After"
            )),
        );
    }
    response
}

fn archive_router(state: AppState) -> Router {
    Router::new()
        .route("/manifest", get(manifest))
        .route("/tip", get(tip))
        .route("/blocks/light", get(block_range))
        .route("/outputs/spentness", get(output_spentness))
        .route("/blocks/spends", get(spend_history))
        .route("/blocks/{height}/light", get(single_block))
        .route_layer(axum::middleware::from_fn_with_state(
            state.clone(),
            limit_archive_requests,
        ))
        .route("/health", get(health))
        .with_state(state)
}

async fn limit_other_requests(
    State(requests): State<Arc<tokio::sync::Semaphore>>,
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    let Ok(permit) = requests.try_acquire_owned() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            [(header::RETRY_AFTER, "1")],
            "request limit reached; retry",
        )
            .into_response();
    };
    hold_response(next.run(request).await, permit)
}

// A slot remains owned by the response body until it is dropped. No unbounded
// queue of waiting requests. Separate archive-worker permits survive cancellation.
async fn limit_archive_requests(
    State(state): State<AppState>,
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    let permit = match state.requests.clone().try_acquire_owned() {
        Ok(p) => p,
        Err(_) => {
            return (
                StatusCode::SERVICE_UNAVAILABLE,
                [(header::RETRY_AFTER, "1")],
                "archive request limit reached; retry",
            )
                .into_response()
        }
    };
    let epoch = match state.archive.recovery_epoch().await {
        Ok(e) if e % 2 == 0 => e,
        _ => {
            return (
                StatusCode::SERVICE_UNAVAILABLE,
                "archive recovery in progress",
            )
                .into_response()
        }
    };
    let response = next.run(request).await;
    match state.archive.recovery_epoch().await {
        Ok(e) if e == epoch => hold_response(response, permit),
        _ => archive_reset().into_response(),
    }
}
pub(crate) fn hold_response(
    response: Response,
    permit: tokio::sync::OwnedSemaphorePermit,
) -> Response {
    let (parts, body) = response.into_parts();
    let stream = futures::stream::unfold(
        (body.into_data_stream(), permit),
        |(mut body, permit)| async move {
            use futures::StreamExt;
            body.next().await.map(|item| (item, (body, permit)))
        },
    );
    Response::from_parts(parts, Body::from_stream(stream))
}

async fn health() -> Json<serde_json::Value> {
    Json(json!({ "ok": true }))
}

async fn manifest(State(state): State<AppState>) -> ApiResult<Json<ServedManifest>> {
    Ok(Json(served_manifest(&state).await?))
}

async fn tip(State(state): State<AppState>) -> ApiResult<Json<ChainTip>> {
    Ok(Json(served_context(&state).await?.1))
}

async fn single_block(
    State(state): State<AppState>,
    Path(height): Path<u64>,
    Query(policy): Query<PolicyQuery>,
) -> ApiResult<Response> {
    let (manifest, tip) = served_context(&state).await?;
    let request = resolve_request(height, policy, manifest.start_height, &tip)?;
    let block = state.archive.read_block(height, request.policy).await?;
    if block.payload.len() > state.max_response_bytes.min(LIGHT_BLOCK_BYTES)
        || block.expanded_bytes > LIGHT_BLOCK_EXPANSION_BYTES
    {
        return Err(anyhow::anyhow!(
            "single block exceeds hard response byte limit or decode limit"
        )
        .into());
    }
    let mut response = binary_response(axum::body::Bytes::from_owner(block.payload));
    add_block_headers(&mut response, height, block.block_hash)?;
    add_tip_headers(&mut response, &tip)?;
    Ok(response)
}

async fn block_range(
    State(state): State<AppState>,
    Query(query): Query<RangeQuery>,
) -> ApiResult<Response> {
    block_range_impl(state, query).await
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct BitmapQuery {
    start: u32,
}

async fn output_spentness(
    State(state): State<AppState>,
    Query(query): Query<BitmapQuery>,
) -> ApiResult<Response> {
    let (_, tip) = served_context(&state).await?;
    let max_bits = (state
        .max_response_bytes
        .min(crate::spentness::MAX_BITMAP_BYTES)
        * 8) as u32;
    let page = state
        .archive
        .read_bitmap_page(query.start, max_bits, &tip)
        .await?;
    let byte_count = page.bits.len();
    let mut response = binary_response(axum::body::Bytes::from(page.bits));
    insert_header(&mut response, "content-length", byte_count)?;
    insert_header(&mut response, "x-bitcoindata-bit-count", page.count)?;
    insert_header(
        &mut response,
        "x-bitcoindata-bits-remaining",
        page.remaining,
    )?;
    add_tip_headers(&mut response, &tip)?;
    Ok(response)
}

/// History uses BDSR frames, one row per consecutive height. Each row holds
/// a consensus-order block hash followed by the stored count-prefixed stream.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct SpendHistoryQuery {
    start: u64,
}

async fn spend_history(
    State(state): State<AppState>,
    Query(query): Query<SpendHistoryQuery>,
) -> ApiResult<Response> {
    let (manifest, tip) = served_context(&state).await?;
    let request = resolve_request(
        query.start,
        PolicyQuery::default(),
        manifest.start_height,
        &tip,
    )?;
    let mut rows = Vec::new();
    let mut bytes = RANGE_HEADER_LEN;
    let mut end = request.start;
    let committed = state.archive.begin_spend_response().await?;
    for height in request.start..=request.end {
        let (hash, encoded) = state
            .archive
            .read_response_spends(height, committed.as_ref())
            .await?;
        let size = 36usize
            .checked_add(encoded.len())
            .and_then(|size| bytes.checked_add(size))
            .ok_or_else(|| anyhow::anyhow!("spend history response overflow"))?;
        if size > state.max_response_bytes {
            if rows.is_empty() {
                return Err(
                    anyhow::anyhow!("single spend history row exceeds response limit").into(),
                );
            }
            break;
        }
        let mut row = Vec::with_capacity(32 + encoded.len());
        row.extend_from_slice(hash.as_byte_array());
        row.extend_from_slice(&encoded);
        rows.push(row);
        bytes = size;
        end = height;
    }
    if let Some(committed) = committed {
        committed.finish().await?;
    }
    let payload = crate::encoding::range::frame_range(&rows)?;
    let mut response = binary_response(axum::body::Bytes::from(payload));
    add_range_headers(
        &mut response,
        RangeHeaderInfo {
            start: request.start,
            end,
            next_start: (end < tip.height).then_some(end + 1),
        },
    )?;
    add_tip_headers(&mut response, &tip)?;
    Ok(response)
}

async fn block_range_impl(state: AppState, query: RangeQuery) -> ApiResult<Response> {
    let (manifest, tip) = served_context(&state).await?;
    let request = resolve_request(query.start, query.policy(), manifest.start_height, &tip)?;
    let loaded = load_blocks(&state, request).await?;
    if loaded.blocks.is_empty() {
        return Err(ApiError::from(anyhow::anyhow!("range has no blocks")));
    }
    let complete = loaded.end == tip.height;
    let payload = crate::encoding::range::frame_range_slices(
        &loaded
            .blocks
            .iter()
            .map(|block| block.payload.as_ref())
            .collect::<Vec<_>>(),
    )?;
    let mut response = binary_response(axum::body::Bytes::from(payload));
    add_range_headers(
        &mut response,
        RangeHeaderInfo {
            start: request.start,
            end: loaded.end,
            next_start: if complete {
                None
            } else {
                loaded.end.checked_add(1)
            },
        },
    )?;
    add_tip_headers(&mut response, &tip)?;
    Ok(response)
}

async fn served_manifest(state: &AppState) -> anyhow::Result<ServedManifest> {
    let manifest = state.archive.manifest().await?;
    Ok(ServedManifest {
        network: manifest.network,
        start_height: manifest.start_height,

        tip: manifest.tip,
    })
}

async fn served_context(state: &AppState) -> anyhow::Result<(Manifest, ChainTip)> {
    let manifest = state.archive.manifest().await?;
    let tip = manifest
        .tip
        .clone()
        .ok_or_else(|| anyhow::anyhow!("archive has no served tip"))?;
    Ok((manifest, tip))
}

/// Ranges run from any start to the served tip; `load_blocks` ends them at the
/// response byte limit.
fn resolve_request(
    start: u64,
    query: PolicyQuery,
    archive_start_height: u64,
    tip: &ChainTip,
) -> ApiResult<ResolvedRequest> {
    if start < archive_start_height {
        return Err(ApiError::bad_request(format!(
            "start height {start} is below archive start {archive_start_height}"
        )));
    }
    if start > tip.height {
        return Err(ApiError::bad_request(format!(
            "start height {start} is above served tip {}",
            tip.height
        )));
    }
    let end = tip.height;
    let cutthrough = resolve_cutthrough(query.cutthrough_start, archive_start_height)?;
    Ok(ResolvedRequest {
        start,
        end,
        policy: ResponsePolicy {
            cutthrough,
            include_spent_ids: query.include_spent_ids.unwrap_or(true),
            full_output_keys: query.full_output_keys.unwrap_or(false),
            served_tip: Some(tip.height),
        },
    })
}

/// Cut-through applies only to blocks at or above the boundary, so a boundary
/// after `start` is valid: earlier blocks in the page are served unfiltered.
fn resolve_cutthrough(start: Option<u64>, archive_start: u64) -> ApiResult<Option<CutThrough>> {
    let Some(start) = start else {
        return Ok(None);
    };
    if start < archive_start {
        return Err(ApiError::bad_request(
            "cutthrough_start must be within the archive",
        ));
    }
    Ok(Some(CutThrough {
        start_height: start,
    }))
}

/// Reads blocks from `start` until the served end or any client-safe response limit.
/// The first block must fit or the request fails; a later block ends the page.
async fn load_blocks(state: &AppState, request: ResolvedRequest) -> anyhow::Result<LoadedRange> {
    let mut blocks = Vec::new();
    let mut framed_bytes = RANGE_HEADER_LEN;
    let max_bytes = state.max_response_bytes.min(LIGHT_RANGE_BYTES);
    let mut expanded_bytes = 0usize;

    let committed = state.archive.begin_block_response(request.policy).await?;
    for height in request.start..=request.end {
        if blocks.len() == RANGE_MESSAGES {
            break;
        }
        let block = state
            .archive
            .read_response_block(height, request.policy, committed.as_ref())
            .await?;
        let block_bytes = 4usize
            .checked_add(block.payload.len())
            .ok_or_else(|| anyhow::anyhow!("range response size overflow"))?;
        let projected = framed_bytes
            .checked_add(block_bytes)
            .ok_or_else(|| anyhow::anyhow!("range response size overflow"))?;
        let next_expanded = expanded_bytes.saturating_add(block.expanded_bytes);

        if projected > max_bytes
            || block.payload.len() > LIGHT_BLOCK_BYTES
            || block.expanded_bytes > LIGHT_BLOCK_EXPANSION_BYTES
            || next_expanded > RANGE_EXPANSION_BYTES
        {
            anyhow::ensure!(
                !blocks.is_empty(),
                "single block exceeds hard response byte limit or decode limit"
            );
            break;
        }
        framed_bytes = projected;
        expanded_bytes = next_expanded;

        blocks.push(block);
    }
    if let Some(committed) = committed {
        committed.finish().await?;
    }
    anyhow::ensure!(!blocks.is_empty(), "range builder made no progress");
    Ok(LoadedRange {
        end: request.start + u64::try_from(blocks.len())? - 1,
        blocks,
    })
}

// Manifest tip hashes use Bitcoin display order.
fn parse_tip_hash(tip: &ChainTip) -> ApiResult<bitcoin::BlockHash> {
    let bytes = btc_data_core::hash::from_display_hex(&tip.block_hash)
        .map_err(|_| ApiError::from(anyhow::anyhow!("served tip hash is invalid")))?;
    Ok(bitcoin::BlockHash::from_byte_array(bytes))
}

fn archive_reset() -> ApiError {
    ApiError {
        status: StatusCode::CONFLICT,
        message: "archive was reset during the response; retry".into(),
    }
}

fn binary_response(body: axum::body::Bytes) -> Response {
    let mut response = Response::new(Body::from(body));
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    response
}

fn add_block_headers(
    response: &mut Response,
    height: u64,
    block_hash: bitcoin::BlockHash,
) -> anyhow::Result<()> {
    insert_header(response, "x-bitcoin-block-height", height)?;
    response.headers_mut().insert(
        HeaderName::from_static("x-bitcoin-block-hash"),
        HeaderValue::from_str(&btc_data_core::hash::to_display_hex(
            block_hash.to_byte_array(),
        ))?,
    );
    Ok(())
}

#[derive(Debug, Clone, Copy)]
struct RangeHeaderInfo {
    start: u64,
    /// Last block in the response; a block that did not fit is not included.
    end: u64,
    /// Absent when the range ends at the served tip.
    next_start: Option<u64>,
}

fn add_range_headers(response: &mut Response, info: RangeHeaderInfo) -> anyhow::Result<()> {
    insert_header(response, "x-bitcoindata-range-start", info.start)?;
    insert_header(response, "x-bitcoindata-range-end", info.end)?;
    if let Some(next_start) = info.next_start {
        insert_header(response, "x-bitcoindata-next-start", next_start)?;
    }
    Ok(())
}

/// Latest served tip at response time, so clients see chain progress without
/// a separate /tip request. The hash uses Bitcoin display order, like /tip.
fn add_tip_headers(response: &mut Response, tip: &ChainTip) -> ApiResult<()> {
    let hash = parse_tip_hash(tip)?;
    insert_header(response, "x-bitcoindata-tip-height", tip.height)?;
    insert_header(
        response,
        "x-bitcoindata-tip-hash",
        btc_data_core::hash::to_display_hex(*hash.as_byte_array()),
    )?;
    Ok(())
}

fn insert_header(
    response: &mut Response,
    name: &'static str,
    value: impl ToString,
) -> anyhow::Result<()> {
    response.headers_mut().insert(
        HeaderName::from_static(name),
        HeaderValue::from_str(&value.to_string())?,
    );
    Ok(())
}

#[cfg(test)]
#[path = "routes/cors_tests.rs"]
mod cors_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use tower::ServiceExt;

    #[tokio::test]
    async fn response_body_holds_slot_and_excess_requests_fail_without_queueing() {
        let mut state = test_state(50);
        state.requests = Arc::new(tokio::sync::Semaphore::new(1));
        let gate = state.requests.clone();
        let router = archive_router(state);
        let request = || {
            axum::http::Request::builder()
                .uri("/manifest")
                .body(Body::empty())
                .unwrap()
        };
        let response = router.clone().oneshot(request()).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(gate.available_permits(), 0);
        let busy = router.clone().oneshot(request()).await.unwrap();
        assert_eq!(busy.status(), StatusCode::SERVICE_UNAVAILABLE);
        let health = router
            .clone()
            .oneshot(
                axum::http::Request::builder()
                    .uri("/health")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(health.status(), StatusCode::OK);
        drop(response);
        assert_eq!(gate.available_permits(), 1);
        let again = router.oneshot(request()).await.unwrap();
        assert_eq!(again.status(), StatusCode::OK);
        drop(again);
        assert_eq!(gate.available_permits(), 1);
    }

    #[tokio::test]
    async fn running_admission_expands_to_one_hundred_and_rejects_the_next() {
        let mut state = test_state(50);
        state.requests = Arc::new(tokio::sync::Semaphore::new(4));
        let gate = state.requests.clone();
        let router = archive_router(state);
        let request = || {
            axum::http::Request::builder()
                .uri("/manifest")
                .body(Body::empty())
                .unwrap()
        };
        let mut held = Vec::new();
        for _ in 0..4 {
            let response = router.clone().oneshot(request()).await.unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            held.push(response);
        }
        assert_eq!(
            router.clone().oneshot(request()).await.unwrap().status(),
            StatusCode::SERVICE_UNAVAILABLE
        );
        gate.add_permits(96);
        for _ in 0..96 {
            let response = router.clone().oneshot(request()).await.unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            held.push(response);
        }
        assert_eq!(gate.available_permits(), 0);
        assert_eq!(
            router.clone().oneshot(request()).await.unwrap().status(),
            StatusCode::SERVICE_UNAVAILABLE
        );
        drop(held);
        assert_eq!(gate.available_permits(), 100);
    }

    #[tokio::test]
    async fn first_block_never_bypasses_the_hard_byte_ceiling() {
        let mut state = test_state(50);
        state.max_response_bytes = 16;
        let request = ResolvedRequest {
            end: 10,
            ..resolve_request(10, PolicyQuery::default(), 1, &tip(50)).unwrap()
        };
        // Ten payload bytes + four-byte block frame + eight-byte range header.
        assert!(load_blocks(&state, request).await.is_err());
        state.max_response_bytes = 22;
        assert_eq!(load_blocks(&state, request).await.unwrap().blocks.len(), 1);
    }

    #[tokio::test]
    async fn single_block_charges_only_unframed_payload() {
        let mut state = test_state(50);
        state.max_response_bytes = 10;
        assert!(single_block(
            State(state.clone()),
            Path(10),
            Query(PolicyQuery::default())
        )
        .await
        .is_ok());
        state.max_response_bytes = 9;
        assert!(
            single_block(State(state), Path(10), Query(PolicyQuery::default()))
                .await
                .is_err()
        );
    }

    #[test]
    fn spent_ids_default_to_true_and_can_be_disabled_independently() {
        for cutthrough in [None, Some(1)] {
            for include in [None, Some(true), Some(false)] {
                let query = PolicyQuery {
                    cutthrough_start: cutthrough,
                    include_spent_ids: include,
                    ..Default::default()
                };
                let policy = resolve_request(1, query, 1, &tip(2)).unwrap().policy;
                assert_eq!(policy.include_spent_ids, include.unwrap_or(true));
                assert_eq!(policy.cutthrough.map(|cut| cut.start_height), cutthrough);
            }
        }
        let uri = "/blocks/light?start=1&include_spent_ids=false"
            .parse()
            .unwrap();
        let Query(query) = Query::<RangeQuery>::try_from_uri(&uri).unwrap();
        assert_eq!(query.policy().include_spent_ids, Some(false));
    }

    #[test]
    fn parses_filtered_binary_range_query() {
        let uri = "/blocks/light?start=281&full_output_keys=true&cutthrough_start=281"
            .parse()
            .unwrap();
        let Query(query) = Query::<RangeQuery>::try_from_uri(&uri).unwrap();
        assert_eq!(query.start, 281);
        assert_eq!(query.full_output_keys, Some(true));
        assert_eq!(query.policy().cutthrough_start, Some(281));
        for invalid in [
            "/blocks/light?start=281&labels=100",
            "/blocks/light?start=281&filter_reuse=true",
            "/blocks/light?start=281&cutthrough=true",
            // The server picks the range end; clients cannot pin or size it.
            "/blocks/light?start=281&count=2",
            "/blocks/light?start=281&max_bytes=4096",
            "/blocks/light?start=281&snapshot_height=282",
        ] {
            assert!(Query::<RangeQuery>::try_from_uri(&invalid.parse().unwrap()).is_err());
        }
    }

    fn tip(height: u64) -> ChainTip {
        ChainTip {
            height,
            block_hash: hex::encode([0u8; 32]),
        }
    }

    #[test]
    fn rejects_removed_query_options() {
        for value in [
            json!({ "filter_reuse": true }),
            json!({ "filter_reuse_after_three_days": true }),
            json!({ "filter_below_sats": 600 }),
            json!({ "cutthrough": true }),
            json!({ "cutthrough_tip": 200 }),
            json!({ "snapshot_height": 200 }),
            json!({ "snapshot_hash": "00".repeat(32) }),
        ] {
            assert!(serde_json::from_value::<PolicyQuery>(value).is_err());
        }
    }

    #[test]
    fn validates_cutthrough_range() {
        assert!(resolve_cutthrough(Some(100), 50).is_ok());
        // A boundary inside or after the page is valid; it filters only later blocks.
        assert!(resolve_cutthrough(Some(151), 50).is_ok());
        assert!(resolve_cutthrough(Some(49), 50).is_err());
        assert!(resolve_cutthrough(None, 50).unwrap().is_none());
    }

    #[test]
    fn ranges_run_from_any_start_to_the_served_tip() {
        let query = PolicyQuery {
            cutthrough_start: Some(100),
            ..Default::default()
        };
        let request = resolve_request(137, query, 50, &tip(200)).unwrap();
        assert_eq!(request.start, 137);
        assert_eq!(request.end, 200);
        assert_eq!(request.policy.served_tip, Some(200));
        assert_eq!(
            request.policy.cutthrough,
            Some(CutThrough { start_height: 100 })
        );
        assert!(resolve_request(201, PolicyQuery::default(), 50, &tip(200)).is_err());
        // A wallet birthday above the served tip is accepted and filters nothing yet.
        let later = PolicyQuery {
            cutthrough_start: Some(300),
            ..Default::default()
        };
        let request = resolve_request(100, later, 50, &tip(200)).unwrap();
        assert_eq!(
            request.policy.cutthrough,
            Some(CutThrough { start_height: 300 })
        );
    }

    #[test]
    fn selects_full_keys_explicitly_and_rejects_label_budget() {
        let full = resolve_request(
            900_000,
            PolicyQuery {
                full_output_keys: Some(true),
                ..Default::default()
            },
            842_577,
            &tip(900_000),
        )
        .unwrap();
        assert!(full.policy.full_output_keys);
        let default =
            resolve_request(900_000, PolicyQuery::default(), 842_577, &tip(900_000)).unwrap();
        assert!(!default.policy.full_output_keys);
        assert!(serde_json::from_value::<PolicyQuery>(json!({ "labels": 0 })).is_err());
    }

    #[test]
    fn rejects_requests_below_archive_start() {
        assert!(resolve_request(842_576, PolicyQuery::default(), 842_577, &tip(900_000),).is_err());
    }

    struct TestArchive {
        tip_height: u64,
        expanded_bytes: usize,
    }

    #[async_trait::async_trait]
    impl ArchiveBackend for TestArchive {
        async fn manifest(&self) -> anyhow::Result<Manifest> {
            Ok(Manifest {
                network: "regtest".into(),
                start_height: 1,

                tip: Some(ChainTip {
                    height: self.tip_height,
                    block_hash: hex::encode([1; 32]),
                }),
            })
        }
        async fn read_spends(
            &self,
            height: u64,
        ) -> anyhow::Result<(bitcoin::BlockHash, Box<[u8]>)> {
            Ok((
                bitcoin::BlockHash::from_byte_array([height as u8; 32]),
                btc_data_archive::elias_delta::encode_spent_tids([height as u32])?,
            ))
        }
        async fn read_block(
            &self,
            height: u64,
            policy: ResponsePolicy,
        ) -> anyhow::Result<ServedBlock> {
            assert!(height <= self.tip_height);
            assert_eq!(policy.served_tip, Some(self.tip_height));
            Ok(ServedBlock {
                expanded_bytes: self.expanded_bytes,

                payload: vec![0; 10].into(),
                block_hash: bitcoin::BlockHash::from_byte_array([height as u8; 32]),
            })
        }
    }

    pub(super) fn test_state(tip_height: u64) -> AppState {
        AppState {
            archive: Arc::new(TestArchive {
                tip_height,
                expanded_bytes: 0,
            }),
            max_response_bytes: 4096,
            requests: Arc::new(tokio::sync::Semaphore::new(4)),
        }
    }

    fn range_query(start: u64) -> RangeQuery {
        serde_json::from_value(json!({ "start": start, "cutthrough_start": start })).unwrap()
    }

    #[tokio::test]
    async fn byte_limit_ends_the_page_and_next_start_continues_to_the_tip() {
        // Eight-byte header + two 14-byte frames fit in 40 bytes; a third does not.
        let mut state = test_state(12);
        state.max_response_bytes = 40;
        let first = block_range(State(state.clone()), Query(range_query(10)))
            .await
            .unwrap();
        assert_eq!(first.headers()["x-bitcoindata-range-end"], "11");
        // Block 12 did not fit and was dropped.
        assert_eq!(first.headers()["x-bitcoindata-next-start"], "12");
        // Only range pagination headers: no snapshot or requested-end headers.
        let mut names: Vec<_> = first
            .headers()
            .keys()
            .map(|name| name.as_str())
            .filter(|name| name.starts_with("x-bitcoindata-"))
            .collect();
        names.sort_unstable();
        assert_eq!(
            names,
            [
                "x-bitcoindata-next-start",
                "x-bitcoindata-range-end",
                "x-bitcoindata-range-start",
                "x-bitcoindata-tip-hash",
                "x-bitcoindata-tip-height",
            ]
        );
        assert_eq!(first.headers()["x-bitcoindata-tip-height"], "12");
        assert_eq!(
            first.headers()["x-bitcoindata-tip-hash"],
            hex::encode([1u8; 32])
        );
        let last = block_range(State(state), Query(range_query(12)))
            .await
            .unwrap();
        assert_eq!(last.headers()["x-bitcoindata-range-end"], "12");
        assert!(!last.headers().contains_key("x-bitcoindata-next-start"));
    }

    #[tokio::test]
    async fn spend_history_frames_encoded_ids_and_paginates() {
        let mut state = test_state(3);
        state.max_response_bytes = 90;
        let response = spend_history(State(state), Query(SpendHistoryQuery { start: 1 }))
            .await
            .unwrap();
        assert_eq!(response.headers()["x-bitcoindata-range-end"], "2");
        assert_eq!(response.headers()["x-bitcoindata-next-start"], "3");
        let body = axum::body::to_bytes(response.into_body(), 90)
            .await
            .unwrap();
        assert_eq!(&body[..4], b"BDSR");
        assert_eq!(u32::from_le_bytes(body[4..8].try_into().unwrap()), 2);
        let mut cursor = 8;
        for height in 1..=2u32 {
            let len = u32::from_le_bytes(body[cursor..cursor + 4].try_into().unwrap()) as usize;
            cursor += 4;
            assert_eq!(&body[cursor..cursor + 32], &[height as u8; 32]);
            assert_eq!(
                btc_data_archive::elias_delta::decode_spent_tids(
                    &body[cursor + 32..cursor + len],
                    1
                )
                .unwrap(),
                vec![height]
            );
            cursor += len;
        }
        assert_eq!(cursor, body.len());
    }

    #[tokio::test]
    async fn small_blocks_can_exceed_the_old_block_count_limit() {
        // 2,000 tiny blocks (14 framed bytes each) fit in 64 KiB in one response.
        let mut state = test_state(2_010);
        state.max_response_bytes = 64 * 1024;
        let response = block_range(State(state), Query(range_query(10)))
            .await
            .unwrap();
        assert_eq!(response.headers()["x-bitcoindata-range-end"], "2010");
        assert!(!response.headers().contains_key("x-bitcoindata-next-start"));
    }

    #[tokio::test]
    async fn raw_bitmap_route_has_only_bits_and_pagination_headers() {
        let dir = crate::test_support::TestDir::new("bitmap-route");
        let archive = crate::archive_reader::FileArchive::new(dir.path());
        let mut first = crate::test_block::one_group_block(1, 2);
        first.p2tr_output_count = 9;
        crate::archive_fixture::publish(archive.archive(), &first, 0, &[]).unwrap();
        archive
            .archive()
            .write_manifest(&Manifest {
                network: "regtest".into(),
                start_height: 1,
                tip: Some(ChainTip {
                    height: 1,
                    block_hash: first.block_hash.to_string(),
                }),
            })
            .unwrap();
        let mut state = test_state(1);
        state.archive = Arc::new(archive);
        state.max_response_bytes = 1;
        let router = archive_router(state);
        for (start, count, remaining, body) in
            [(0, 8, 1, vec![0]), (8, 1, 0, vec![0]), (9, 0, 0, vec![])]
        {
            let response = router
                .clone()
                .oneshot(
                    axum::http::Request::builder()
                        .uri(format!("/outputs/spentness?start={start}"))
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            assert_eq!(
                response.headers()["x-bitcoindata-bit-count"],
                count.to_string()
            );
            assert_eq!(
                response.headers()["x-bitcoindata-bits-remaining"],
                remaining.to_string()
            );
            assert_eq!(response.headers()["x-bitcoindata-tip-height"], "1");
            assert_eq!(
                response.headers()["x-bitcoindata-tip-hash"],
                first.block_hash.to_string()
            );
            assert_eq!(response.headers()["content-length"], body.len().to_string());
            assert_eq!(
                axum::body::to_bytes(response.into_body(), 1)
                    .await
                    .unwrap()
                    .as_ref(),
                body.as_slice()
            );
        }
        for uri in [
            "/outputs/spentness?start=10",
            "/outputs/spentness?start=0&full_output_keys=true",
        ] {
            let response = router
                .clone()
                .oneshot(
                    axum::http::Request::builder()
                        .uri(uri)
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        }
    }

    #[tokio::test]
    async fn expanded_byte_limit_pages_ranges() {
        let mut state = test_state(19);
        state.archive = Arc::new(TestArchive {
            tip_height: 19,
            expanded_bytes: LIGHT_BLOCK_EXPANSION_BYTES,
        });
        {
            for (start, end) in [(10, 13), (14, 17), (18, 19)] {
                let page = block_range_impl(state.clone(), range_query(start))
                    .await
                    .unwrap();
                assert_eq!(page.headers()["x-bitcoindata-range-end"], end.to_string());
                if end < 19 {
                    assert_eq!(
                        page.headers()["x-bitcoindata-next-start"],
                        (end + 1).to_string()
                    );
                } else {
                    assert!(!page.headers().contains_key("x-bitcoindata-next-start"));
                }
            }
        }
    }

    struct DenseSpendArchive;

    #[async_trait::async_trait]
    impl ArchiveBackend for DenseSpendArchive {
        async fn manifest(&self) -> anyhow::Result<Manifest> {
            Ok(Manifest {
                network: "regtest".into(),
                start_height: 1,
                tip: Some(ChainTip {
                    height: 8,
                    block_hash: hex::encode([8; 32]),
                }),
            })
        }

        async fn read_spends(
            &self,
            height: u64,
        ) -> anyhow::Result<(bitcoin::BlockHash, Box<[u8]>)> {
            let first = (height as u32 - 1) * u32::from(u16::MAX);
            Ok((
                bitcoin::BlockHash::from_byte_array([height as u8; 32]),
                btc_data_archive::elias_delta::encode_spent_tids(
                    first..first + u32::from(u16::MAX),
                )?,
            ))
        }

        async fn read_block(&self, height: u64, _: ResponsePolicy) -> anyhow::Result<ServedBlock> {
            let (block_hash, spent_tids) = self.read_spends(height).await?;
            let encoded =
                crate::encoding::capnp::encode_light_block_with_cost(&crate::model::LightBlock {
                    height,
                    block_hash,
                    previous_block_hash: bitcoin::BlockHash::from_byte_array(
                        [(height - 1) as u8; 32],
                    ),
                    first_tid: (height as u32 - 1) * u32::from(u16::MAX),
                    p2tr_output_count: u32::from(u16::MAX),
                    tweak_buckets: vec![],
                    truncated_output_hashes: vec![],
                    full_output_keys: vec![],
                    spent_tids,
                })?;
            Ok(ServedBlock {
                payload: encoded.payload.into(),
                expanded_bytes: encoded.expanded_bytes,

                block_hash,
            })
        }
    }

    #[tokio::test]
    async fn dense_spends_page_by_bytes_not_item_count() {
        let mut state = test_state(8);
        state.archive = Arc::new(DenseSpendArchive);
        state.max_response_bytes = 36 * 1024;
        {
            for (start, end) in [(1, 4), (5, 8)] {
                let request =
                    resolve_request(start, range_query(start).policy(), 1, &tip(8)).unwrap();
                let loaded = load_blocks(&state, request).await.unwrap();
                assert_eq!(loaded.end, end);
                assert_eq!(loaded.blocks.len(), 4);
                assert!(
                    loaded
                        .blocks
                        .iter()
                        .map(|b| b.expanded_bytes)
                        .sum::<usize>()
                        <= RANGE_EXPANSION_BYTES
                );
                let mut spent_count = 0;
                for block in &loaded.blocks {
                    assert!(block.payload.len() <= LIGHT_BLOCK_BYTES);
                    assert!(block.expanded_bytes <= LIGHT_BLOCK_EXPANSION_BYTES);
                    let decoded =
                        crate::encoding::capnp::decode_light_block(&block.payload).unwrap();
                    spent_count +=
                        btc_data_archive::elias_delta::spent_tid_count(&decoded.spent_tids)
                            .unwrap();
                }
                assert_eq!(spent_count, 262_140);
                let response = block_range_impl(state.clone(), range_query(start))
                    .await
                    .unwrap();
                assert_eq!(
                    response.headers()["x-bitcoindata-range-end"],
                    end.to_string()
                );
                if end < 8 {
                    assert_eq!(response.headers()["x-bitcoindata-next-start"], "5");
                } else {
                    assert!(!response.headers().contains_key("x-bitcoindata-next-start"));
                }
                let body = axum::body::to_bytes(response.into_body(), state.max_response_bytes)
                    .await
                    .unwrap();
                assert!(body.len() <= LIGHT_RANGE_BYTES);
            }
        }
    }
}

#[cfg(test)]
mod recovery_epoch_tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};
    use tower::ServiceExt;
    struct EpochArchive {
        epoch: AtomicU64,
        flip: bool,
    }
    #[async_trait::async_trait]
    impl ArchiveBackend for EpochArchive {
        async fn recovery_epoch(&self) -> anyhow::Result<u64> {
            Ok(self.epoch.load(Ordering::SeqCst))
        }
        async fn manifest(&self) -> anyhow::Result<Manifest> {
            if self.flip {
                self.epoch.fetch_add(2, Ordering::SeqCst);
            }
            Ok(Manifest {
                network: "regtest".into(),
                start_height: 1,

                tip: Some(ChainTip {
                    height: 1,
                    block_hash: hex::encode([1; 32]),
                }),
            })
        }
        async fn read_spends(
            &self,
            height: u64,
        ) -> anyhow::Result<(bitcoin::BlockHash, Box<[u8]>)> {
            Ok((
                bitcoin::BlockHash::from_byte_array([height as u8; 32]),
                btc_data_archive::elias_delta::encode_spent_tids([height as u32])?,
            ))
        }
        async fn read_block(&self, _: u64, _: ResponsePolicy) -> anyhow::Result<ServedBlock> {
            unreachable!()
        }
    }
    #[tokio::test]
    async fn recovery_rejects_odd_epochs_and_completed_changes_during_a_response() {
        for (epoch, flip, status) in [
            (1, false, StatusCode::SERVICE_UNAVAILABLE),
            (0, true, StatusCode::CONFLICT),
            (2, false, StatusCode::OK),
        ] {
            let state = AppState {
                archive: Arc::new(EpochArchive {
                    epoch: AtomicU64::new(epoch),
                    flip,
                }),
                max_response_bytes: 4096,
                requests: Arc::new(tokio::sync::Semaphore::new(1)),
            };
            let response = http_router(state, None, None)
                .oneshot(
                    axum::http::Request::builder()
                        .uri("/manifest")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), status);
            super::cors_tests::assert_public_cors(&response);
        }
    }
}
