use crate::config::{AppConfig, CoreEndpoint};
use crate::image_cache::{CacheStats, CachedImage, ImageCache};
use crate::roon::moo::{MooClient, MooVerb};
use crate::roon::sood;
use crate::roon::types::*;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tokio::sync::{broadcast, Mutex, Notify, RwLock, Semaphore};
use tokio::time::{sleep, Duration};
use tokio_util::sync::CancellationToken;
use tracing::{debug, info, warn};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(12);
const IMAGE_TIMEOUT: Duration = Duration::from_secs(15);

pub struct RoonManager {
    config_path: PathBuf,
    config: RwLock<AppConfig>,
    connection: RwLock<ConnectionState>,
    discovered: RwLock<HashMap<String, DiscoveredCore>>,
    zones: RwLock<HashMap<String, Zone>>,
    queue_state: RwLock<(Option<String>, Vec<QueueItem>)>,
    client: RwLock<Option<MooClient>>,
    events_tx: broadcast::Sender<ServerEvent>,
    image_cache: Arc<ImageCache>,
    prefetch_sem: Arc<Semaphore>,

    shutdown: CancellationToken,
    attempt_cancel: Mutex<CancellationToken>,
    config_changed: Notify,
    queue_sub_cancel: Mutex<Option<CancellationToken>>,
    queue_sub_seq: AtomicU64,
    enable_sood: bool,
}

impl RoonManager {
    pub async fn new(
        config_path: PathBuf,
        cache_dir: Option<PathBuf>,
        initial_core_override: Option<CoreEndpoint>,
        enable_sood: bool,
    ) -> Arc<Self> {
        let mut cfg = AppConfig::load(&config_path).await;
        if let Some(ep) = initial_core_override {
            cfg.core = Some(ep);
        }

        let (events_tx, _) = broadcast::channel(128);
        let mgr = Arc::new(Self {
            config_path,
            config: RwLock::new(cfg),
            connection: RwLock::new(ConnectionState::Unconfigured),
            discovered: RwLock::new(HashMap::new()),
            zones: RwLock::new(HashMap::new()),
            queue_state: RwLock::new((None, Vec::new())),
            client: RwLock::new(None),
            events_tx,
            image_cache: Arc::new(ImageCache::new(
                128 * 1024 * 1024,
                cache_dir,
                512 * 1024 * 1024,
            )),
            prefetch_sem: Arc::new(Semaphore::new(4)),
            shutdown: CancellationToken::new(),
            attempt_cancel: Mutex::new(CancellationToken::new()),
            config_changed: Notify::new(),
            queue_sub_cancel: Mutex::new(None),
            queue_sub_seq: AtomicU64::new(1),
            enable_sood,
        });

        mgr.start_background_tasks();
        mgr
    }

    pub fn shutdown(&self) {
        self.shutdown.cancel();
        self.config_changed.notify_waiters();
    }

    pub fn shutdown_token(&self) -> CancellationToken {
        self.shutdown.clone()
    }

    pub fn subscribe_events(&self) -> broadcast::Receiver<ServerEvent> {
        self.events_tx.subscribe()
    }

    fn emit(&self, event: ServerEvent) {
        let _ = self.events_tx.send(event);
    }

    pub async fn snapshot(&self) -> StateSnapshot {
        let connection = self.connection.read().await.clone();
        let discovered_cores = self.sorted_discovered().await;
        let zones = self.sorted_zones().await;
        let selected_zone_id = self.config.read().await.last_zone_id.clone();
        let (queue_zone_id, queue) = self.queue_state.read().await.clone();

        StateSnapshot {
            connection,
            discovered_cores,
            zones,
            selected_zone_id,
            queue_zone_id,
            queue,
        }
    }

    async fn sorted_discovered(&self) -> Vec<DiscoveredCore> {
        let mut list: Vec<DiscoveredCore> = self.discovered.read().await.values().cloned().collect();
        list.sort_by(|a, b| a.name.cmp(&b.name).then(a.host.cmp(&b.host)));
        list
    }

