use serde::Serialize;
use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::fs;
use tokio::sync::{broadcast, Mutex};

#[derive(Debug, Clone)]
pub struct CachedImage {
    pub content_type: String,
    pub bytes: Arc<Vec<u8>>,
}

#[derive(Debug, Clone, Serialize)]
pub struct CacheStats {
    pub memory_entries: usize,
    pub memory_bytes: usize,
    pub memory_max_bytes: usize,
    pub disk_entries: usize,
    pub disk_bytes: u64,
    pub disk_max_bytes: u64,
}

struct CacheEntry {
    image: CachedImage,
    size: usize,
}

struct InnerCache {
    map: HashMap<String, CacheEntry>,
    order: VecDeque<String>,
    total_bytes: usize,
    max_bytes: usize,
}

impl InnerCache {
    fn new(max_bytes: usize) -> Self {
        Self {
            map: HashMap::new(),
            order: VecDeque::new(),
            total_bytes: 0,
            max_bytes,
        }
    }

    fn contains(&self, key: &str) -> bool {
        self.map.contains_key(key)
    }

    fn get(&mut self, key: &str) -> Option<CachedImage> {
        let img = self.map.get(key)?.image.clone();
        if let Some(pos) = self.order.iter().position(|k| k == key) {
            self.order.remove(pos);
            self.order.push_back(key.to_string());
        }
        Some(img)
    }

    fn insert(&mut self, key: String, image: CachedImage) {
        let size = image.bytes.len();
        if size > self.max_bytes {
            return;
        }
        if let Some(old) = self.map.remove(&key) {
            self.total_bytes = self.total_bytes.saturating_sub(old.size);
            if let Some(pos) = self.order.iter().position(|k| k == &key) {
                self.order.remove(pos);
            }
        }
        while self.total_bytes + size > self.max_bytes {
            if let Some(oldest_key) = self.order.pop_front() {
                if let Some(evicted) = self.map.remove(&oldest_key) {
                    self.total_bytes = self.total_bytes.saturating_sub(evicted.size);
                }
            } else {
                break;
            }
        }
        self.total_bytes += size;
        self.order.push_back(key.clone());
        self.map.insert(key, CacheEntry { image, size });
    }

    fn clear(&mut self) {
        self.map.clear();
        self.order.clear();
        self.total_bytes = 0;
    }
}

/// Bounded in-memory LRU + bounded on-disk cache + singleflight in-flight deduplication.
pub struct ImageCache {
    mem: Mutex<InnerCache>,
    in_flight: Mutex<HashMap<String, broadcast::Sender<Result<CachedImage, String>>>>,
    disk_dir: Option<PathBuf>,
    max_disk_bytes: u64,
    writes_since_prune: Mutex<usize>,
}

impl ImageCache {
    pub fn new(max_mem_bytes: usize, disk_dir: Option<PathBuf>, max_disk_bytes: u64) -> Self {
        Self {
            mem: Mutex::new(InnerCache::new(max_mem_bytes)),
            in_flight: Mutex::new(HashMap::new()),
            disk_dir,
            max_disk_bytes,
            writes_since_prune: Mutex::new(0),
        }
    }

    fn disk_paths(&self, key: &str) -> Option<(PathBuf, PathBuf)> {
        let dir = self.disk_dir.as_ref()?;
        let safe = sanitize_key(key);
        Some((dir.join(format!("{safe}.jpg")), dir.join(format!("{safe}.png"))))
    }

    fn legacy_disk_paths(&self, key: &str) -> Option<(PathBuf, PathBuf)> {
        let dir = self.disk_dir.as_ref()?;
        let safe = sanitize_key(key);
        Some((dir.join(format!("{safe}.bin")), dir.join(format!("{safe}.ct"))))
    }

    /// Fast check whether a key is already cached in memory or on disk.
    pub async fn has(&self, key: &str) -> bool {
        if self.mem.lock().await.contains(key) {
            return true;
        }
        if let Some((jpg, png)) = self.disk_paths(key) {
            if fs::try_exists(&jpg).await.unwrap_or(false)
                || fs::try_exists(&png).await.unwrap_or(false)
            {
                return true;
            }
        }
        if let Some((bin, _)) = self.legacy_disk_paths(key) {
            if fs::try_exists(&bin).await.unwrap_or(false) {
                return true;
            }
        }
        false
    }

