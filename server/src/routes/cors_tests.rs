use super::{tests::test_state, *};
use tower::ServiceExt;

fn browser_request(method: Method, uri: &str) -> axum::extract::Request {
    axum::http::Request::builder()
        .method(method)
        .uri(uri)
        .header(header::ORIGIN, "https://wallet.example")
        .body(Body::empty())
        .unwrap()
}

pub(super) fn assert_public_cors(response: &Response) {
    assert_eq!(response.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN], "*");
    assert!(!response
        .headers()
        .contains_key(header::ACCESS_CONTROL_ALLOW_CREDENTIALS));
}

fn assert_exposed(response: &Response, name: &str) {
    assert!(
        response.headers()[header::ACCESS_CONTROL_EXPOSE_HEADERS]
            .to_str()
            .unwrap()
            .split(',')
            .any(|value| value.trim().eq_ignore_ascii_case(name)),
        "missing exposed header {name}"
    );
}

#[tokio::test]
async fn cors_exposes_range_and_single_block_metadata_without_changing_payload() {
    let mut state = test_state(12);
    state.max_response_bytes = 40;
    let app = http_router(state, None, None);
    let response = app
        .clone()
        .oneshot(browser_request(Method::GET, "/blocks/light?start=10"))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_public_cors(&response);
    for (name, value) in [
        ("x-bitcoindata-range-start", "10"),
        ("x-bitcoindata-range-end", "11"),
        ("x-bitcoindata-next-start", "12"),
        ("x-bitcoindata-tip-height", "12"),
    ] {
        assert_eq!(response.headers()[name], value);
        assert_exposed(&response, name);
    }
    assert_exposed(&response, "x-bitcoindata-tip-hash");
    assert_eq!(
        axum::body::to_bytes(response.into_body(), 40)
            .await
            .unwrap()
            .len(),
        36
    );
    let response = app
        .oneshot(browser_request(Method::GET, "/blocks/10/light"))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_public_cors(&response);
    for name in [
        "x-bitcoin-block-height",
        "x-bitcoin-block-hash",
        "x-bitcoindata-tip-height",
        "x-bitcoindata-tip-hash",
    ] {
        assert!(response.headers().contains_key(name));
        assert_exposed(&response, name);
    }
    assert_eq!(
        axum::body::to_bytes(response.into_body(), 10)
            .await
            .unwrap()
            .as_ref(),
        &[0; 10]
    );
}

#[tokio::test]
async fn cors_preflight_does_not_consume_request_slots() {
    let mut state = test_state(12);
    state.requests = Arc::new(tokio::sync::Semaphore::new(0));
    let requests = state.requests.clone();
    let app = http_router(state, None, None);
    let mut request = browser_request(Method::OPTIONS, "/blocks/light?start=10");
    request.headers_mut().insert(
        header::ACCESS_CONTROL_REQUEST_METHOD,
        HeaderValue::from_static("GET"),
    );
    request.headers_mut().insert(
        header::ACCESS_CONTROL_REQUEST_HEADERS,
        HeaderValue::from_static("content-type"),
    );
    let response = app.oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    assert_public_cors(&response);
    assert_eq!(
        response.headers()[header::ACCESS_CONTROL_ALLOW_METHODS],
        "GET, HEAD, OPTIONS"
    );
    assert_eq!(
        response.headers()[header::ACCESS_CONTROL_ALLOW_HEADERS],
        "Content-Type"
    );
    assert!(axum::body::to_bytes(response.into_body(), 0)
        .await
        .unwrap()
        .is_empty());
    assert_eq!(requests.available_permits(), 0);
}

#[tokio::test]
async fn cors_covers_success_errors_and_fallbacks() {
    let app = http_router(test_state(12), None, None);
    for (method, uri, expected) in [
        (Method::GET, "/health", StatusCode::OK),
        (Method::GET, "/manifest", StatusCode::OK),
        (
            Method::GET,
            "/blocks/light?start=bad",
            StatusCode::BAD_REQUEST,
        ),
        (
            Method::GET,
            "/blocks/light?start=0",
            StatusCode::BAD_REQUEST,
        ),
        (Method::GET, "/unknown", StatusCode::NOT_FOUND),
        (Method::POST, "/health", StatusCode::METHOD_NOT_ALLOWED),
    ] {
        let response = app
            .clone()
            .oneshot(browser_request(method, uri))
            .await
            .unwrap();
        assert_eq!(response.status(), expected, "{uri}");
        assert_public_cors(&response);
    }
    let response = app
        .oneshot(
            axum::http::Request::builder()
                .uri("/health")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_public_cors(&response);
}

#[tokio::test]
async fn cors_covers_merged_routes_and_admission_errors() {
    let mut state = test_state(12);
    state.requests = Arc::new(tokio::sync::Semaphore::new(1));
    // Stand-ins for optional routers exercise the same merge and admission
    // path as production, without requiring a Bitcoin Core connection.
    let mempool = Router::new().route(
        "/mempool/template",
        get(|| async {
            (
                [
                    ("x-bitcoindata-mempool-age", "1"),
                    ("x-bitcoindata-mempool-max-age", "30"),
                ],
                "template",
            )
        }),
    );
    let proxy = Router::new().route(
        "/block-height/{height}",
        get(|| async { StatusCode::BAD_GATEWAY }),
    );
    let app = http_router(state, Some(mempool), Some(proxy));
    let response = app
        .clone()
        .oneshot(browser_request(Method::GET, "/mempool/template"))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_public_cors(&response);
    for name in ["x-bitcoindata-mempool-age", "x-bitcoindata-mempool-max-age"] {
        assert!(response.headers().contains_key(name));
        assert_exposed(&response, name);
    }
    for uri in ["/manifest", "/block-height/10"] {
        let busy = app
            .clone()
            .oneshot(browser_request(Method::GET, uri))
            .await
            .unwrap();
        assert_eq!(busy.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_public_cors(&busy);
        assert_eq!(busy.headers()[header::RETRY_AFTER], "1");
        assert_exposed(&busy, "retry-after");
    }
    drop(response);
    let response = app
        .oneshot(browser_request(Method::GET, "/block-height/10"))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
    assert_public_cors(&response);
}
