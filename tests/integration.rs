use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use futures_util::{SinkExt, StreamExt};
use http_body_util::BodyExt;
use roon_remote::roon::manager::RoonManager;
use roon_remote::roon::moo::{MooMessage, MooVerb};
use roon_remote::roon::types::StateSnapshot;
use roon_remote::web::build_router;
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use tokio::net::TcpListener;
use tokio::time::{sleep, Duration};
use tokio_tungstenite::tungstenite::Message;
use tower::ServiceExt;

struct MockCoreStats {
    ping_answered: AtomicBool,
    image_requests: AtomicUsize,
    control_requests: AtomicUsize,
}

/// Spawns a realistic Mock Roon Core speaking MOO/1 over WebSocket.
async fn spawn_mock_core() -> (SocketAddr, Arc<MockCoreStats>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let stats = Arc::new(MockCoreStats {
        ping_answered: AtomicBool::new(false),
        image_requests: AtomicUsize::new(0),
        control_requests: AtomicUsize::new(0),
    });

    let stats_clone = stats.clone();
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let stats = stats_clone.clone();
            tokio::spawn(async move {
                let ws = tokio_tungstenite::accept_async(stream).await.unwrap();
                let (mut sink, mut source) = ws.split();

                while let Some(Ok(msg)) = source.next().await {
                    let bytes = match msg {
                        Message::Binary(b) => b.to_vec(),
                        Message::Text(t) => t.as_bytes().to_vec(),
                        Message::Close(_) => break,
                        _ => continue,
                    };
                    let moo = MooMessage::decode(&bytes).unwrap();

                    if moo.verb == MooVerb::Complete && moo.request_id == "ping-from-core-1" {
                        if moo.name == "Success" {
                            stats.ping_answered.store(true, Ordering::SeqCst);
                        }
                        continue;
                    }

                    match moo.name.as_str() {
                        "com.roonlabs.registry:1/info" => {
                            let reply = MooMessage::with_json(
                                MooVerb::Complete,
                                "Success",
                                &moo.request_id,
                                &json!({
                                    "core_id": "mock-core-uuid-1",
                                    "display_name": "Mock Studio ROCK",
                                    "display_version": "2.0 (build 1400)"
                                }),
                            )
                            .unwrap();
                            sink.send(Message::Binary(reply.encode().into())).await.unwrap();
                        }
                        "com.roonlabs.registry:1/register" => {
                            let reply = MooMessage::with_json(
                                MooVerb::Continue,
                                "Registered",
                                &moo.request_id,
                                &json!({
                                    "core_id": "mock-core-uuid-1",
                                    "display_name": "Mock Studio ROCK",
                                    "display_version": "2.0 (build 1400)",
                                    "token": "saved-mock-token-xyz"
                                }),
                            )
                            .unwrap();
                            sink.send(Message::Binary(reply.encode().into())).await.unwrap();

                            // Immediately test client's ping responder
                            let ping = MooMessage::new(
                                MooVerb::Request,
                                "com.roonlabs.ping:1/ping",
                                "ping-from-core-1",
                            );
                            sink.send(Message::Binary(ping.encode().into())).await.unwrap();
                        }
                        "com.roonlabs.transport:2/subscribe_zones" => {
                            let sub = MooMessage::with_json(
                                MooVerb::Continue,
                                "Subscribed",
                                &moo.request_id,
                                &json!({
                                    "zones": [{
                                        "zone_id": "zone-living",
                                        "display_name": "Living Room DAC",
                                        "state": "playing",
                                        "is_next_allowed": true,
                                        "is_previous_allowed": true,
                                        "is_pause_allowed": true,
                                        "is_play_allowed": false,
                                        "is_seek_allowed": true,
                                        "queue_items_remaining": 2,
                                        "queue_time_remaining": 400,
                                        "settings": { "loop": "disabled", "shuffle": false, "auto_radio": true },
                                        "now_playing": {
                                            "seek_position": 42,
                                            "length": 240,
                                            "image_key": "cover-abc",
                                            "three_line": {
                                                "line1": "So What",
                                                "line2": "Miles Davis",
                                                "line3": "Kind of Blue"
                                            }
                                        },
                                        "outputs": [{
                                            "output_id": "out-1",
                                            "zone_id": "zone-living",
                                            "display_name": "Living Room DAC",
                                            "can_group_with_output_ids": [],
                                            "volume": {
                                                "type": "number",
                                                "min": 0,
                                                "max": 100,
                                                "value": 55,
                                                "step": 1,
                                                "is_muted": false
                                            },
                                            "source_controls": []
                                        }]
                                    }]
                                }),
                            )
                            .unwrap();
                            sink.send(Message::Binary(sub.encode().into())).await.unwrap();
                        }
                        "com.roonlabs.transport:2/subscribe_queue" => {
                            let sub = MooMessage::with_json(
                                MooVerb::Continue,
                                "Subscribed",
                                &moo.request_id,
                                &json!({
                                    "items": [
                                        {
                                            "queue_item_id": 101,
                                            "length": 240,
                                            "image_key": "cover-abc",
                                            "three_line": { "line1": "So What", "line2": "Miles Davis", "line3": "Kind of Blue" }
                                        },
                                        {
                                            "queue_item_id": 102,
                                            "length": 310,
                                            "image_key": "cover-abc",
                                            "three_line": { "line1": "Freddie Freeloader", "line2": "Miles Davis", "line3": "Kind of Blue" }
                                        }
                                    ]
                                }),
                            )
                            .unwrap();
                            sink.send(Message::Binary(sub.encode().into())).await.unwrap();
                        }
                        "com.roonlabs.transport:2/control" => {
                            stats.control_requests.fetch_add(1, Ordering::SeqCst);
                            let reply = MooMessage::new(MooVerb::Complete, "Success", &moo.request_id);
                            sink.send(Message::Binary(reply.encode().into())).await.unwrap();
                        }
                        "com.roonlabs.browse:1/browse" => {
                            let reply = MooMessage::with_json(
                                MooVerb::Complete,
                                "Success",
                                &moo.request_id,
                                &json!({
                                    "action": "list",
                                    "list": {
                                        "title": "Albums",
                                        "count": 1,
                                        "level": 0,
                                        "hint": "list"
                                    }
                                }),
                            )
                            .unwrap();
                            sink.send(Message::Binary(reply.encode().into())).await.unwrap();
                        }
                        "com.roonlabs.browse:1/load" => {
                            let reply = MooMessage::with_json(
                                MooVerb::Complete,
                                "Success",
                                &moo.request_id,
                                &json!({
                                    "offset": 0,
                                    "items": [{
                                        "title": "Kind of Blue",
                                        "subtitle": "Miles Davis",
                                        "image_key": "cover-abc",
                                        "item_key": "album-1",
                                        "hint": "list"
                                    }],
                                    "list": {
                                        "title": "Albums",
                                        "count": 1,
                                        "level": 0
                                    }
                                }),
                            )
                            .unwrap();
                            sink.send(Message::Binary(reply.encode().into())).await.unwrap();
                        }
                        "com.roonlabs.image:1/get_image" => {
                            stats.image_requests.fetch_add(1, Ordering::SeqCst);
                            let mut reply = MooMessage::new(MooVerb::Complete, "Success", &moo.request_id);
                            reply.content_type = Some("image/jpeg".to_string());
                            reply.body = vec![0xFF, 0xD8, 0xFF, 0xD9];
                            sink.send(Message::Binary(reply.encode().into())).await.unwrap();
                        }
                        _ => {
                            let reply = MooMessage::new(MooVerb::Complete, "Success", &moo.request_id);
                            sink.send(Message::Binary(reply.encode().into())).await.unwrap();
                        }
                    }
                }
            });
        }
    });

    (addr, stats)
}