    async fn sorted_zones(&self) -> Vec<Zone> {
        let mut list: Vec<Zone> = self.zones.read().await.values().cloned().collect();
        list.sort_by(|a, b| {
            a.display_name
                .to_lowercase()
                .cmp(&b.display_name.to_lowercase())
                .then(a.zone_id.cmp(&b.zone_id))
        });
        list
    }

    async fn set_connection_state(&self, state: ConnectionState) {
        *self.connection.write().await = state.clone();
        self.emit(ServerEvent::Connection { connection: state });
    }

    /// Immediately updates target Core endpoint, persists config, cancels any in-flight
    /// connection/backoff loop, and connects live without restarting the daemon.
    pub async fn set_core_endpoint(&self, endpoint: CoreEndpoint) -> Result<(), String> {
        {
            let mut cfg = self.config.write().await;
            cfg.core = Some(endpoint);
            cfg.save(&self.config_path)
                .await
                .map_err(|e| format!("Failed to save config: {e}"))?;
        }
        self.trigger_reconnect().await;
        Ok(())
    }

    pub async fn disconnect_core(&self) -> Result<(), String> {
        {
            let mut cfg = self.config.write().await;
            cfg.core = None;
            cfg.save(&self.config_path)
                .await
                .map_err(|e| format!("Failed to save config: {e}"))?;
        }
        self.trigger_reconnect().await;
        Ok(())
    }

    async fn trigger_reconnect(&self) {
        let mut guard = self.attempt_cancel.lock().await;
        guard.cancel();
        *guard = CancellationToken::new();
        self.config_changed.notify_waiters();
    }

    fn start_background_tasks(self: &Arc<Self>) {
        // 1. Optional SOOD UDP discovery (non-blocking, event-driven)
        if self.enable_sood {
            let mgr = Arc::clone(self);
            let cancel = self.shutdown.clone();
            tokio::spawn(async move {
                let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<DiscoveredCore>();
                let disc_cancel = cancel.clone();
                tokio::spawn(async move {
                    sood::run_discovery(disc_cancel, move |core| {
                        let _ = tx.send(core);
                    })
                    .await;
                });

                while let Some(core) = rx.recv().await {
                    let changed = {
                        let mut map = mgr.discovered.write().await;
                        let prev = map.insert(core.unique_id.clone(), core.clone());
                        prev.as_ref() != Some(&core)
                    };
                    if changed {
                        info!(
                            "SOOD discovered Roon Core '{}' at {}:{}",
                            core.name, core.host, core.port
                        );
                        let cores = mgr.sorted_discovered().await;
                        mgr.emit(ServerEvent::Discovered { cores });

                        // If no Core is configured yet, auto-connect to the first discovered Core!
                        let should_autoconnect = mgr.config.read().await.core.is_none();
                        if should_autoconnect {
                            let _ = mgr
                                .set_core_endpoint(CoreEndpoint {
                                    host: core.host.clone(),
                                    port: core.port,
                                })
                                .await;
                        }
                    }
                }
            });
        }

        // 2. Core connection supervisor
        let mgr = Arc::clone(self);
        tokio::spawn(async move {
            mgr.connection_supervisor().await;
        });
    }

