use crate::roon::types::DiscoveredCore;
use socket2::{Domain, Protocol, Socket, Type};
use std::collections::HashMap;
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
use tokio::net::UdpSocket;
use tokio::time::{interval, Duration};
use tokio_util::sync::CancellationToken;
use tracing::{debug, trace};
use uuid::Uuid;

pub const SOOD_PORT: u16 = 9003;
pub const SOOD_MULTICAST_ADDR: Ipv4Addr = Ipv4Addr::new(239, 255, 90, 90);
pub const ROON_CORE_SERVICE_ID: &str = "00720724-5143-4a9b-abac-0e50cba674bb";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SoodKind {
    Query,
    Response,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SoodMessage {
    pub kind: SoodKind,
    pub props: HashMap<String, Option<String>>,
}

impl SoodMessage {
    pub fn query_roon_core() -> Self {
        let mut props = HashMap::new();
        props.insert(
            "query_service_id".to_string(),
            Some(ROON_CORE_SERVICE_ID.to_string()),
        );
        props.insert("_tid".to_string(), Some(Uuid::new_v4().to_string()));
        Self {
            kind: SoodKind::Query,
            props,
        }
    }

    pub fn encode(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(128);
        out.extend_from_slice(b"SOOD");
        out.push(0x02);
        out.push(match self.kind {
            SoodKind::Query => b'Q',
            SoodKind::Response => b'R',
        });

        for (k, v) in &self.props {
            let kb = k.as_bytes();
            if kb.len() > u8::MAX as usize {
                continue;
            }
            out.push(kb.len() as u8);
            out.extend_from_slice(kb);
            match v {
                None => out.extend_from_slice(&0xFFFFu16.to_be_bytes()),
                Some(s) => {
                    let vb = s.as_bytes();
                    if vb.len() >= 0xFFFF {
                        continue;
                    }
                    out.extend_from_slice(&(vb.len() as u16).to_be_bytes());
                    out.extend_from_slice(vb);
                }
            }
        }
        out
    }

    pub fn decode(buf: &[u8]) -> Option<Self> {
        if buf.len() < 6 || &buf[0..4] != b"SOOD" || buf[4] != 0x02 {
            return None;
        }
        let kind = match buf[5] {
            b'Q' => SoodKind::Query,
            b'R' => SoodKind::Response,
            _ => return None,
        };

        let mut props = HashMap::new();
        let mut pos = 6;
        while pos < buf.len() {
            let klen = buf[pos] as usize;
            pos += 1;
            if pos + klen + 2 > buf.len() {
                return None;
            }
            let key = std::str::from_utf8(&buf[pos..pos + klen]).ok()?.to_string();
            pos += klen;

            let vlen = u16::from_be_bytes([buf[pos], buf[pos + 1]]);
            pos += 2;
            let val = if vlen == 0xFFFF {
                None
            } else {
                let vlen = vlen as usize;
                if pos + vlen > buf.len() {
                    return None;
                }
                let s = std::str::from_utf8(&buf[pos..pos + vlen]).ok()?.to_string();
                pos += vlen;
                Some(s)
            };
            props.insert(key, val);
        }

        Some(Self { kind, props })
    }

    pub fn to_discovered_core(&self, from: SocketAddr) -> Option<DiscoveredCore> {
        if self.kind != SoodKind::Response {
            return None;
        }
        let service_id = self.props.get("service_id")?.as_deref()?;
        if service_id != ROON_CORE_SERVICE_ID {
            return None;
        }
        let port: u16 = self
            .props
            .get("http_port")
            .and_then(|v| v.as_deref())
            .and_then(|s| s.parse().ok())
            .unwrap_or(9330);

        let unique_id = self
            .props
            .get("unique_id")
            .and_then(|v| v.clone())
            .unwrap_or_else(|| format!("{}:{}", from.ip(), port));

        let name = self
            .props
            .get("name")
            .and_then(|v| v.clone())
            .unwrap_or_else(|| format!("Roon Server ({})", from.ip()));

        let display_version = self.props.get("display_version").and_then(|v| v.clone());

        Some(DiscoveredCore {
            unique_id,
            name,
            host: from.ip().to_string(),
            port,
            display_version,
        })
    }
}

fn create_udp_socket(bind_port: u16, join_multicast: bool) -> std::io::Result<UdpSocket> {
    let socket = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP))?;
    socket.set_reuse_address(true)?;
    #[cfg(unix)]
    let _ = socket.set_reuse_port(true);
    let _ = socket.set_broadcast(true);
    socket.set_nonblocking(true)?;

    let addr = SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, bind_port);
    socket.bind(&addr.into())?;

    if join_multicast {
        let _ = socket.join_multicast_v4(&SOOD_MULTICAST_ADDR, &Ipv4Addr::UNSPECIFIED);
    }

    let std_sock: std::net::UdpSocket = socket.into();
    UdpSocket::from_std(std_sock)
}

