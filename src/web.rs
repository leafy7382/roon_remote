use crate::config::parse_core_address;
use crate::roon::manager::RoonManager;
use crate::roon::types::ServerEvent;
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode, Uri};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::stream::Stream;
use rust_embed::RustEmbed;
use serde::Deserialize;
use serde_json::{json, Value};
use std::convert::Infallible;
use std::sync::Arc;
use std::time::Duration;
use tokio_stream::wrappers::errors::BroadcastStreamRecvError;
use tokio_stream::wrappers::BroadcastStream;
use tokio_stream::StreamExt;

#[derive(RustEmbed)]
#[folder = "web/"]
struct WebAssets;

#[derive(Clone)]
pub struct AppState {
    pub roon: Arc<RoonManager>,
}

pub fn build_router(roon: Arc<RoonManager>) -> Router {
    let state = AppState { roon };
    Router::new()
        .route("/api/health", get(health))
        .route("/api/state", get(get_state))
        .route("/api/events", get(sse_events))
        .route("/api/core", post(set_core))
        .route("/api/core/disconnect", post(disconnect_core))
        .route("/api/zone/select", post(select_zone))
        .route("/api/transport/control", post(transport_control))
        .route("/api/transport/seek", post(transport_seek))
        .route("/api/transport/volume", post(transport_volume))
        .route("/api/transport/mute", post(transport_mute))
        .route("/api/transport/settings", post(transport_settings))
        .route("/api/transport/group", post(group_outputs))
        .route("/api/transport/ungroup", post(ungroup_outputs))
        .route("/api/queue/play_from_here", post(play_from_here))
        .route("/api/browse", post(browse))
        .route("/api/browse/load", post(browse_load))
        .route("/api/image/{key}", get(get_image))
        .route("/api/cache/stats", get(cache_stats))
        .route("/api/cache/clear", post(cache_clear))
        .fallback(serve_static)
        .with_state(state)
}

fn api_err(status: StatusCode, msg: impl Into<String>) -> Response {
    (status, Json(json!({ "error": msg.into() }))).into_response()
}

fn ok_or_err(res: Result<(), String>, err_status: StatusCode) -> Response {
    match res {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(msg) => api_err(err_status, msg),
    }
}

async fn health() -> impl IntoResponse {
    Json(json!({
        "ok": true,
        "version": env!("CARGO_PKG_VERSION"),
    }))
}

async fn get_state(State(state): State<AppState>) -> impl IntoResponse {
    Json(state.roon.snapshot().await)
}

async fn sse_events(
    State(state): State<AppState>,
) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    let rx = state.roon.subscribe_events();
    let initial = state.roon.snapshot().await;
    let roon = state.roon.clone();
    let shutdown = state.roon.shutdown_token();

    let first_stream = tokio_stream::once(Ok(Event::default().data(
        serde_json::to_string(&ServerEvent::Snapshot(initial)).unwrap_or_default(),
    )));

    let updates = futures_util::stream::unfold((BroadcastStream::new(rx), roon, shutdown), |(mut bs, roon, shutdown)| async move {
        let item = tokio::select! {
            biased;
            _ = shutdown.cancelled() => return None,
            next = bs.next() => next?,
        };
        let ev = match item {
            Ok(ev) => Event::default().data(serde_json::to_string(&ev).unwrap_or_default()),
            Err(BroadcastStreamRecvError::Lagged(_)) => {
                let snap = roon.snapshot().await;
                Event::default().data(
                    serde_json::to_string(&ServerEvent::Snapshot(snap)).unwrap_or_default(),
                )
            }
        };
        Some((Ok(ev), (bs, roon, shutdown)))
    });

    Sse::new(first_stream.chain(updates)).keep_alive(
        KeepAlive::new()
            .interval(Duration::from_secs(15))
            .text("ping"),
    )
}

#[derive(Deserialize)]
struct SetCoreReq {
    host: String,
    port: Option<u16>,
}

async fn set_core(State(state): State<AppState>, Json(req): Json<SetCoreReq>) -> Response {
    let default_port = req.port.unwrap_or(9330);
    let ep = match parse_core_address(&req.host, default_port) {
        Ok(ep) => ep,
        Err(msg) => return api_err(StatusCode::BAD_REQUEST, msg),
    };
    match state.roon.set_core_endpoint(ep.clone()).await {
        Ok(()) => Json(json!({ "ok": true, "core": ep })).into_response(),
        Err(msg) => api_err(StatusCode::INTERNAL_SERVER_ERROR, msg),
    }
}