    async fn connection_supervisor(self: Arc<Self>) {
        let mut backoff_secs = 1u64;

        loop {
            if self.shutdown.is_cancelled() {
                break;
            }

            let attempt_cancel = {
                let guard = self.attempt_cancel.lock().await;
                guard.child_token()
            };
            let shutdown_tok = self.shutdown.clone();

            let endpoint = self.config.read().await.core.clone();
            let Some(endpoint) = endpoint else {
                self.clear_session_state().await;
                self.set_connection_state(ConnectionState::Unconfigured)
                    .await;
                tokio::select! {
                    _ = shutdown_tok.cancelled() => break,
                    _ = self.config_changed.notified() => {
                        backoff_secs = 1;
                        continue;
                    }
                }
            };

            self.set_connection_state(ConnectionState::Connecting {
                host: endpoint.host.clone(),
                port: endpoint.port,
            })
            .await;

            let session_cancel = CancellationToken::new();
            let session_cancel_clone = session_cancel.clone();
            let cancel_watcher = tokio::spawn({
                let shutdown = shutdown_tok.clone();
                let attempt = attempt_cancel.clone();
                async move {
                    tokio::select! {
                        _ = shutdown.cancelled() => session_cancel_clone.cancel(),
                        _ = attempt.cancelled() => session_cancel_clone.cancel(),
                    }
                }
            });

            let run_result = self
                .run_single_session(&endpoint, session_cancel.clone())
                .await;
            cancel_watcher.abort();
            self.clear_session_state().await;

            if shutdown_tok.is_cancelled() {
                break;
            }
            if attempt_cancel.is_cancelled() {
                // User changed endpoint; immediately loop with zero backoff
                backoff_secs = 1;
                continue;
            }

            match run_result {
                Ok(()) => {
                    info!("Disconnected from Roon Core {}:{}; reconnecting...", endpoint.host, endpoint.port);
                    backoff_secs = 1;
                }
                Err(err) => {
                    warn!(
                        "Roon Core {}:{} connection error: {err}",
                        endpoint.host, endpoint.port
                    );
                    self.set_connection_state(ConnectionState::Error {
                        host: endpoint.host.clone(),
                        port: endpoint.port,
                        message: err,
                    })
                    .await;
                }
            }

            // Cancellable backoff sleep
            tokio::select! {
                _ = shutdown_tok.cancelled() => break,
                _ = attempt_cancel.cancelled() => {
                    backoff_secs = 1;
                }
                _ = sleep(Duration::from_secs(backoff_secs)) => {
                    backoff_secs = (backoff_secs * 2).min(5);
                }
            }
        }
    }

    async fn clear_session_state(&self) {
        if let Some(prev) = self.client.write().await.take() {
            prev.close();
        }
        if let Some(q_cancel) = self.queue_sub_cancel.lock().await.take() {
            q_cancel.cancel();
        }
        self.zones.write().await.clear();
        *self.queue_state.write().await = (None, Vec::new());
        self.emit(ServerEvent::Zones { zones: Vec::new() });
    }

