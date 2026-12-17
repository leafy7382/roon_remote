use futures_util::{SinkExt, StreamExt};
use serde::de::DeserializeOwned;
use serde::Serialize;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use thiserror::Error;
use tokio::sync::{mpsc, Mutex};
use tokio::time::{timeout, Duration};
use tokio_tungstenite::tungstenite::Message;
use tokio_util::sync::CancellationToken;
use tracing::{debug, trace, warn};

#[derive(Debug, Error)]
pub enum MooError {
    #[error("WebSocket error: {0}")]
    WebSocket(#[from] tokio_tungstenite::tungstenite::Error),
    #[error("Malformed MOO frame: {0}")]
    Parse(String),
    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("Connection closed")]
    Closed,
    #[error("Request timed out")]
    Timeout,
    #[error("Roon returned error '{name}': {detail}")]
    RemoteError { name: String, detail: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MooVerb {
    Request,
    Continue,
    Complete,
}

impl MooVerb {
    pub fn as_str(&self) -> &'static str {
        match self {
            MooVerb::Request => "REQUEST",
            MooVerb::Continue => "CONTINUE",
            MooVerb::Complete => "COMPLETE",
        }
    }

    fn parse(s: &str) -> Result<Self, MooError> {
        match s {
            "REQUEST" => Ok(MooVerb::Request),
            "CONTINUE" => Ok(MooVerb::Continue),
            "COMPLETE" => Ok(MooVerb::Complete),
            other => Err(MooError::Parse(format!("Unknown MOO verb: {other}"))),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MooMessage {
    pub verb: MooVerb,
    pub name: String,
    pub request_id: String,
    pub content_type: Option<String>,
    pub body: Vec<u8>,
}

impl MooMessage {
    pub fn new(verb: MooVerb, name: impl Into<String>, request_id: impl Into<String>) -> Self {
        Self {
            verb,
            name: name.into(),
            request_id: request_id.into(),
            content_type: None,
            body: Vec::new(),
        }
    }

    pub fn with_json<T: Serialize>(
        verb: MooVerb,
        name: impl Into<String>,
        request_id: impl Into<String>,
        payload: &T,
    ) -> Result<Self, MooError> {
        let body = serde_json::to_vec(payload)?;
        Ok(Self {
            verb,
            name: name.into(),
            request_id: request_id.into(),
            content_type: Some("application/json".to_string()),
            body,
        })
    }

    pub fn json_body<T: DeserializeOwned>(&self) -> Result<T, MooError> {
        if self.body.is_empty() {
            return serde_json::from_slice(b"{}").map_err(MooError::Json);
        }
        serde_json::from_slice(&self.body).map_err(MooError::Json)
    }

    pub fn body_as_lossy_string(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }

    /// Encode into MOO/1 wire format without regexes or unnecessary copies.
    pub fn encode(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(128 + self.body.len());
        out.extend_from_slice(b"MOO/1 ");
        out.extend_from_slice(self.verb.as_str().as_bytes());
        out.push(b' ');
        out.extend_from_slice(self.name.as_bytes());
        out.push(b'\n');

        out.extend_from_slice(b"Request-Id: ");
        out.extend_from_slice(self.request_id.as_bytes());
        out.push(b'\n');

        if let Some(ref ct) = self.content_type {
            out.extend_from_slice(b"Content-Type: ");
            out.extend_from_slice(ct.as_bytes());
            out.push(b'\n');
        }
        if !self.body.is_empty() {
            out.extend_from_slice(b"Content-Length: ");
            out.extend_from_slice(self.body.len().to_string().as_bytes());
            out.push(b'\n');
        }

        out.push(b'\n');
        out.extend_from_slice(&self.body);
        out
    }

    /// Decode a MOO/1 binary/text frame using pure byte-slice scanning (zero regexes).
    pub fn decode(raw: &[u8]) -> Result<Self, MooError> {
        let (header_bytes, body_start) = find_header_end(raw)
            .ok_or_else(|| MooError::Parse("Missing blank line separating headers and body".into()))?;

        let header_str = std::str::from_utf8(header_bytes)
            .map_err(|e| MooError::Parse(format!("Invalid UTF-8 in MOO header: {e}")))?;

        let mut lines = header_str.lines();
        let first_line = lines
            .next()
            .ok_or_else(|| MooError::Parse("Empty MOO frame".into()))?;

        let mut parts = first_line.splitn(3, ' ');
        let proto = parts
            .next()
            .ok_or_else(|| MooError::Parse("Missing MOO protocol token".into()))?;
        if proto != "MOO/1" {
            return Err(MooError::Parse(format!("Unsupported MOO protocol: {proto}")));
        }
        let verb_str = parts
            .next()
            .ok_or_else(|| MooError::Parse("Missing MOO verb".into()))?;
        let verb = MooVerb::parse(verb_str)?;
        let name = parts
            .next()
            .ok_or_else(|| MooError::Parse("Missing MOO message name".into()))?
            .trim()
            .to_string();

        let mut request_id = None;
        let mut content_type = None;
        let mut content_length: Option<usize> = None;

        for line in lines {
            if line.is_empty() {
                continue;
            }
            let (k, v) = line
                .split_once(':')
                .ok_or_else(|| MooError::Parse(format!("Malformed header line: {line}")))?;
            let val = v.trim();
            if k.trim().eq_ignore_ascii_case("request-id") {
                request_id = Some(val.to_string());
            } else if k.trim().eq_ignore_ascii_case("content-type") {
                content_type = Some(val.to_string());
            } else if k.trim().eq_ignore_ascii_case("content-length") {
                content_length = Some(
                    val.parse::<usize>()
                        .map_err(|_| MooError::Parse(format!("Invalid Content-Length: {val}")))?,
                );
            }
        }

        let request_id = request_id
            .ok_or_else(|| MooError::Parse("Missing required Request-Id header".into()))?;

        let rest = &raw[body_start..];
        let body = if let Some(len) = content_length {
            if rest.len() < len {
                return Err(MooError::Parse(format!(
                    "Truncated body: expected {len} bytes, got {}",
                    rest.len()
                )));
            }
            rest[..len].to_vec()
        } else {
            rest.to_vec()
        };

        Ok(MooMessage {
            verb,
            name,
            request_id,
            content_type,
            body,
        })
    }
}

/// Finds `\n\n` or `\r\n\r\n` separating headers from body.
fn find_header_end(raw: &[u8]) -> Option<(&[u8], usize)> {
    for i in 0..raw.len() {
        if raw[i] == b'\n' {
            if i + 1 < raw.len() && raw[i + 1] == b'\n' {
                return Some((&raw[..i], i + 2));
            }
            if i + 2 < raw.len() && raw[i + 1] == b'\r' && raw[i + 2] == b'\n' {
                let end = if i > 0 && raw[i - 1] == b'\r' { i - 1 } else { i };
                return Some((&raw[..end], i + 3));
            }
        }
    }
    None
}

type PendingMap = Arc<Mutex<HashMap<String, mpsc::UnboundedSender<MooMessage>>>>;

/// Async multiplexed MOO/1 client over a single WebSocket connection.
///
/// - Automatically responds to `com.roonlabs.ping:1/ping` requests from the Core.
/// - Supports concurrent one-shot requests (`request`) and multi-event subscriptions (`subscribe`).
/// - Dropping or cancelling `shutdown` cleanly tears down reader & writer tasks.
#[derive(Clone)]
pub struct MooClient {
    tx: mpsc::Sender<Message>,
    pending: PendingMap,
    next_id: Arc<AtomicU64>,
    closed: CancellationToken,
}

impl MooClient {
    pub async fn connect(url: &str, cancel: CancellationToken) -> Result<Self, MooError> {
        let connect_fut = tokio_tungstenite::connect_async(url);
        let (ws_stream, _resp) = tokio::select! {
            _ = cancel.cancelled() => return Err(MooError::Closed),
            res = timeout(Duration::from_secs(10), connect_fut) => {
                match res {
                    Ok(Ok(pair)) => pair,
                    Ok(Err(e)) => return Err(MooError::WebSocket(e)),
                    Err(_) => return Err(MooError::Timeout),
                }
            }
        };

        let (mut ws_sink, mut ws_source) = ws_stream.split();
        let (tx, mut rx) = mpsc::channel::<Message>(128);
        let pending: PendingMap = Arc::new(Mutex::new(HashMap::new()));
        let closed = CancellationToken::new();

        // Writer task
        let closed_w = closed.clone();
        let cancel_w = cancel.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = cancel_w.cancelled() => break,
                    _ = closed_w.cancelled() => break,
                    msg = rx.recv() => {
                        match msg {
                            Some(m) => {
                                if let Err(err) = ws_sink.send(m).await {
                                    debug!("MOO WS write error: {err}");
                                    break;
                                }
                            }
                            None => break,
                        }
                    }
                }
            }
            let _ = ws_sink.close().await;
            closed_w.cancel();
        });

        // Reader task
        let tx_r = tx.clone();
        let pending_r = pending.clone();
        let closed_r = closed.clone();
        let cancel_r = cancel.clone();
        tokio::spawn(async move {
            loop {
                let next_msg = tokio::select! {
                    _ = cancel_r.cancelled() => break,
                    _ = closed_r.cancelled() => break,
                    item = ws_source.next() => item,
                };

                let raw_bytes = match next_msg {
                    Some(Ok(Message::Binary(b))) => b.to_vec(),
                    Some(Ok(Message::Text(t))) => t.as_bytes().to_vec(),
                    Some(Ok(Message::Ping(p))) => {
                        let _ = tx_r.try_send(Message::Pong(p));
                        continue;
                    }
                    Some(Ok(Message::Pong(_))) => continue,
                    Some(Ok(Message::Close(_))) => {
                        debug!("MOO WS received close frame");
                        break;
                    }
                    Some(Ok(Message::Frame(_))) => continue,
                    Some(Err(err)) => {
                        debug!("MOO WS read error: {err}");
                        break;
                    }
                    None => break,
                };

                if raw_bytes.is_empty() {
                    continue;
                }

                let parsed = match MooMessage::decode(&raw_bytes) {
                    Ok(m) => m,
                    Err(err) => {
                        warn!("Ignoring invalid MOO frame ({} bytes): {err}", raw_bytes.len());
                        continue;
                    }
                };

                trace!(
                    "MOO <- {:?} {} (req_id={}, {} bytes)",
                    parsed.verb,
                    parsed.name,
                    parsed.request_id,
                    parsed.body.len()
                );

                match parsed.verb {
                    MooVerb::Request => {
                        // Handle Core-initiated requests immediately (keepalive ping)
                        let reply = if parsed.name == "com.roonlabs.ping:1/ping" {
                            MooMessage::new(MooVerb::Complete, "Success", parsed.request_id)
                        } else {
                            debug!("Unhandled Core request: {}", parsed.name);
                            MooMessage::new(MooVerb::Complete, "InvalidRequest", parsed.request_id)
                        };
                        let _ = tx_r.send(Message::Binary(reply.encode().into())).await;
                    }
                    MooVerb::Continue => {
                        let sender = {
                            let guard = pending_r.lock().await;
                            guard.get(&parsed.request_id).cloned()
                        };
                        if let Some(s) = sender {
                            let _ = s.send(parsed);
                        }
                    }
                    MooVerb::Complete => {
                        let sender = {
                            let mut guard = pending_r.lock().await;
                            guard.remove(&parsed.request_id)
                        };
                        if let Some(s) = sender {
                            let _ = s.send(parsed);
                        }
                    }
                }
            }

            // Drop all pending channels so callers wake up promptly
            pending_r.lock().await.clear();
            closed_r.cancel();
        });

        Ok(Self {
            tx,
            pending,
            next_id: Arc::new(AtomicU64::new(0)),
            closed,
        })
    }