    async fn read_disk(&self, key: &str) -> Option<CachedImage> {
        if let Some((jpg, png)) = self.disk_paths(key) {
            if let Ok(bytes) = fs::read(&jpg).await {
                return Some(CachedImage {
                    content_type: "image/jpeg".to_string(),
                    bytes: Arc::new(bytes),
                });
            }
            if let Ok(bytes) = fs::read(&png).await {
                return Some(CachedImage {
                    content_type: "image/png".to_string(),
                    bytes: Arc::new(bytes),
                });
            }
        }
        // Fallback read for legacy .bin + .ct entries
        if let Some((bin_path, ct_path)) = self.legacy_disk_paths(key) {
            if let Ok(bytes) = fs::read(&bin_path).await {
                let content_type = fs::read_to_string(&ct_path)
                    .await
                    .unwrap_or_else(|_| "image/jpeg".to_string());
                return Some(CachedImage {
                    content_type,
                    bytes: Arc::new(bytes),
                });
            }
        }
        None
    }

    async fn write_disk(&self, key: &str, img: &CachedImage) {
        let Some(dir) = &self.disk_dir else { return };
        let _ = fs::create_dir_all(dir).await;
        if let Some((jpg, png)) = self.disk_paths(key) {
            let path = if img.content_type.contains("png") { png } else { jpg };
            let tmp = path.with_extension("tmp");
            if fs::write(&tmp, img.bytes.as_slice()).await.is_ok() {
                let _ = fs::rename(&tmp, &path).await;
            }
        }

        // Periodically enforce bounded disk size (every 50 writes)
        let should_prune = {
            let mut count = self.writes_since_prune.lock().await;
            *count += 1;
            if *count >= 50 {
                *count = 0;
                true
            } else {
                false
            }
        };
        if should_prune {
            self.prune_disk_if_needed().await;
        }
    }

    async fn prune_disk_if_needed(&self) {
        let Some(dir) = &self.disk_dir else { return };
        if self.max_disk_bytes == 0 {
            return;
        }
        let Ok(mut rd) = fs::read_dir(dir).await else { return };
        let mut entries = Vec::new();
        let mut total: u64 = 0;

        while let Ok(Some(entry)) = rd.next_entry().await {
            let path = entry.path();
            if let Ok(meta) = entry.metadata().await {
                if meta.is_file() {
                    let len = meta.len();
                    let mtime = meta.modified().unwrap_or(std::time::UNIX_EPOCH);
                    total += len;
                    entries.push((mtime, len, path));
                }
            }
        }

        if total <= self.max_disk_bytes {
            return;
        }

        // Evict oldest files down to 85% of budget
        entries.sort_by_key(|(mtime, _, _)| *mtime);
        let target = (self.max_disk_bytes as f64 * 0.85) as u64;
        for (_, len, path) in entries {
            if total <= target {
                break;
            }
            if fs::remove_file(&path).await.is_ok() {
                total = total.saturating_sub(len);
            }
        }
    }

    pub async fn stats(&self) -> CacheStats {
        let (memory_entries, memory_bytes, memory_max_bytes) = {
            let guard = self.mem.lock().await;
            (guard.map.len(), guard.total_bytes, guard.max_bytes)
        };

        let mut disk_entries = 0usize;
        let mut disk_bytes = 0u64;
        if let Some(dir) = &self.disk_dir {
            if let Ok(mut rd) = fs::read_dir(dir).await {
                while let Ok(Some(entry)) = rd.next_entry().await {
                    if let Ok(meta) = entry.metadata().await {
                        if meta.is_file() {
                            let path = entry.path();
                            let ext = path.extension().and_then(|s| s.to_str()).unwrap_or("");
                            if matches!(ext, "jpg" | "png" | "bin") {
                                disk_entries += 1;
                            }
                            disk_bytes += meta.len();
                        }
                    }
                }
            }
        }

        CacheStats {
            memory_entries,
            memory_bytes,
            memory_max_bytes,
            disk_entries,
            disk_bytes,
            disk_max_bytes: self.max_disk_bytes,
        }
    }

    pub async fn clear(&self) {
        self.mem.lock().await.clear();
        if let Some(dir) = &self.disk_dir {
            if let Ok(mut rd) = fs::read_dir(dir).await {
                while let Ok(Some(entry)) = rd.next_entry().await {
                    let _ = fs::remove_file(entry.path()).await;
                }
            }
        }
    }