    async fn run_single_session(
        self: &Arc<Self>,
        endpoint: &CoreEndpoint,
        cancel: CancellationToken,
    ) -> Result<(), String> {
        let ws_url = endpoint.ws_url();
        info!("Connecting to Roon Core at {ws_url}");
        let client = MooClient::connect(&ws_url, cancel.clone())
            .await
            .map_err(|e| e.to_string())?;

        // 1. Registry info
        let info: RegistryInfo = client
            .request_json("com.roonlabs.registry:1/info", None, REQUEST_TIMEOUT)
            .await
            .map_err(|e| format!("Registry info failed: {e}"))?;

        info!(
            "Reached Roon Core '{}' (id={}, v{})",
            info.display_name, info.core_id, info.display_version
        );

        let (ext_id, saved_token) = {
            let cfg = self.config.read().await;
            (cfg.extension_id.clone(), cfg.tokens.get(&info.core_id).cloned())
        };

        // 2. Register extension (single-step approval; no RoonAccess settings gate!)
        let mut reg_payload = json!({
            "extension_id": ext_id,
            "display_name": "Roon Web Remote",
            "display_version": env!("CARGO_PKG_VERSION"),
            "publisher": "Roon Web Remote",
            "email": "roon-remote@localhost",
            "required_services": [
                "com.roonlabs.transport:2",
                "com.roonlabs.browse:1",
                "com.roonlabs.image:1"
            ],
            "optional_services": [],
            "provided_services": [
                "com.roonlabs.ping:1"
            ]
        });
        if let Some(tok) = saved_token {
            reg_payload["token"] = Value::String(tok);
        } else {
            self.set_connection_state(ConnectionState::AwaitingApproval {
                host: endpoint.host.clone(),
                port: endpoint.port,
                core_id: info.core_id.clone(),
                core_name: info.display_name.clone(),
                core_version: info.display_version.clone(),
            })
            .await;
        }

        let mut reg_rx = client
            .subscribe("com.roonlabs.registry:1/register", Some(&reg_payload))
            .await
            .map_err(|e| format!("Register request failed: {e}"))?;

        // If a saved token was revoked, Core won't respond immediately; after 1.5s switch UI to AwaitingApproval
        let awaiting_timer = sleep(Duration::from_millis(1500));
        tokio::pin!(awaiting_timer);
        let mut notified_waiting = false;

        let reg = loop {
            tokio::select! {
                _ = cancel.cancelled() => return Ok(()),
                _ = &mut awaiting_timer, if !notified_waiting => {
                    notified_waiting = true;
                    self.set_connection_state(ConnectionState::AwaitingApproval {
                        host: endpoint.host.clone(),
                        port: endpoint.port,
                        core_id: info.core_id.clone(),
                        core_name: info.display_name.clone(),
                        core_version: info.display_version.clone(),
                    }).await;
                }
                msg = reg_rx.recv() => {
                    match msg {
                        Some(m) if m.name == "Registered" => {
                            let parsed: RegisteredPayload = m.json_body()
                                .map_err(|e| format!("Invalid Registered payload: {e}"))?;
                            break parsed;
                        }
                        Some(m) if m.verb == MooVerb::Complete && m.name != "Success" => {
                            return Err(format!("Registration rejected: {} {}", m.name, m.body_as_lossy_string()));
                        }
                        Some(_) => continue,
                        None => return Err("Connection closed while awaiting Roon extension approval".into()),
                    }
                }
            }
        };

        // Persist received token keyed by core_id
        {
            let mut cfg = self.config.write().await;
            cfg.tokens.insert(reg.core_id.clone(), reg.token.clone());
            if let Err(err) = cfg.save(&self.config_path).await {
                warn!("Failed to persist Roon token: {err}");
            }
        }

        *self.client.write().await = Some(client.clone());
        self.set_connection_state(ConnectionState::Connected {
            host: endpoint.host.clone(),
            port: endpoint.port,
            core_id: reg.core_id.clone(),
            core_name: reg.display_name.clone(),
            core_version: reg.display_version.clone(),
        })
        .await;
        info!("Registered with Roon Core '{}'", reg.display_name);

        // 3. Subscribe to transport zones
        let mut zones_rx = client
            .subscribe(
                "com.roonlabs.transport:2/subscribe_zones",
                Some(&json!({ "subscription_key": "zones-1" })),
            )
            .await
            .map_err(|e| format!("subscribe_zones failed: {e}"))?;

        loop {
            tokio::select! {
                _ = cancel.cancelled() => break,
                _ = client.wait_closed() => break,
                reg_evt = reg_rx.recv() => {
                    match reg_evt {
                        Some(m) if m.name == "Unregistered" => {
                            info!("Extension was unregistered on Core");
                            return Err("Extension disabled in Roon Settings → Extensions".into());
                        }
                        None => break,
                        _ => {}
                    }
                }
                zone_msg = zones_rx.recv() => {
                    match zone_msg {
                        Some(m) => {
                            if m.name == "Subscribed" || m.name == "Changed" {
                                match m.json_body::<ZonesSubscriptionEvent>() {
                                    Ok(evt) => self.apply_zones_event(evt).await,
                                    Err(err) => warn!("Failed to parse zone event: {err}"),
                                }
                            } else if m.verb == MooVerb::Complete {
                                debug!("Zones subscription ended: {}", m.name);
                                break;
                            }
                        }
                        None => break,
                    }
                }
            }
        }

        Ok(())
    }