/// Runs fully event-driven SOOD discovery (no busy-polling), invoking `on_found` whenever
/// a Roon Core announces itself or responds to periodic queries.
pub async fn run_discovery<F>(cancel: CancellationToken, mut on_found: F)
where
    F: FnMut(DiscoveredCore) + Send + 'static,
{
    // Ephemeral query socket always succeeds even when another Roon app holds port 9003.
    let query_sock = match create_udp_socket(0, false) {
        Ok(s) => s,
        Err(err) => {
            debug!("SOOD: unable to create UDP query socket: {err}");
            return;
        }
    };

    // Optional multicast listener on 9003 with SO_REUSEADDR + SO_REUSEPORT.
    let mcast_sock = create_udp_socket(SOOD_PORT, true).ok();
    if mcast_sock.is_none() {
        debug!("SOOD: multicast port {SOOD_PORT} unavailable; relying on unicast query replies");
    }

    let multicast_dest = SocketAddr::V4(SocketAddrV4::new(SOOD_MULTICAST_ADDR, SOOD_PORT));
    let broadcast_dest = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::BROADCAST, SOOD_PORT));

    let mut query_tick = interval(Duration::from_secs(15));
    query_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

    let mut q_buf = [0u8; 2048];
    let mut m_buf = [0u8; 2048];

    loop {
        tokio::select! {
            _ = cancel.cancelled() => break,
            _ = query_tick.tick() => {
                let pkt = SoodMessage::query_roon_core().encode();
                let _ = query_sock.send_to(&pkt, multicast_dest).await;
                let _ = query_sock.send_to(&pkt, broadcast_dest).await;
                trace!("SOOD: sent Roon Core discovery query");
            }
            res = query_sock.recv_from(&mut q_buf) => {
                if let Ok((len, from)) = res {
                    if let Some(msg) = SoodMessage::decode(&q_buf[..len]) {
                        if let Some(core) = msg.to_discovered_core(from) {
                            on_found(core);
                        }
                    }
                }
            }
            res = async {
                match &mcast_sock {
                    Some(s) => s.recv_from(&mut m_buf).await,
                    None => std::future::pending().await,
                }
            } => {
                if let Ok((len, from)) = res {
                    if let Some(msg) = SoodMessage::decode(&m_buf[..len]) {
                        if let Some(core) = msg.to_discovered_core(from) {
                            on_found(core);
                        }
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_sood_packet() {
        let q = SoodMessage::query_roon_core();
        let bytes = q.encode();
        let decoded = SoodMessage::decode(&bytes).unwrap();
        assert_eq!(decoded.kind, SoodKind::Query);
        assert_eq!(
            decoded.props.get("query_service_id").and_then(|v| v.as_deref()),
            Some(ROON_CORE_SERVICE_ID)
        );

        let mut props = HashMap::new();
        props.insert("service_id".into(), Some(ROON_CORE_SERVICE_ID.into()));
        props.insert("unique_id".into(), Some("core-123".into()));
        props.insert("name".into(), Some("Living Room ROCK".into()));
        props.insert("http_port".into(), Some("9330".into()));
        props.insert("optional_null".into(), None);

        let resp = SoodMessage {
            kind: SoodKind::Response,
            props,
        };
        let dec_resp = SoodMessage::decode(&resp.encode()).unwrap();
        assert_eq!(dec_resp.props.get("optional_null"), Some(&None));

        let addr: SocketAddr = "192.168.1.42:9003".parse().unwrap();
        let core = dec_resp.to_discovered_core(addr).unwrap();
        assert_eq!(core.host, "192.168.1.42");
        assert_eq!(core.port, 9330);
        assert_eq!(core.name, "Living Room ROCK");
        assert_eq!(core.unique_id, "core-123");
    }
}