    /// Returns cached image (RAM → disk) or deduplicates concurrent misses via `fetcher`.
    pub async fn get_or_fetch<F, Fut>(&self, key: String, fetcher: F) -> Result<CachedImage, String>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<CachedImage, String>>,
    {
        if let Some(img) = self.mem.lock().await.get(&key) {
            return Ok(img);
        }

        if let Some(img) = self.read_disk(&key).await {
            self.mem.lock().await.insert(key, img.clone());
            return Ok(img);
        }

        let maybe_rx = {
            let mut flights = self.in_flight.lock().await;
            if let Some(tx) = flights.get(&key) {
                Some(tx.subscribe())
            } else {
                let (tx, _rx) = broadcast::channel(1);
                flights.insert(key.clone(), tx);
                None
            }
        };

        if let Some(mut rx) = maybe_rx {
            return match rx.recv().await {
                Ok(res) => res,
                Err(_) => Err("In-flight image fetch cancelled".to_string()),
            };
        }

        let res = fetcher().await;
        if let Ok(ref img) = res {
            self.mem.lock().await.insert(key.clone(), img.clone());
            self.write_disk(&key, img).await;
        }

        let tx = self.in_flight.lock().await.remove(&key);
        if let Some(tx) = tx {
            let _ = tx.send(res.clone());
        }

        res
    }
}

fn sanitize_key(key: &str) -> String {
    let mut out = String::with_capacity(key.len());
    for b in key.bytes() {
        if b.is_ascii_alphanumeric() || b == b'-' || b == b'_' {
            out.push(b as char);
        } else {
            out.push_str(&format!("_{:02x}", b));
        }
    }
    if out.len() > 160 {
        let mut h: u64 = 0xcbf29ce484222325;
        for b in key.bytes() {
            h ^= b as u64;
            h = h.wrapping_mul(0x100000001b3);
        }
        format!("{}_{:016x}", &out[..120], h)
    } else {
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[tokio::test]
    async fn singleflight_deduplicates_concurrent_fetches() {
        let cache = Arc::new(ImageCache::new(1024 * 1024, None, 0));
        let calls = Arc::new(AtomicUsize::new(0));

        let mut handles = Vec::new();
        for _ in 0..8 {
            let c = cache.clone();
            let count = calls.clone();
            handles.push(tokio::spawn(async move {
                c.get_or_fetch("img1|fit|320x320".into(), || async move {
                    count.fetch_add(1, Ordering::SeqCst);
                    tokio::time::sleep(std::time::Duration::from_millis(30)).await;
                    Ok(CachedImage {
                        content_type: "image/jpeg".into(),
                        bytes: Arc::new(vec![1, 2, 3, 4]),
                    })
                })
                .await
            }));
        }

        for h in handles {
            let img = h.await.unwrap().unwrap();
            assert_eq!(&*img.bytes, &[1, 2, 3, 4]);
        }
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn disk_cache_persists_and_reports_stats() {
        let dir = std::env::temp_dir().join(format!("roon-imgcache-{}", uuid::Uuid::new_v4()));
        {
            let cache = ImageCache::new(1024 * 1024, Some(dir.clone()), 10 * 1024 * 1024);
            let img = cache
                .get_or_fetch("abc|fit|320x320".into(), || async {
                    Ok(CachedImage {
                        content_type: "image/jpeg".into(),
                        bytes: Arc::new(vec![0xFF, 0xD8, 0xFF, 0xD9]),
                    })
                })
                .await
                .unwrap();
            assert_eq!(img.bytes.len(), 4);
            let st = cache.stats().await;
            assert_eq!(st.memory_entries, 1);
            assert_eq!(st.disk_entries, 1);
        }

        // Fresh instance with empty RAM must serve from disk without calling fetcher
        let cache2 = ImageCache::new(1024 * 1024, Some(dir.clone()), 10 * 1024 * 1024);
        assert!(cache2.has("abc|fit|320x320").await);
        let img = cache2
            .get_or_fetch("abc|fit|320x320".into(), || async {
                Err("should not fetch from remote".into())
            })
            .await
            .unwrap();
        assert_eq!(&*img.bytes, &[0xFF, 0xD8, 0xFF, 0xD9]);

        cache2.clear().await;
        assert!(!cache2.has("abc|fit|320x320").await);
        let _ = fs::remove_dir_all(&dir).await;
    }
}
