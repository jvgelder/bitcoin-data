//! Independently usable synthetic receive snapshots. Never Bitcoin blocks or spend proofs.
use crate::mempool::MempoolService;
use anyhow::{ensure, Context};
use axum::{
    body::Body,
    extract::{Query, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use bytes::Bytes;
use serde::Deserialize;
use serde_json::json;
use std::sync::Arc;

pub const TEMPLATE_REFRESH_SECONDS: u64 = 30;
/// Build a complete template or fail; never silently truncate a selection.
pub(crate) fn build_snapshot(
    selection: &crate::mempool::MempoolRead,
    batch: &crate::mempool::tweaks::TweakBatch,
    limit: usize,
    pending_spent_ids: Vec<u32>,
) -> anyhow::Result<Vec<u8>> {
    use crate::{mempool::tweaks::TweakOutcome, model::MempoolScanGroup};
    ensure!(selection.tip_hash == batch.tip_hash, "tweak tip mismatch");
    ensure!(
        selection.sequence == batch.mempool_sequence,
        "tweak sequence mismatch"
    );
    let mut groups = Vec::new();
    for id in &selection.order {
        let derived = batch
            .entries
            .get(&id.to_string())
            .context("missing prepared tweak")?;
        ensure!(
            selection.entries[id].wtxid.to_string() == derived.wtxid,
            "tweak witness mismatch"
        );
        let TweakOutcome::Computed(point) = &derived.outcome else {
            continue;
        };
        ensure!(
            !derived.outputs.is_empty(),
            "computed point without outputs"
        );
        groups.push(MempoolScanGroup {
            scan_point: *point,
            outputs: derived.outputs.clone(),
        });
    }
    let encoded = crate::encoding::mempool::encode_mempool_light_block(
        selection.tip_hash.parse()?,
        &mut groups,
        &pending_spent_ids,
    )?;
    ensure!(encoded.len() <= limit, "template byte cap exceeded");
    Ok(encoded)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TemplateQuery {}
async fn template_route(
    State(service): State<Arc<MempoolService>>,
    Query(_query): Query<TemplateQuery>,
) -> Response {
    let mut response = match service.template_snapshot().await {
        Ok((body, age)) => {
            let mut response = Response::new(Body::from(Bytes::from_owner(body)));
            response.headers_mut().insert(
                header::CONTENT_TYPE,
                "application/octet-stream".parse().unwrap(),
            );
            response.headers_mut().insert(
                "x-bitcoindata-mempool-age",
                age.to_string().parse().unwrap(),
            );
            response.headers_mut().insert(
                "x-bitcoindata-mempool-max-age",
                service.max_age_seconds().to_string().parse().unwrap(),
            );
            response
        }
        Err(_) => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({"error":"Mempool template unavailable"})),
        )
            .into_response(),
    };
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    response
}
pub fn router(service: Arc<MempoolService>) -> Router {
    Router::new()
        .route("/mempool/template", get(template_route))
        .with_state(service)
}
#[cfg(test)]
#[path = "templates_tests.rs"]
mod tests;