    pub fn is_closed(&self) -> bool {
        self.closed.is_cancelled()
    }

    pub async fn wait_closed(&self) {
        self.closed.cancelled().await;
    }

    pub fn close(&self) {
        self.closed.cancel();
    }

    fn alloc_id(&self) -> String {
        self.next_id.fetch_add(1, Ordering::Relaxed).to_string()
    }

    /// Sends a MOO REQUEST and returns a stream of all `CONTINUE` / `COMPLETE` responses.
    pub async fn subscribe(
        &self,
        name: &str,
        body: Option<&serde_json::Value>,
    ) -> Result<mpsc::UnboundedReceiver<MooMessage>, MooError> {
        if self.is_closed() {
            return Err(MooError::Closed);
        }
        let req_id = self.alloc_id();
        let msg = match body {
            Some(v) => MooMessage::with_json(MooVerb::Request, name, &req_id, v)?,
            None => MooMessage::new(MooVerb::Request, name, &req_id),
        };

        let (resp_tx, resp_rx) = mpsc::unbounded_channel();
        {
            let mut guard = self.pending.lock().await;
            guard.insert(req_id.clone(), resp_tx);
        }

        trace!("MOO -> REQUEST {} (req_id={})", name, req_id);
        if self
            .tx
            .send(Message::Binary(msg.encode().into()))
            .await
            .is_err()
        {
            self.pending.lock().await.remove(&req_id);
            return Err(MooError::Closed);
        }

        Ok(resp_rx)
    }