async fn disconnect_core(State(state): State<AppState>) -> Response {
    ok_or_err(state.roon.disconnect_core().await, StatusCode::INTERNAL_SERVER_ERROR)
}

#[derive(Deserialize)]
struct SelectZoneReq {
    zone_id: String,
}

async fn select_zone(State(state): State<AppState>, Json(req): Json<SelectZoneReq>) -> Response {
    ok_or_err(state.roon.select_zone(req.zone_id).await, StatusCode::BAD_GATEWAY)
}

#[derive(Deserialize)]
struct ControlReq {
    zone_id: String,
    control: String,
}

async fn transport_control(State(state): State<AppState>, Json(req): Json<ControlReq>) -> Response {
    ok_or_err(
        state.roon.transport_control(&req.zone_id, &req.control).await,
        StatusCode::BAD_GATEWAY,
    )
}

#[derive(Deserialize)]
struct SeekReq {
    zone_id: String,
    how: Option<String>,
    seconds: i64,
}

async fn transport_seek(State(state): State<AppState>, Json(req): Json<SeekReq>) -> Response {
    let how = req.how.as_deref().unwrap_or("absolute");
    ok_or_err(
        state.roon.transport_seek(&req.zone_id, how, req.seconds).await,
        StatusCode::BAD_GATEWAY,
    )
}

#[derive(Deserialize)]
struct VolumeReq {
    output_id: String,
    how: Option<String>,
    value: f64,
}

async fn transport_volume(State(state): State<AppState>, Json(req): Json<VolumeReq>) -> Response {
    let how = req.how.as_deref().unwrap_or("absolute");
    ok_or_err(
        state.roon.transport_volume(&req.output_id, how, req.value).await,
        StatusCode::BAD_GATEWAY,
    )
}

#[derive(Deserialize)]
struct MuteReq {
    output_id: String,
    how: String,
}

async fn transport_mute(State(state): State<AppState>, Json(req): Json<MuteReq>) -> Response {
    ok_or_err(
        state.roon.transport_mute(&req.output_id, &req.how).await,
        StatusCode::BAD_GATEWAY,
    )
}

#[derive(Deserialize)]
struct SettingsReq {
    zone_id: String,
    shuffle: Option<bool>,
    auto_radio: Option<bool>,
    #[serde(rename = "loop")]
    loop_mode: Option<String>,
}

async fn transport_settings(
    State(state): State<AppState>,
    Json(req): Json<SettingsReq>,
) -> Response {
    ok_or_err(
        state
            .roon
            .transport_settings(&req.zone_id, req.shuffle, req.auto_radio, req.loop_mode)
            .await,
        StatusCode::BAD_GATEWAY,
    )
}

#[derive(Deserialize)]
struct GroupReq {
    output_ids: Vec<String>,
}

async fn group_outputs(State(state): State<AppState>, Json(req): Json<GroupReq>) -> Response {
    ok_or_err(state.roon.group_outputs(req.output_ids).await, StatusCode::BAD_GATEWAY)
}

async fn ungroup_outputs(State(state): State<AppState>, Json(req): Json<GroupReq>) -> Response {
    ok_or_err(state.roon.ungroup_outputs(req.output_ids).await, StatusCode::BAD_GATEWAY)
}

#[derive(Deserialize)]
struct PlayFromHereReq {
    zone_id: String,
    queue_item_id: i64,
}

async fn play_from_here(
    State(state): State<AppState>,
    Json(req): Json<PlayFromHereReq>,
) -> Response {
    ok_or_err(
        state.roon.play_from_here(&req.zone_id, req.queue_item_id).await,
        StatusCode::BAD_GATEWAY,
    )
}

async fn browse(State(state): State<AppState>, Json(payload): Json<Value>) -> Response {
    match state.roon.browse(payload).await {
        Ok(resp) => Json(resp).into_response(),
        Err(msg) => api_err(StatusCode::BAD_GATEWAY, msg),
    }
}

async fn browse_load(State(state): State<AppState>, Json(payload): Json<Value>) -> Response {
    match state.roon.browse_load(payload).await {
        Ok(resp) => Json(resp).into_response(),
        Err(msg) => api_err(StatusCode::BAD_GATEWAY, msg),
    }
}