    async fn apply_zones_event(self: &Arc<Self>, evt: ZonesSubscriptionEvent) {
        let mut full_zones_changed = false;

        {
            let mut map = self.zones.write().await;
            if let Some(zones) = evt.zones {
                map.clear();
                for z in zones {
                    map.insert(z.zone_id.clone(), z);
                }
                full_zones_changed = true;
            }
            if let Some(added) = evt.zones_added {
                for z in added {
                    map.insert(z.zone_id.clone(), z);
                }
                full_zones_changed = true;
            }
            if let Some(changed) = evt.zones_changed {
                for z in changed {
                    map.insert(z.zone_id.clone(), z);
                }
                full_zones_changed = true;
            }
            if let Some(removed) = evt.zones_removed {
                for id in removed {
                    map.remove(&id);
                }
                full_zones_changed = true;
            }
            if let Some(ref seeks) = evt.zones_seek_changed {
                for s in seeks {
                    if let Some(z) = map.get_mut(&s.zone_id) {
                        z.queue_time_remaining = s.queue_time_remaining;
                        if let Some(ref mut np) = z.now_playing {
                            np.seek_position = s.seek_position;
                        }
                    }
                }
            }
        }

        if full_zones_changed {
            let zones = self.sorted_zones().await;
            self.emit(ServerEvent::Zones {
                zones: zones.clone(),
            });
            self.ensure_queue_subscription(&zones).await;
        }

        if let Some(seeks) = evt.zones_seek_changed {
            if !seeks.is_empty() {
                self.emit(ServerEvent::Seek { updates: seeks });
            }
        }
    }

    async fn ensure_queue_subscription(self: &Arc<Self>, zones: &[Zone]) {
        let current_q_zone = self.queue_state.read().await.0.clone();
        if let Some(ref qz) = current_q_zone {
            if zones.iter().any(|z| &z.zone_id == qz) {
                return;
            }
        }

        // Pick last_zone_id if available, else first playing zone, else first zone
        let preferred = self.config.read().await.last_zone_id.clone();
        let chosen = preferred
            .filter(|id| zones.iter().any(|z| &z.zone_id == id))
            .or_else(|| {
                zones
                    .iter()
                    .find(|z| z.state == "playing")
                    .map(|z| z.zone_id.clone())
            })
            .or_else(|| zones.first().map(|z| z.zone_id.clone()));

        if let Some(zone_id) = chosen {
            let _ = self.select_zone(zone_id).await;
        }
    }

    pub async fn select_zone(self: &Arc<Self>, zone_id: String) -> Result<(), String> {
        {
            let mut cfg = self.config.write().await;
            if cfg.last_zone_id.as_deref() != Some(zone_id.as_str()) {
                cfg.last_zone_id = Some(zone_id.clone());
                let _ = cfg.save(&self.config_path).await;
            }
        }

        let current_q_zone = self.queue_state.read().await.0.clone();
        if current_q_zone.as_deref() == Some(zone_id.as_str()) {
            return Ok(());
        }

        // Cancel previous queue subscription
        if let Some(prev) = self.queue_sub_cancel.lock().await.take() {
            prev.cancel();
        }

        let client = match self.client.read().await.clone() {
            Some(c) if !c.is_closed() => c,
            _ => return Ok(()),
        };

        let cancel = CancellationToken::new();
        *self.queue_sub_cancel.lock().await = Some(cancel.clone());

        let seq = self.queue_sub_seq.fetch_add(1, Ordering::Relaxed);
        let sub_key = format!("queue-{seq}");
        *self.queue_state.write().await = (Some(zone_id.clone()), Vec::new());

        let mgr = Arc::clone(self);
        tokio::spawn(async move {
            let rx_res = client
                .subscribe(
                    "com.roonlabs.transport:2/subscribe_queue",
                    Some(&json!({
                        "zone_or_output_id": zone_id,
                        "max_item_count": 200,
                        "subscription_key": sub_key,
                    })),
                )
                .await;

            let mut rx = match rx_res {
                Ok(r) => r,
                Err(err) => {
                    debug!("subscribe_queue failed for {zone_id}: {err}");
                    return;
                }
            };

            loop {
                tokio::select! {
                    _ = cancel.cancelled() => {
                        let _ = client.request(
                            "com.roonlabs.transport:2/unsubscribe_queue",
                            Some(&json!({ "subscription_key": sub_key })),
                            Duration::from_secs(2),
                        ).await;
                        break;
                    }
                    msg = rx.recv() => {
                        let Some(m) = msg else { break };
                        if m.name == "Subscribed" || m.name == "Changed" {
                            if let Ok(evt) = m.json_body::<QueueSubscriptionEvent>() {
                                let updated = {
                                    let mut guard = mgr.queue_state.write().await;
                                    if guard.0.as_deref() != Some(zone_id.as_str()) {
                                        break;
                                    }
                                    if let Some(items) = evt.items {
                                        guard.1 = items;
                                    }
                                    if let Some(changes) = evt.changes {
                                        for ch in changes {
                                            match ch.operation.as_str() {
                                                "remove" => {
                                                    let count = ch.count.unwrap_or(0);
                                                    let start = ch.index.min(guard.1.len());
                                                    let end = (start + count).min(guard.1.len());
                                                    guard.1.drain(start..end);
                                                }
                                                "insert" => {
                                                    let idx = ch.index.min(guard.1.len());
                                                    if let Some(items) = ch.items {
                                                        guard.1.splice(idx..idx, items);
                                                    }
                                                }
                                                _ => {}
                                            }
                                        }
                                    }
                                    guard.1.clone()
                                };
                                mgr.emit(ServerEvent::Queue {
                                    zone_id: zone_id.clone(),
                                    items: updated,
                                });
                            }
                        } else if m.verb == MooVerb::Complete {
                            break;
                        }
                    }
                }
            }
        });

        Ok(())
    }