    /// Sends a one-shot MOO REQUEST and waits for the `COMPLETE` response (with timeout).
    pub async fn request(
        &self,
        name: &str,
        body: Option<&serde_json::Value>,
        wait: Duration,
    ) -> Result<MooMessage, MooError> {
        let mut rx = self.subscribe(name, body).await?;
        let resp = timeout(wait, async {
            while let Some(msg) = rx.recv().await {
                if msg.verb == MooVerb::Complete {
                    return Ok(msg);
                }
            }
            Err(MooError::Closed)
        })
        .await
        .map_err(|_| MooError::Timeout)??;

        if resp.name != "Success" {
            return Err(MooError::RemoteError {
                name: resp.name.clone(),
                detail: resp.body_as_lossy_string(),
            });
        }
        Ok(resp)
    }

    /// Sends a MOO REQUEST and deserializes the JSON body of `COMPLETE Success`.
    pub async fn request_json<T: DeserializeOwned>(
        &self,
        name: &str,
        body: Option<&serde_json::Value>,
        wait: Duration,
    ) -> Result<T, MooError> {
        let msg = self.request(name, body, wait).await?;
        msg.json_body()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn roundtrip_moo_json_frame() {
        let payload = json!({ "zone_or_output_id": "1601abc", "control": "playpause" });
        let msg = MooMessage::with_json(
            MooVerb::Request,
            "com.roonlabs.transport:2/control",
            "42",
            &payload,
        )
        .unwrap();

        let encoded = msg.encode();
        let decoded = MooMessage::decode(&encoded).unwrap();

        assert_eq!(decoded.verb, MooVerb::Request);
        assert_eq!(decoded.name, "com.roonlabs.transport:2/control");
        assert_eq!(decoded.request_id, "42");
        assert_eq!(decoded.content_type.as_deref(), Some("application/json"));
        let decoded_json: serde_json::Value = decoded.json_body().unwrap();
        assert_eq!(decoded_json, payload);
    }

    #[test]
    fn decode_empty_body_and_binary_body() {
        let empty = b"MOO/1 COMPLETE Success\nRequest-Id: 7\n\n";
        let m = MooMessage::decode(empty).unwrap();
        assert_eq!(m.verb, MooVerb::Complete);
        assert_eq!(m.name, "Success");
        assert_eq!(m.request_id, "7");
        assert!(m.body.is_empty());

        let mut bin = b"MOO/1 COMPLETE Success\nRequest-Id: 8\nContent-Type: image/jpeg\nContent-Length: 4\n\n".to_vec();
        bin.extend_from_slice(&[0xFF, 0xD8, 0xFF, 0xE0]);
        let img = MooMessage::decode(&bin).unwrap();
        assert_eq!(img.content_type.as_deref(), Some("image/jpeg"));
        assert_eq!(img.body, vec![0xFF, 0xD8, 0xFF, 0xE0]);
    }
}
