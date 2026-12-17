use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use tokio::fs;
use tracing::warn;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CoreEndpoint {
    pub host: String,
    pub port: u16,
}

impl CoreEndpoint {
    pub fn ws_url(&self) -> String {
        if self.host.contains(':') && !self.host.starts_with('[') {
            format!("ws://[{}]:{}/api", self.host, self.port)
        } else {
            format!("ws://{}:{}/api", self.host, self.port)
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppConfig {
    /// Manually configured or last successfully connected Roon Core endpoint.
    pub core: Option<CoreEndpoint>,
    /// Persisted Roon extension auth tokens keyed by `core_id`.
    #[serde(default)]
    pub tokens: HashMap<String, String>,
    /// Last selected zone ID so the UI restores selection cleanly.
    pub last_zone_id: Option<String>,
    /// Stable extension instance ID (optional override).
    #[serde(default = "default_extension_id")]
    pub extension_id: String,
}

fn default_extension_id() -> String {
    "io.github.roon_remote.web".to_string()
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            core: None,
            tokens: HashMap::new(),
            last_zone_id: None,
            extension_id: default_extension_id(),
        }
    }
}

fn xdg_path(env_var: &str, home_sub: &str, leaf: &str, fallback: PathBuf) -> PathBuf {
    if let Ok(base) = std::env::var(env_var) {
        if !base.trim().is_empty() {
            return PathBuf::from(base).join("roon-remote").join(leaf);
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        if !home.trim().is_empty() {
            return PathBuf::from(home)
                .join(home_sub)
                .join("roon-remote")
                .join(leaf);
        }
    }
    fallback
}

pub fn default_config_path() -> PathBuf {
    xdg_path(
        "XDG_CONFIG_HOME",
        ".config",
        "config.json",
        PathBuf::from("roon-remote-config.json"),
    )
}

pub fn default_cache_dir() -> PathBuf {
    xdg_path(
        "XDG_CACHE_HOME",
        ".cache",
        "images",
        std::env::temp_dir().join("roon-remote-images"),
    )
}

impl AppConfig {
    pub async fn load(path: &Path) -> Self {
        match fs::read_to_string(path).await {
            Ok(raw) => match serde_json::from_str::<AppConfig>(&raw) {
                Ok(mut cfg) => {
                    if cfg.extension_id.is_empty() {
                        cfg.extension_id = default_extension_id();
                    }
                    cfg
                }
                Err(err) => {
                    warn!("Failed to parse config at {}: {err}; using defaults", path.display());
                    Self::default()
                }
            },
            Err(_) => Self::default(),
        }
    }

    pub async fn save(&self, path: &Path) -> std::io::Result<()> {
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent).await?;
            }
        }
        let json = serde_json::to_string_pretty(self)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
        let tmp = path.with_extension("json.tmp");
        fs::write(&tmp, json).await?;
        fs::rename(&tmp, path).await?;
        Ok(())
    }
}

/// Parses user input like `192.168.1.50`, `192.168.1.50:9330`, `roon.local:9330`, or `[::1]:9330`.
pub fn parse_core_address(host_input: &str, default_port: u16) -> Result<CoreEndpoint, String> {
    let trimmed = host_input.trim();
    if trimmed.is_empty() {
        return Err("Core host cannot be empty".into());
    }

    let without_scheme = trimmed
        .strip_prefix("ws://")
        .or_else(|| trimmed.strip_prefix("wss://"))
        .or_else(|| trimmed.strip_prefix("http://"))
        .or_else(|| trimmed.strip_prefix("https://"))
        .unwrap_or(trimmed);

    let authority = without_scheme.split('/').next().unwrap_or(without_scheme);

    if let Some(rest) = authority.strip_prefix('[') {
        let (addr, after) = rest
            .split_once(']')
            .ok_or_else(|| "Unclosed '[' in IPv6 address".to_string())?;
        if addr.is_empty() {
            return Err("Empty IPv6 host".into());
        }
        let port = if let Some(p_str) = after.strip_prefix(':') {
            p_str
                .parse::<u16>()
                .map_err(|_| format!("Invalid port '{p_str}'"))?
        } else if after.is_empty() {
            default_port
        } else {
            return Err(format!("Unexpected trailing characters '{after}'"));
        };
        return Ok(CoreEndpoint {
            host: addr.to_string(),
            port,
        });
    }

    let (host, port) = if authority.matches(':').count() == 1 {
        let (h, p_str) = authority.split_once(':').unwrap();
        let port = p_str
            .parse::<u16>()
            .map_err(|_| format!("Invalid port '{p_str}'"))?;
        (h.trim(), port)
    } else {
        (authority.trim(), default_port)
    };

    if host.is_empty() {
        return Err("Host cannot be empty".into());
    }
    if host.chars().any(char::is_whitespace) {
        return Err("Host cannot contain whitespace".into());
    }

    Ok(CoreEndpoint {
        host: host.to_string(),
        port,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_various_core_addresses() {
        assert_eq!(
            parse_core_address("192.168.1.10", 9330).unwrap(),
            CoreEndpoint {
                host: "192.168.1.10".into(),
                port: 9330
            }
        );
        assert_eq!(
            parse_core_address("192.168.1.10:9100", 9330).unwrap(),
            CoreEndpoint {
                host: "192.168.1.10".into(),
                port: 9100
            }
        );
        assert_eq!(
            parse_core_address("ws://roon.local:9330/api", 9330).unwrap(),
            CoreEndpoint {
                host: "roon.local".into(),
                port: 9330
            }
        );
        assert_eq!(
            parse_core_address("[::1]:9331", 9330).unwrap(),
            CoreEndpoint {
                host: "::1".into(),
                port: 9331
            }
        );
        assert!(parse_core_address("   ", 9330).is_err());
        assert!(parse_core_address("192.168.1.10:99999", 9330).is_err());
    }
}
