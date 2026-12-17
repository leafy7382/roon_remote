use clap::Parser;
use roon_remote::config::{default_cache_dir, default_config_path, parse_core_address};
use roon_remote::roon::manager::RoonManager;
use roon_remote::web::build_router;
use std::net::SocketAddr;
use std::path::PathBuf;
use tokio::net::TcpListener;
use tracing::info;
use tracing_subscriber::EnvFilter;

#[derive(Parser, Debug)]
#[command(
    name = "roon-remote",
    version,
    about = "Headless Rust daemon + embedded Web/PWA remote for Roon"
)]
struct Cli {
    /// Address to bind the HTTP/PWA server to (use 0.0.0.0 to share across LAN)
    #[arg(long, env = "ROON_REMOTE_BIND", default_value = "127.0.0.1")]
    bind: String,

    /// Port for the HTTP/PWA server (ChromeOS auto-forwards localhost ports from Crostini)
    #[arg(short, long, env = "ROON_REMOTE_PORT", default_value_t = 9335)]
    port: u16,

    /// Optional Roon Core address override (e.g. 192.168.1.50 or 192.168.1.50:9330)
    #[arg(long, env = "ROON_CORE")]
    core: Option<String>,

    /// Path to JSON config file
    #[arg(long, env = "ROON_REMOTE_CONFIG")]
    config: Option<PathBuf>,

    /// Disable on-disk image cache (keep in-memory LRU only)
    #[arg(long)]
    no_disk_cache: bool,

    /// Disable UDP SOOD discovery
    #[arg(long)]
    no_sood: bool,
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| EnvFilter::new("roon_remote=info")),
        )
        .init();

    let cli = Cli::parse();
    let config_path = cli.config.unwrap_or_else(default_config_path);
    let cache_dir = if cli.no_disk_cache {
        None
    } else {
        Some(default_cache_dir())
    };

    let core_override = match cli.core {
        Some(ref s) => Some(
            parse_core_address(s, 9330)
                .map_err(|e| format!("Invalid --core address '{s}': {e}"))?,
        ),
        None => None,
    };

    let roon = RoonManager::new(config_path.clone(), cache_dir, core_override, !cli.no_sood).await;
    let app = build_router(roon.clone());

    let addr: SocketAddr = format!("{}:{}", cli.bind, cli.port).parse()?;
    let listener = TcpListener::bind(addr).await?;

    info!("Roon Web Remote listening on http://{addr}");
    info!("Config file: {}", config_path.display());

    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal(roon))
        .await?;

    Ok(())
}

async fn shutdown_signal(roon: std::sync::Arc<RoonManager>) {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {}
        _ = terminate => {}
    }
    info!("Shutting down...");
    roon.shutdown();

    // Safety net: if a browser keep-alive connection lingers, exit cleanly after 1.5s
    tokio::spawn(async {
        tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
        std::process::exit(0);
    });
}