async fn cache_stats(State(state): State<AppState>) -> impl IntoResponse {
    Json(state.roon.cache_stats().await)
}

async fn cache_clear(State(state): State<AppState>) -> impl IntoResponse {
    state.roon.clear_cache().await;
    Json(json!({ "ok": true }))
}

#[derive(Deserialize)]
struct ImageQuery {
    scale: Option<String>,
    w: Option<u32>,
    h: Option<u32>,
    format: Option<String>,
}

/// Canonicalizes square artwork requests into two cache-friendly tiers (320px thumb / 640px large)
/// so grid, hero, queue, dock, and stage share cache entries instead of fetching 7 duplicate sizes.
fn canonical_bucket(w: u32, h: u32) -> (u32, u32) {
    if w == h {
        let bucket = if w <= 400 { 320 } else { 640 };
        (bucket, bucket)
    } else {
        (w.clamp(32, 1600), h.clamp(32, 1600))
    }
}

async fn get_image(
    State(state): State<AppState>,
    Path(key): Path<String>,
    Query(q): Query<ImageQuery>,
    req_headers: HeaderMap,
) -> Response {
    let (scale, w, h) = match (q.w, q.h) {
        (Some(w), Some(h)) => {
            let (bw, bh) = canonical_bucket(w, h);
            (Some(q.scale.as_deref().unwrap_or("fit")), Some(bw), Some(bh))
        }
        (Some(w), None) => {
            let (bw, bh) = canonical_bucket(w, w);
            (Some(q.scale.as_deref().unwrap_or("fit")), Some(bw), Some(bh))
        }
        _ => (None, None, None),
    };

    let etag = format!(
        "\"art-{}-{}-{}x{}\"",
        key,
        scale.unwrap_or("orig"),
        w.unwrap_or(0),
        h.unwrap_or(0)
    );
    if let Some(inm) = req_headers.get(header::IF_NONE_MATCH).and_then(|v| v.to_str().ok()) {
        if inm == etag {
            let mut headers = HeaderMap::new();
            headers.insert(header::ETAG, etag.parse().unwrap());
            headers.insert(
                header::CACHE_CONTROL,
                "public, max-age=31536000, immutable".parse().unwrap(),
            );
            return (StatusCode::NOT_MODIFIED, headers).into_response();
        }
    }

    match state
        .roon
        .get_image(&key, scale, w, h, q.format.as_deref())
        .await
    {
        Ok(img) => {
            let mut headers = HeaderMap::new();
            if let Ok(ct) = img.content_type.parse() {
                headers.insert(header::CONTENT_TYPE, ct);
            }
            headers.insert(header::ETAG, etag.parse().unwrap());
            headers.insert(
                header::CACHE_CONTROL,
                "public, max-age=31536000, immutable".parse().unwrap(),
            );
            (StatusCode::OK, headers, (*img.bytes).clone()).into_response()
        }
        Err(msg) => api_err(StatusCode::NOT_FOUND, msg),
    }
}

fn asset_response(path: &str, data: Vec<u8>) -> Response {
    let content_type = if path == "manifest.json" {
        "application/manifest+json".to_string()
    } else {
        mime_guess::from_path(path)
            .first_or_octet_stream()
            .as_ref()
            .to_string()
    };
    let cache_control = if path == "manifest.json"
        || path == "sw.js"
        || path.ends_with(".png")
        || path.ends_with(".svg")
    {
        "no-cache"
    } else {
        "no-store"
    };
    let mut headers = HeaderMap::new();
    headers.insert(header::CONTENT_TYPE, content_type.parse().unwrap());
    headers.insert(header::CACHE_CONTROL, cache_control.parse().unwrap());
    (StatusCode::OK, headers, data).into_response()
}

async fn serve_static(uri: Uri) -> Response {
    let raw_path = uri.path().trim_start_matches('/');
    let path = if raw_path.is_empty() { "index.html" } else { raw_path };

    if let Some(asset) = WebAssets::get(path) {
        return asset_response(path, asset.data.into_owned());
    }
    if !path.starts_with("api/") {
        if let Some(index) = WebAssets::get("index.html") {
            return asset_response("index.html", index.data.into_owned());
        }
    }
    StatusCode::NOT_FOUND.into_response()
}