    async fn require_client(&self) -> Result<MooClient, String> {
        self.client
            .read()
            .await
            .clone()
            .filter(|c| !c.is_closed())
            .ok_or_else(|| "Not connected to a Roon Core".to_string())
    }

    // ---- Transport Commands ----

    async fn transport_cmd(&self, method: &str, body: Value) -> Result<(), String> {
        let client = self.require_client().await?;
        client
            .request(
                &format!("com.roonlabs.transport:2/{method}"),
                Some(&body),
                REQUEST_TIMEOUT,
            )
            .await
            .map(|_| ())
            .map_err(|e| e.to_string())
    }

    pub async fn transport_control(&self, zone_id: &str, control: &str) -> Result<(), String> {
        self.transport_cmd("control", json!({ "zone_or_output_id": zone_id, "control": control }))
            .await
    }

    pub async fn transport_seek(&self, zone_id: &str, how: &str, seconds: i64) -> Result<(), String> {
        self.transport_cmd("seek", json!({ "zone_or_output_id": zone_id, "how": how, "seconds": seconds }))
            .await
    }

    pub async fn transport_volume(&self, output_id: &str, how: &str, value: f64) -> Result<(), String> {
        self.transport_cmd("change_volume", json!({ "output_id": output_id, "how": how, "value": value }))
            .await
    }

    pub async fn transport_mute(&self, output_id: &str, how: &str) -> Result<(), String> {
        self.transport_cmd("mute", json!({ "output_id": output_id, "how": how }))
            .await
    }

    pub async fn transport_settings(
        &self,
        zone_id: &str,
        shuffle: Option<bool>,
        auto_radio: Option<bool>,
        loop_mode: Option<String>,
    ) -> Result<(), String> {
        let mut body = json!({ "zone_or_output_id": zone_id });
        if let Some(v) = shuffle {
            body["shuffle"] = json!(v);
        }
        if let Some(v) = auto_radio {
            body["auto_radio"] = json!(v);
        }
        if let Some(v) = loop_mode {
            body["loop"] = json!(v);
        }
        self.transport_cmd("change_settings", body).await
    }

    pub async fn group_outputs(&self, output_ids: Vec<String>) -> Result<(), String> {
        self.transport_cmd("group_outputs", json!({ "output_ids": output_ids }))
            .await
    }

    pub async fn ungroup_outputs(&self, output_ids: Vec<String>) -> Result<(), String> {
        self.transport_cmd("ungroup_outputs", json!({ "output_ids": output_ids }))
            .await
    }

    pub async fn play_from_here(&self, zone_id: &str, queue_item_id: i64) -> Result<(), String> {
        self.transport_cmd(
            "play_from_here",
            json!({ "zone_or_output_id": zone_id, "queue_item_id": queue_item_id }),
        )
        .await
    }