#[tokio::test]
async fn end_to_end_live_connect_transport_browse_and_cached_image() {
    let (core_addr, stats) = spawn_mock_core().await;

    let tmp_dir = std::env::temp_dir().join(format!("roon-remote-test-{}", uuid::Uuid::new_v4()));
    let config_path = tmp_dir.join("config.json");

    // Start daemon unconfigured (no restart needed when configuring via POST /api/core!)
    let roon = RoonManager::new(config_path.clone(), None, None, false).await;
    let app = build_router(roon.clone());

    // 1. Verify embedded PWA static assets are served
    let resp = app
        .clone()
        .oneshot(Request::builder().uri("/").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let html = String::from_utf8(resp.into_body().collect().await.unwrap().to_bytes().to_vec()).unwrap();
    assert!(html.contains("Roon Web Remote"));

    let resp = app
        .clone()
        .oneshot(Request::builder().uri("/manifest.json").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(
        resp.headers().get(header::CONTENT_TYPE).unwrap(),
        "application/manifest+json"
    );
    let manifest: Value =
        serde_json::from_slice(&resp.into_body().collect().await.unwrap().to_bytes()).unwrap();
    let icons = manifest["icons"].as_array().expect("manifest icons array");
    assert!(icons
        .iter()
        .any(|i| i["sizes"] == "192x192" && i["type"] == "image/png"));
    assert!(icons
        .iter()
        .any(|i| i["sizes"] == "512x512" && i["type"] == "image/png" && i["purpose"] == "any"));
    assert!(icons.iter().any(
        |i| i["sizes"] == "512x512" && i["type"] == "image/png" && i["purpose"] == "maskable"
    ));

    for icon_uri in [
        "/icon-180.png",
        "/icon-192.png",
        "/icon-512.png",
        "/icon-maskable-512.png",
    ] {
        let resp = app
            .clone()
            .oneshot(Request::builder().uri(icon_uri).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK, "missing {icon_uri}");
        assert_eq!(resp.headers().get(header::CONTENT_TYPE).unwrap(), "image/png");
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        assert!(bytes.starts_with(&[0x89, b'P', b'N', b'G']), "invalid PNG {icon_uri}");
    }

    // 2. Live-configure Core endpoint via HTTP API (no restart)
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/core")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    json!({ "host": core_addr.ip().to_string(), "port": core_addr.port() }).to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);

    // 3. Wait for live connection, zone subscription, queue subscription, and ping response
    let mut snapshot: Option<StateSnapshot> = None;
    for _ in 0..40 {
        sleep(Duration::from_millis(50)).await;
        let resp = app
            .clone()
            .oneshot(Request::builder().uri("/api/state").body(Body::empty()).unwrap())
            .await
            .unwrap();
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        let snap: StateSnapshot = serde_json::from_slice(&bytes).unwrap();
        if !snap.zones.is_empty() && !snap.queue.is_empty() && stats.ping_answered.load(Ordering::SeqCst) {
            snapshot = Some(snap);
            break;
        }
    }

    let snap = snapshot.expect("Daemon did not connect and sync zones/queue from Mock Core");
    assert_eq!(snap.zones.len(), 1);
    assert_eq!(snap.zones[0].display_name, "Living Room DAC");
    assert_eq!(snap.queue.len(), 2);
    assert!(stats.ping_answered.load(Ordering::SeqCst));

    // Verify token was persisted to config.json
    let saved_cfg = tokio::fs::read_to_string(&config_path).await.unwrap();
    assert!(saved_cfg.contains("saved-mock-token-xyz"));

    // 4. Transport command
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/transport/control")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(json!({ "zone_id": "zone-living", "control": "pause" }).to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(stats.control_requests.load(Ordering::SeqCst), 1);

    // 5. Browse + Load
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/browse")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(json!({ "hierarchy": "albums", "pop_all": true }).to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let browse_json: Value = serde_json::from_slice(&resp.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(browse_json["action"], "list");

    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/browse/load")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(json!({ "hierarchy": "albums", "level": 0, "offset": 0, "count": 10 }).to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let load_json: Value = serde_json::from_slice(&resp.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(load_json["items"][0]["title"], "Kind of Blue");

    // 6. Image proxy + canonical bucketing + ETag 304 (all thumb sizes share 1 MOO get_image call!)
    let mut last_etag = String::new();
    for uri in [
        "/api/image/cover-abc?scale=fit&w=320&h=320",
        "/api/image/cover-abc?scale=fit&w=128&h=128",
        "/api/image/cover-abc?scale=fit&w=360&h=360",
    ] {
        let resp = app
            .clone()
            .oneshot(Request::builder().uri(uri).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(
            resp.headers().get(header::CACHE_CONTROL).unwrap(),
            "public, max-age=31536000, immutable"
        );
        last_etag = resp.headers().get(header::ETAG).unwrap().to_str().unwrap().to_string();
        let body = resp.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(&body[..], &[0xFF, 0xD8, 0xFF, 0xD9]);
    }
    assert_eq!(stats.image_requests.load(Ordering::SeqCst), 1);

    // Verify ETag conditional 304 Not Modified
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/image/cover-abc?scale=fit&w=320&h=320")
                .header(header::IF_NONE_MATCH, last_etag)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::NOT_MODIFIED);

    // Verify cache stats endpoint
    let resp = app
        .clone()
        .oneshot(Request::builder().uri("/api/cache/stats").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let stats_json: Value = serde_json::from_slice(&resp.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert!(stats_json["memory_entries"].as_u64().unwrap() >= 1);

    roon.shutdown();
    let _ = tokio::fs::remove_dir_all(&tmp_dir).await;
}

#[tokio::test]
async fn live_switch_cancels_unreachable_backoff_and_streams_sse() {
    let (core_addr, _stats) = spawn_mock_core().await;

    let tmp_dir = std::env::temp_dir().join(format!("roon-remote-switch-{}", uuid::Uuid::new_v4()));
    let config_path = tmp_dir.join("config.json");

    // Start pointed at a closed port (enters error/backoff loop)
    let roon = RoonManager::new(
        config_path.clone(),
        None,
        Some(roon_remote::config::CoreEndpoint {
            host: "127.0.0.1".into(),
            port: 1,
        }),
        false,
    )
    .await;
    let app = build_router(roon.clone());

    sleep(Duration::from_millis(120)).await;

    // Switch live to the working Mock Core; must cancel backoff immediately without restart
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/core")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    json!({ "host": format!("{}:{}", core_addr.ip(), core_addr.port()) }).to_string(),
                ))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);

    // Should connect well within 1s
    let mut connected = false;
    for _ in 0..20 {
        sleep(Duration::from_millis(40)).await;
        let snap = roon.snapshot().await;
        if matches!(snap.connection, roon_remote::roon::types::ConnectionState::Connected { .. }) {
            connected = true;
            break;
        }
    }
    assert!(connected, "Live Core switch did not cancel backoff and connect promptly");

    // Verify SSE endpoint streams an initial snapshot frame
    let resp = app
        .clone()
        .oneshot(Request::builder().uri("/api/events").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let ct = resp.headers().get(header::CONTENT_TYPE).unwrap().to_str().unwrap();
    assert!(ct.starts_with("text/event-stream"));
    let first_chunk = resp.into_body().frame().await.unwrap().unwrap().into_data().unwrap();
    let chunk_str = String::from_utf8(first_chunk.to_vec()).unwrap();
    assert!(chunk_str.contains("\"type\":\"snapshot\""));
    assert!(chunk_str.contains("Mock Studio ROCK"));

    roon.shutdown();
    let _ = tokio::fs::remove_dir_all(&tmp_dir).await;
}

