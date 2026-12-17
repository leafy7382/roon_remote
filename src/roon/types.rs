use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DiscoveredCore {
    pub unique_id: String,
    pub name: String,
    pub host: String,
    pub port: u16,
    #[serde(default)]
    pub display_version: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum ConnectionState {
    Unconfigured,
    Connecting {
        host: String,
        port: u16,
    },
    AwaitingApproval {
        host: String,
        port: u16,
        core_id: String,
        core_name: String,
        core_version: String,
    },
    Connected {
        host: String,
        port: u16,
        core_id: String,
        core_name: String,
        core_version: String,
    },
    Error {
        host: String,
        port: u16,
        message: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RegistryInfo {
    pub core_id: String,
    pub display_name: String,
    pub display_version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RegisteredPayload {
    pub core_id: String,
    pub display_name: String,
    pub display_version: String,
    pub token: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ThreeLine {
    #[serde(default)]
    pub line1: String,
    #[serde(default)]
    pub line2: String,
    #[serde(default)]
    pub line3: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TwoLine {
    #[serde(default)]
    pub line1: String,
    #[serde(default)]
    pub line2: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OneLine {
    #[serde(default)]
    pub line1: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NowPlaying {
    #[serde(default)]
    pub seek_position: Option<i64>,
    #[serde(default)]
    pub length: Option<i64>,
    #[serde(default)]
    pub one_line: Option<OneLine>,
    #[serde(default)]
    pub two_line: Option<TwoLine>,
    #[serde(default)]
    pub three_line: Option<ThreeLine>,
    #[serde(default)]
    pub image_key: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Volume {
    #[serde(rename = "type", default)]
    pub kind: String,
    #[serde(default)]
    pub min: Option<f64>,
    #[serde(default)]
    pub max: Option<f64>,
    #[serde(default)]
    pub value: Option<f64>,
    #[serde(default)]
    pub step: Option<f64>,
    #[serde(default)]
    pub is_muted: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Output {
    pub output_id: String,
    pub zone_id: String,
    #[serde(default)]
    pub can_group_with_output_ids: Vec<String>,
    pub display_name: String,
    #[serde(default)]
    pub volume: Option<Volume>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ZoneSettings {
    #[serde(default)]
    pub r#loop: String,
    #[serde(default)]
    pub shuffle: bool,
    #[serde(default)]
    pub auto_radio: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Zone {
    pub zone_id: String,
    pub display_name: String,
    #[serde(default)]
    pub outputs: Vec<Output>,
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub is_next_allowed: bool,
    #[serde(default)]
    pub is_previous_allowed: bool,
    #[serde(default)]
    pub is_pause_allowed: bool,
    #[serde(default)]
    pub is_play_allowed: bool,
    #[serde(default)]
    pub is_seek_allowed: bool,
    #[serde(default)]
    pub queue_time_remaining: Option<i64>,
    #[serde(default)]
    pub settings: Option<ZoneSettings>,
    #[serde(default)]
    pub now_playing: Option<NowPlaying>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ZoneSeekChange {
    pub zone_id: String,
    #[serde(default)]
    pub queue_time_remaining: Option<i64>,
    #[serde(default)]
    pub seek_position: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ZonesSubscriptionEvent {
    #[serde(default)]
    pub zones: Option<Vec<Zone>>,
    #[serde(default)]
    pub zones_added: Option<Vec<Zone>>,
    #[serde(default)]
    pub zones_changed: Option<Vec<Zone>>,
    #[serde(default)]
    pub zones_removed: Option<Vec<String>>,
    #[serde(default)]
    pub zones_seek_changed: Option<Vec<ZoneSeekChange>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QueueItem {
    pub queue_item_id: i64,
    #[serde(default)]
    pub length: Option<i64>,
    #[serde(default)]
    pub image_key: Option<String>,
    #[serde(default)]
    pub one_line: Option<OneLine>,
    #[serde(default)]
    pub two_line: Option<TwoLine>,
    #[serde(default)]
    pub three_line: Option<ThreeLine>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QueueChange {
    pub operation: String,
    pub index: usize,
    #[serde(default)]
    pub count: Option<usize>,
    #[serde(default)]
    pub items: Option<Vec<QueueItem>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QueueSubscriptionEvent {
    #[serde(default)]
    pub items: Option<Vec<QueueItem>>,
    #[serde(default)]
    pub changes: Option<Vec<QueueChange>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BrowseInputPrompt {
    pub prompt: String,
    pub action: String,
    #[serde(default)]
    pub value: Option<String>,
    #[serde(default)]
    pub is_password: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BrowseItem {
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub subtitle: Option<String>,
    #[serde(default)]
    pub image_key: Option<String>,
    #[serde(default)]
    pub item_key: Option<String>,
    #[serde(default)]
    pub hint: Option<String>,
    #[serde(default)]
    pub input_prompt: Option<BrowseInputPrompt>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BrowseList {
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub subtitle: Option<String>,
    #[serde(default)]
    pub image_key: Option<String>,
    #[serde(default)]
    pub count: usize,
    #[serde(default)]
    pub level: usize,
    #[serde(default)]
    pub hint: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BrowseResponse {
    pub action: String,
    #[serde(default)]
    pub list: Option<BrowseList>,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub is_error: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LoadResponse {
    #[serde(default)]
    pub items: Vec<BrowseItem>,
    #[serde(default)]
    pub offset: usize,
    #[serde(default)]
    pub list: Option<BrowseList>,
}

/// Snapshot sent immediately upon SSE connect or GET /api/state.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StateSnapshot {
    pub connection: ConnectionState,
    pub discovered_cores: Vec<DiscoveredCore>,
    pub zones: Vec<Zone>,
    pub selected_zone_id: Option<String>,
    pub queue_zone_id: Option<String>,
    pub queue: Vec<QueueItem>,
}

/// Events streamed over SSE `/api/events`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerEvent {
    Snapshot(StateSnapshot),
    Connection {
        connection: ConnectionState,
    },
    Discovered {
        cores: Vec<DiscoveredCore>,
    },
    Zones {
        zones: Vec<Zone>,
    },
    Seek {
        updates: Vec<ZoneSeekChange>,
    },
    Queue {
        zone_id: String,
        items: Vec<QueueItem>,
    },
}