    // ---- Browse API ----

    pub async fn browse(&self, payload: Value) -> Result<BrowseResponse, String> {
        let client = self.require_client().await?;
        client
            .request_json(
                "com.roonlabs.browse:1/browse",
                Some(&payload),
                REQUEST_TIMEOUT,
            )
            .await
            .map_err(|e| e.to_string())
    }

    pub async fn browse_load(self: &Arc<Self>, payload: Value) -> Result<LoadResponse, String> {
        let client = self.require_client().await?;
        let resp: LoadResponse = client
            .request_json(
                "com.roonlabs.browse:1/load",
                Some(&payload),
                REQUEST_TIMEOUT,
            )
            .await
            .map_err(|e| e.to_string())?;

        // Background-warm uncached 320px thumbnails for normal browse pages (skip bulk metadata index loads)
        if resp.items.len() <= 100 {
            let mut keys = Vec::new();
            let mut seen = HashSet::new();
            if let Some(ref list) = resp.list {
                if let Some(ref k) = list.image_key {
                    if seen.insert(k.clone()) {
                        keys.push(k.clone());
                    }
                }
            }
            for item in &resp.items {
                if let Some(ref k) = item.image_key {
                    if seen.insert(k.clone()) {
                        keys.push(k.clone());
                    }
                }
            }
            if !keys.is_empty() {
                self.prefetch_images(keys, 320);
            }
        }

        Ok(resp)
    }

    /// Low-priority background artwork prefetcher (skips anything already in RAM or disk cache).
    pub fn prefetch_images(self: &Arc<Self>, image_keys: Vec<String>, size: u32) {
        let mgr = Arc::clone(self);
        tokio::spawn(async move {
            for key in image_keys {
                if mgr.shutdown.is_cancelled() {
                    break;
                }
                let cache_key = format!("{key}|fit|{size}x{size}|image/jpeg");
                if mgr.image_cache.has(&cache_key).await {
                    continue;
                }
                let Ok(permit) = mgr.prefetch_sem.clone().acquire_owned().await else {
                    break;
                };
                let mgr_task = Arc::clone(&mgr);
                tokio::spawn(async move {
                    let _permit = permit;
                    let _ = mgr_task
                        .get_image(&key, Some("fit"), Some(size), Some(size), Some("image/jpeg"))
                        .await;
                });
            }
        });
    }

    pub async fn cache_stats(&self) -> CacheStats {
        self.image_cache.stats().await
    }

    pub async fn clear_cache(&self) {
        self.image_cache.clear().await;
    }

    // ---- Image API (cache-first RAM + disk + singleflight deduped) ----

    pub async fn get_image(
        &self,
        image_key: &str,
        scale: Option<&str>,
        width: Option<u32>,
        height: Option<u32>,
        format: Option<&str>,
    ) -> Result<CachedImage, String> {
        let scale_str = scale.unwrap_or("orig");
        let w = width.unwrap_or(0);
        let h = height.unwrap_or(0);
        let fmt = format.unwrap_or("image/jpeg");
        let cache_key = format!("{image_key}|{scale_str}|{w}x{h}|{fmt}");

        let mut req = json!({
            "image_key": image_key,
            "format": fmt,
        });
        if let (Some(sc), Some(width), Some(height)) = (scale, width, height) {
            req["scale"] = json!(sc);
            req["width"] = json!(width);
            req["height"] = json!(height);
        }

        self.image_cache
            .get_or_fetch(cache_key, || async move {
                let client = self.require_client().await?;
                let msg = client
                    .request("com.roonlabs.image:1/get_image", Some(&req), IMAGE_TIMEOUT)
                    .await
                    .map_err(|e| e.to_string())?;
                let content_type = msg
                    .content_type
                    .unwrap_or_else(|| "image/jpeg".to_string());
                Ok(CachedImage {
                    content_type,
                    bytes: Arc::new(msg.body),
                })
            })
            .await
    }
}
