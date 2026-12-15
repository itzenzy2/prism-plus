//! Adaptive streaming downloads (HLS and DASH).
//!
//! A manifest is resolved into a [`MediaPlan`]: one or two tracks (video/muxed + optional
//! separate audio), each a list of media segments (with optional byte ranges, AES-128 keys
//! and initialization sections). Segments are fetched by N parallel workers into a work
//! directory (`<final>.prismpart.d/`), each written, fsynced and renamed on completion — so
//! resuming simply skips completed segments. At the end every track is concatenated and
//! (when ffmpeg is available and remuxing is enabled) muxed into the final `.mp4`.

pub(crate) mod dash;
pub(crate) mod hls;
pub(crate) mod limits;
mod remux;

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use reqwest::header::{self, HeaderMap};
use serde::{Deserialize, Serialize};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;
use url::Url;

use crate::backoff::Backoff;
use crate::config::EngineConfig;
use crate::engine::EngineInner;
use crate::error::EngineError;
use crate::filename::{self, part_path_for};
use crate::http::client::{ClientSpec, base_tls_config, build_client};
use crate::http::fetcher::error_chain;
use crate::http::{base_headers, header_string, merged_cookies, parse_content_range};
use crate::job::{Command, JobShared, ProgressSource, StopReason};
use crate::limiter::{RateLimiter, acquire_all};
use crate::progress::{
    Completed, DownloadEvent, DownloadState, ProbeInfo, SegmentStatus, SegmentView,
};
use crate::request::{
    ConflictPolicy, MediaKind, MediaRequest, VariantProbeRequest,
};
use crate::resume::{MediaResumeState, RESUME_STATE_VERSION, ResumeKind, ResumeState};
use crate::storage;

/// Largest manifest accepted.
const MAX_MANIFEST: usize = 16 << 20;

/// AES-128 key reference of a segment.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct KeyRef {
    /// Shared by every segment the key covers: a long key URI is held once, not per segment.
    pub uri: Arc<Url>,
    pub iv: [u8; 16],
}

/// One media segment (or initialization section).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct MediaSegment {
    pub url: Url,
    /// Byte range `[start, end)` within `url`.
    pub range: Option<(u64, u64)>,
    pub key: Option<KeyRef>,
    /// `true` for initialization sections (`EXT-X-MAP` / DASH `Initialization`).
    pub is_init: bool,
}

/// What a track carries.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TrackKind {
    /// Video, possibly with muxed audio.
    Main,
    /// Separate audio rendition.
    Audio,
}

/// One output stream before muxing.
#[derive(Debug, Clone)]
pub(crate) struct Track {
    /// Stable identifier (media playlist URL or representation id) validated on resume.
    pub id: String,
    /// File extension of the concatenated raw track.
    pub ext: &'static str,
    pub segments: Vec<MediaSegment>,
}

/// A resolved manifest.
#[derive(Debug, Clone)]
pub(crate) struct MediaPlan {
    pub kind: MediaKind,
    pub tracks: Vec<Track>,
    /// Suggested base name (without extension).
    pub name: String,
}

impl MediaPlan {
    fn total_segments(&self) -> usize {
        self.tracks.iter().map(|t| t.segments.len()).sum()
    }

    /// `(track, segment)` of a global (track-major) index.
    fn locate(&self, mut global: usize) -> (usize, usize) {
        for (t, track) in self.tracks.iter().enumerate() {
            if global < track.segments.len() {
                return (t, global);
            }
            global -= track.segments.len();
        }
        unreachable!("index out of range")
    }
}

/// A separate audio track declared in a manifest (`#EXT-X-MEDIA` / DASH audio `AdaptationSet`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AudioTrackInfo {
    /// Track identifier (group/lang/representation ID).
    pub id: String,
    /// Optional language tag.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lang: Option<String>,
    /// Human-readable track name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Direct playlist/media URL when declared.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<Url>,
    /// Bits per second, when declared.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bandwidth: Option<u64>,
    /// Codec string, when declared.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub codecs: Option<String>,
    /// Whether this track is marked default/autoselect.
    #[serde(default)]
    pub default: bool,
}

/// A manifest-declared variant/representation, shared shape between the HLS and DASH
/// parsers — not yet chosen for download.
#[derive(Debug, Clone)]
pub(crate) struct Variant {
    pub url: Url,
    pub bandwidth: Option<u64>,
    pub width: Option<u64>,
    pub height: Option<u64>,
    pub codecs: Option<String>,
    pub fps: Option<f64>,
    pub duration: Option<f64>,
    pub est_size: Option<u64>,
    pub is_live: bool,
    pub has_audio: bool,
    pub is_audio_only: bool,
    pub audio_tracks: Vec<AudioTrackInfo>,
    pub kind: Option<MediaKind>,
}

/// A manifest-declared variant, as returned by [`list_variants`]. `index` is exactly what
/// [`crate::request::VariantSelection::Index`] expects in a later [`MediaRequest`].
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VariantInfo {
    /// Position in the manifest's variant list (matches `VariantSelection::Index`).
    pub index: usize,
    /// Display/debug only — not required to start a download.
    pub url: Url,
    /// Bits per second, when the manifest declares one.
    pub bandwidth: Option<u64>,
    /// Pixel width, when the manifest declares one.
    pub width: Option<u64>,
    /// Pixel height, when the manifest declares one.
    pub height: Option<u64>,
    /// Codec string, when declared.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub codecs: Option<String>,
    /// Frame rate in frames per second, when declared.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fps: Option<f64>,
    /// Stream duration in seconds, when known from the manifest.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration: Option<f64>,
    /// Estimated total byte size, when duration and bandwidth are known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub est_size: Option<u64>,
    /// Whether the manifest declares a live stream.
    #[serde(default)]
    pub is_live: bool,
    /// Whether this stream carries audio (muxed or via separate audio tracks).
    #[serde(default)]
    pub has_audio: bool,
    /// Whether this variant is audio-only.
    #[serde(default)]
    pub is_audio_only: bool,
    /// Separate audio tracks declared in the manifest.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub audio_tracks: Vec<AudioTrackInfo>,
    /// Detected manifest kind (`hls` or `dash`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<MediaKind>,
}

/// Lists every variant/representation a manifest declares, without downloading anything —
/// a cheap probe (one small text fetch) for showing a full quality picker before the user
/// commits to a download.
pub async fn list_variants(
    cfg: &EngineConfig,
    probe: &VariantProbeRequest,
) -> Result<Vec<VariantInfo>, EngineError> {
    let spec = ClientSpec {
        proxy: probe
            .proxy
            .clone()
            .unwrap_or_else(|| cfg.default_proxy.clone()),
        http: probe.http,
        connect_timeout: cfg.connect_timeout,
        read_timeout: cfg.read_timeout,
        user_agent: probe
            .user_agent
            .clone()
            .filter(|u| !u.is_empty())
            .unwrap_or_else(|| cfg.user_agent.clone()),
        tls: base_tls_config().map_err(|e| EngineError::Network {
            message: format!("TLS setup failed: {e}"),
        })?,
        cookies: Default::default(), job: Default::default(),
        pool_max_idle: 1,
    };
    let client = build_client(&spec)?;
    let cookies = merged_cookies(&probe.headers, probe.cookies.as_deref());
    let headers = base_headers(&probe.headers, cookies.as_deref(), probe.referer.as_deref())?;
    let (text, manifest_url) = fetch_text(&client, &headers, &probe.url).await?;
    let kind = detect_kind(probe.kind, &manifest_url, &text)?;
    let variants = match kind {
        MediaKind::Dash => dash::list_variants(&text, &manifest_url)?,
        _ => hls::list_variants(&text, &manifest_url)?,
    };
    Ok(variants
        .into_iter()
        .enumerate()
        .map(|(index, v)| VariantInfo {
            index,
            url: v.url,
            bandwidth: v.bandwidth,
            width: v.width,
            height: v.height,
            codecs: v.codecs,
            fps: v.fps,
            duration: v.duration,
            est_size: v.est_size,
            is_live: v.is_live,
            has_audio: v.has_audio,
            is_audio_only: v.is_audio_only,
            audio_tracks: v.audio_tracks,
            kind: v.kind.or(Some(kind)),
        })
        .collect())
}

/// A stream's request headers, and the address the cookies and credentials among them were
/// given for (the stream's own link). A manifest can send the requests anywhere: to another CDN,
/// to a key server of its choosing. Each request takes only what a browser would send there
/// (GHSA-p4jr-mgjh-7vfr): an `Authorization` header only to the link's own origin, as the fetcher
/// of a normal download does; the cookies to the link's whole site (a sibling subdomain such as
/// `media.example.com` for `www.example.com` keeps them, as a site-wide cookie in a browser
/// does: streams often keep their segments there), never from https down to http. A server the
/// link redirects to is not the link's site.
#[derive(Debug, Clone)]
pub(crate) struct StreamHeaders {
    headers: HeaderMap,
    own: Url,
}

impl StreamHeaders {
    pub(crate) fn new(headers: HeaderMap, own: Url) -> Self {
        Self { headers, own }
    }

    /// The headers for a request to `url`.
    pub(crate) fn for_url(&self, url: &Url) -> HeaderMap {
        let mut h = self.headers.clone();
        if url.origin() != self.own.origin() {
            h.remove(header::AUTHORIZATION);
        }
        if !crate::site::cookies_may_go(&self.own, url) {
            h.remove(header::COOKIE);
        }
        h
    }
}

/// Fetches a small text resource (manifest).
pub(crate) async fn fetch_text(
    client: &reqwest::Client,
    headers: &HeaderMap,
    url: &Url,
) -> Result<(String, Url), EngineError> {
    let mut resp = client
        .get(url.clone())
        .headers(headers.clone())
        .send()
        .await
        .map_err(|e| EngineError::network(error_chain(&e)))?;
    let status = resp.status().as_u16();
    if !(200..300).contains(&status) {
        return Err(match status {
            401 | 407 => EngineError::AuthRequired,
            s => EngineError::Http { status: s },
        });
    }
    let too_large = || EngineError::Unsupported {
        message: "manifest too large".into(),
    };
    if resp
        .content_length()
        .is_some_and(|l| l as usize > MAX_MANIFEST)
    {
        return Err(too_large());
    }
    let final_url = resp.url().clone();
    // A chunked reply has no length to check up front: count while reading, so the limit
    // holds for it too (GHSA-vp7c-pw62-pcrw).
    let mut bytes = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| EngineError::network(error_chain(&e)))?
    {
        if bytes.len() + chunk.len() > MAX_MANIFEST {
            return Err(too_large());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok((String::from_utf8_lossy(&bytes).into_owned(), final_url))
}

/// Progress of a media job (shared with handles for snapshots).
pub(crate) struct MediaProgress {
    inner: Mutex<MediaInner>,
    downloaded: AtomicU64,
    tracks: Vec<String>,
    counts: Vec<u32>,
    work_dir: PathBuf,
    kind: MediaKind,
}

struct MediaInner {
    done: Vec<bool>,
    active: HashSet<usize>,
    done_bytes: u64,
    done_count: usize,
    streamed_until: usize,
    streamed_parts: Vec<String>,
    streamed_bytes: u64,
}

impl MediaProgress {
    fn new(
        plan: &MediaPlan,
        work_dir: PathBuf,
        done: Vec<bool>,
        done_bytes: u64,
        streamed_until: usize,
        streamed_parts: Vec<String>,
        streamed_bytes: u64,
    ) -> Self {
        let done_count = done.iter().filter(|d| **d).count();
        Self {
            downloaded: AtomicU64::new(done_bytes),
            inner: Mutex::new(MediaInner {
                done,
                active: HashSet::new(),
                done_bytes,
                done_count,
                streamed_until,
                streamed_parts,
                streamed_bytes,
            }),
            tracks: plan.tracks.iter().map(|t| t.id.clone()).collect(),
            counts: plan
                .tracks
                .iter()
                .map(|t| t.segments.len() as u32)
                .collect(),
            work_dir,
            kind: plan.kind,
        }
    }

    fn record_streamed_part(&self, new_until: usize, part_name: String, added_bytes: u64) {
        let mut g = self.lock();
        g.streamed_until = g.streamed_until.max(new_until);
        g.streamed_parts.push(part_name);
        g.streamed_bytes = g.streamed_bytes.saturating_add(added_bytes);
    }

    fn streamed_parts(&self) -> Vec<String> {
        self.lock().streamed_parts.clone()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, MediaInner> {
        self.inner.lock().expect("media progress lock")
    }

    pub(crate) fn downloaded(&self) -> u64 {
        self.downloaded.load(Ordering::Relaxed)
    }

    /// Estimated total size once a few segments are complete.
    pub(crate) fn total_estimate(&self) -> Option<u64> {
        let g = self.lock();
        if g.done_count == g.done.len() {
            return Some(g.done_bytes);
        }
        (g.done_count >= 3).then(|| g.done_bytes / g.done_count as u64 * g.done.len() as u64)
    }

    pub(crate) fn views(&self) -> Vec<SegmentView> {
        let g = self.lock();
        g.done
            .iter()
            .enumerate()
            .map(|(i, d)| SegmentView {
                start: i as u64,
                pos: if *d { i as u64 + 1 } else { i as u64 },
                end: i as u64 + 1,
                speed: 0,
                status: if *d {
                    SegmentStatus::Done
                } else if g.active.contains(&i) {
                    SegmentStatus::Active
                } else {
                    SegmentStatus::Idle
                },
            })
            .collect()
    }

    pub(crate) fn resume_state(&self, job: &JobShared) -> Option<ResumeState> {
        let (completed, streamed_until, streamed_parts, streamed_bytes) = {
            let g = self.lock();
            let completed: Vec<u32> = g
                .done
                .iter()
                .enumerate()
                .filter(|(i, d)| **d && (*i < g.streamed_until || seg_file(&self.work_dir, *i).is_file()))
                .map(|(i, _)| i as u32)
                .collect();
            (
                completed,
                g.streamed_until as u32,
                g.streamed_parts.clone(),
                g.streamed_bytes,
            )
        };
        let m = job.meta();
        Some(ResumeState {
            version: RESUME_STATE_VERSION,
            kind: ResumeKind::Media,
            url: m.url.clone(),
            final_url: m.final_url.clone(),
            part_path: m.part_path.clone()?,
            final_path: m.final_path.clone()?,
            total_size: None,
            etag: None,
            last_modified: None,
            content_encoding: None,
            resumable: true,
            segments: Vec::new(),
            media: Some(MediaResumeState {
                kind: match self.kind {
                    MediaKind::Dash => "dash".into(),
                    _ => "hls".into(),
                },
                tracks: self.tracks.clone(),
                segment_counts: self.counts.clone(),
                completed,
                work_dir: self.work_dir.clone(),
                streamed_until,
                streamed_parts,
                streamed_bytes,
            }),
        })
    }

    fn start(&self, i: usize) {
        self.lock().active.insert(i);
    }

    fn finish(&self, i: usize, bytes: Option<u64>) {
        let mut g = self.lock();
        g.active.remove(&i);
        if let Some(b) = bytes
            && !g.done[i]
        {
            g.done[i] = true;
            g.done_count += 1;
            g.done_bytes += b;
        }
    }

    fn all_done(&self) -> bool {
        let g = self.lock();
        g.done_count == g.done.len()
    }
}

pub(crate) fn seg_file(work_dir: &Path, global: usize) -> PathBuf {
    work_dir.join(format!("seg-{global:06}.bin"))
}

/// Bounded in-memory sliding window coordinating parallel segment fetchers and the in-order
/// live `ffmpeg` pipe feeder.
struct LiveQueue {
    inner: Mutex<LiveQueueInner>,
    space_notify: Notify,
    feeder_notify: Notify,
    max_buffer_bytes: usize,
    max_window_ahead: usize,
}

struct LiveQueueInner {
    queue: VecDeque<usize>,
    next_to_feed: usize,
    ready: BTreeMap<usize, Vec<u8>>,
    buffered_bytes: usize,
    disk_ready: HashSet<usize>,
    workers_done: bool,
}

impl LiveQueue {
    fn new(
        queue: VecDeque<usize>,
        next_to_feed: usize,
        disk_ready: HashSet<usize>,
        max_buffer_bytes: usize,
        max_window_ahead: usize,
    ) -> Self {
        Self {
            inner: Mutex::new(LiveQueueInner {
                queue,
                next_to_feed,
                ready: BTreeMap::new(),
                buffered_bytes: 0,
                disk_ready,
                workers_done: false,
            }),
            space_notify: Notify::new(),
            feeder_notify: Notify::new(),
            max_buffer_bytes,
            max_window_ahead,
        }
    }

    /// Claims the next segment index for a worker. Always allows `front <= next_to_feed` so
    /// head-of-line segments can never deadlock even if the buffer is full.
    async fn pop_for_worker(&self, stop: &CancellationToken) -> Option<usize> {
        loop {
            if stop.is_cancelled() {
                return None;
            }
            let notified = self.space_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            {
                let mut g = self.inner.lock().expect("live queue lock");
                let &front = g.queue.front()?;
                let must_allow = front <= g.next_to_feed;
                let within_window = front < g.next_to_feed.saturating_add(self.max_window_ahead)
                    && g.buffered_bytes < self.max_buffer_bytes;
                if must_allow || within_window {
                    return g.queue.pop_front();
                }
            }
            tokio::select! {
                _ = notified => {}
                _ = stop.cancelled() => return None,
            }
        }
    }

    fn push_ready(&self, idx: usize, data: Vec<u8>) {
        let mut g = self.inner.lock().expect("live queue lock");
        g.buffered_bytes = g.buffered_bytes.saturating_add(data.len());
        g.ready.insert(idx, data);
        drop(g);
        self.feeder_notify.notify_one();
    }

    fn mark_workers_done(&self) {
        self.inner.lock().expect("live queue lock").workers_done = true;
        self.feeder_notify.notify_waiters();
    }
}

struct FeederOutcome {
    part_name: Option<String>,
    streamed_until: usize,
    streamed_bytes_added: u64,
}

#[allow(clippy::too_many_arguments)]
async fn run_live_feeder(
    live: Arc<LiveQueue>,
    ffmpeg: PathBuf,
    ext: &'static str,
    out_ext: String,
    plan: MediaPlan,
    work_dir: PathBuf,
    part_index: usize,
    initial_streamed_until: usize,
    faststart: bool,
    stop: CancellationToken,
    job: Arc<JobShared>,
) -> Result<FeederOutcome, EngineError> {
    let part_name = format!("part-{part_index:04}.{out_ext}");
    let part_path = work_dir.join(&part_name);
    let init_cache_path = work_dir.join("init-latest.bin");
    let total = plan.total_segments();

    let mut muxer: Option<remux::LivePipeMuxer> = None;
    let mut streamed_bytes_added = 0u64;
    let mut consumed_disk_segs: Vec<usize> = Vec::new();
    let mut fed_until = initial_streamed_until;

    enum NextItem {
        Ram(usize, Vec<u8>),
        Disk(usize),
        Wait,
        Done,
    }

    loop {
        if matches!(
            job.stop_reason(),
            Some(StopReason::Cancel { delete_file: true })
        ) {
            break;
        }
        let notified = live.feeder_notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        let next = {
            let mut g = live.inner.lock().expect("live queue lock");
            let idx = g.next_to_feed;
            if idx >= total {
                NextItem::Done
            } else if g.disk_ready.remove(&idx) {
                NextItem::Disk(idx)
            } else if let Some(data) = g.ready.remove(&idx) {
                g.buffered_bytes = g.buffered_bytes.saturating_sub(data.len());
                NextItem::Ram(idx, data)
            } else if g.workers_done {
                NextItem::Done
            } else {
                NextItem::Wait
            }
        };
        match next {
            NextItem::Done => break,
            NextItem::Wait => {
                tokio::select! {
                    _ = notified => {}
                    _ = stop.cancelled() => {
                        if matches!(
                            job.stop_reason(),
                            Some(StopReason::Cancel { delete_file: true })
                        ) {
                            break;
                        }
                    }
                }
            }
            NextItem::Disk(idx) => {
                let data = tokio::fs::read(seg_file(&work_dir, idx))
                    .await
                    .map_err(|e| EngineError::from_io(&e, 0))?;
                consumed_disk_segs.push(idx);
                let is_init = plan.tracks[0].segments[idx].is_init;
                if is_init {
                    let p = init_cache_path.clone();
                    let bytes = data.clone();
                    tokio::task::spawn_blocking(move || write_segment(&p, &bytes))
                        .await
                        .map_err(EngineError::internal)?
                        .map_err(|e| EngineError::from_io(&e, data.len() as u64))?;
                }
                if muxer.is_none() {
                    let mut m =
                        remux::LivePipeMuxer::spawn(&ffmpeg, ext, &part_path, faststart).await?;
                    if idx > 0 && !is_init && init_cache_path.is_file() {
                        let init_bytes = tokio::fs::read(&init_cache_path)
                            .await
                            .map_err(|e| EngineError::from_io(&e, 0))?;
                        m.write_all(&init_bytes).await?;
                    }
                    muxer = Some(m);
                }
                if let Err(e) = muxer.as_mut().expect("muxer spawned").write_all(&data).await {
                    if let Some(m) = muxer.take() {
                        m.abort();
                    }
                    return Err(e);
                }
                streamed_bytes_added = streamed_bytes_added.saturating_add(data.len() as u64);
                fed_until = idx + 1;
                {
                    let mut g = live.inner.lock().expect("live queue lock");
                    g.next_to_feed = fed_until;
                }
                live.space_notify.notify_waiters();
            }
            NextItem::Ram(idx, data) => {
                live.space_notify.notify_waiters();
                let is_init = plan.tracks[0].segments[idx].is_init;
                if is_init {
                    let p = init_cache_path.clone();
                    let bytes = data.clone();
                    tokio::task::spawn_blocking(move || write_segment(&p, &bytes))
                        .await
                        .map_err(EngineError::internal)?
                        .map_err(|e| EngineError::from_io(&e, data.len() as u64))?;
                }
                if muxer.is_none() {
                    let mut m =
                        remux::LivePipeMuxer::spawn(&ffmpeg, ext, &part_path, faststart).await?;
                    if idx > 0 && !is_init && init_cache_path.is_file() {
                        let init_bytes = tokio::fs::read(&init_cache_path)
                            .await
                            .map_err(|e| EngineError::from_io(&e, 0))?;
                        m.write_all(&init_bytes).await?;
                    }
                    muxer = Some(m);
                }
                if let Err(e) = muxer.as_mut().expect("muxer spawned").write_all(&data).await {
                    if let Some(m) = muxer.take() {
                        m.abort();
                    }
                    return Err(e);
                }
                streamed_bytes_added = streamed_bytes_added.saturating_add(data.len() as u64);
                fed_until = idx + 1;
                {
                    let mut g = live.inner.lock().expect("live queue lock");
                    g.next_to_feed = fed_until;
                }
                live.space_notify.notify_waiters();
            }
        }
    }

    if matches!(
        job.stop_reason(),
        Some(StopReason::Cancel { delete_file: true })
    ) {
        if let Some(m) = muxer {
            m.abort();
        }
        return Ok(FeederOutcome {
            part_name: None,
            streamed_until: initial_streamed_until,
            streamed_bytes_added: 0,
        });
    }

    let finalized_part = if let Some(m) = muxer {
        m.finish().await?;
        Some(part_name)
    } else {
        None
    };

    // Segments now safely inside the finalized MP4 part can be removed from disk.
    for idx in consumed_disk_segs {
        let _ = std::fs::remove_file(seg_file(&work_dir, idx));
    }

    // Flush any remaining out-of-order RAM segments to disk so pause/error loses zero work.
    let leftover: Vec<(usize, Vec<u8>)> = {
        let mut g = live.inner.lock().expect("live queue lock");
        g.buffered_bytes = 0;
        std::mem::take(&mut g.ready).into_iter().collect()
    };
    if !leftover.is_empty() {
        let wd = work_dir.clone();
        tokio::task::spawn_blocking(move || -> std::io::Result<()> {
            for (idx, data) in leftover {
                write_segment(&seg_file(&wd, idx), &data)?;
            }
            Ok(())
        })
        .await
        .map_err(EngineError::internal)?
        .map_err(|e| EngineError::from_io(&e, 0))?;
    }

    Ok(FeederOutcome {
        part_name: finalized_part,
        streamed_until: fed_until,
        streamed_bytes_added,
    })
}

/// Shared state of the segment workers.
struct Fetch {
    client: reqwest::Client,
    headers: StreamHeaders,
    plan: MediaPlan,
    progress: Arc<MediaProgress>,
    queue: Mutex<VecDeque<usize>>,
    live: Option<Arc<LiveQueue>>,
    keys: tokio::sync::Mutex<HashMap<Url, [u8; 16]>>,
    limiters: Vec<Arc<RateLimiter>>,
    work_dir: PathBuf,
    read_timeout: Duration,
    max_retries: u32,
    job: Arc<JobShared>,
}

impl Fetch {
    async fn key(&self, uri: &Url) -> Result<[u8; 16], EngineError> {
        let mut keys = self.keys.lock().await;
        if let Some(k) = keys.get(uri) {
            return Ok(*k);
        }
        let body: Vec<u8> = if uri.scheme().eq_ignore_ascii_case("data") {
            decode_data_uri(uri.as_str())?
        } else {
            let resp = self
                .client
                .get(uri.clone())
                .headers(self.headers.for_url(uri))
                .send()
                .await
                .map_err(|e| EngineError::network(error_chain(&e)))?;
            if !resp.status().is_success() {
                return Err(EngineError::Http {
                    status: resp.status().as_u16(),
                });
            }
            resp.bytes()
                .await
                .map_err(|e| EngineError::network(error_chain(&e)))?
                .to_vec()
        };
        let key: [u8; 16] = body.as_slice().try_into().map_err(|_| EngineError::Hls {
            message: format!("AES-128 key has {} bytes, expected 16", body.len()),
        })?;
        keys.insert(uri.clone(), key);
        Ok(key)
    }

    /// Downloads one segment into memory (rate limited), decrypting if needed.
    async fn download(&self, seg: &MediaSegment) -> Result<Vec<u8>, EngineError> {
        let mut rb = self
            .client
            .get(seg.url.clone())
            .headers(self.headers.for_url(&seg.url));
        if let Some((a, b)) = seg.range {
            rb = rb.header(header::RANGE, format!("bytes={a}-{}", b - 1));
        }
        let mut resp = rb.send().await.map_err(|e| {
            if e.is_timeout() {
                EngineError::Timeout
            } else {
                EngineError::network(error_chain(&e))
            }
        })?;
        let status = resp.status().as_u16();
        let skip = match (status, seg.range) {
            (206, Some((a, _))) => {
                let start = header_string(resp.headers(), header::CONTENT_RANGE)
                    .and_then(|v| parse_content_range(&v))
                    .map(|(s, _, _)| s);
                if start != Some(a) {
                    return Err(EngineError::network(
                        "unexpected Content-Range for a media segment",
                    ));
                }
                0
            }
            // Server ignored the range: cut the slice out of the full body.
            (200, Some((a, _))) => a,
            (200, None) | (206, None) => 0,
            (s, _) => return Err(EngineError::Http { status: s }),
        };
        let want = seg.range.map(|(a, b)| b - a);
        let mut data = Vec::with_capacity(want.unwrap_or(1 << 20) as usize);
        let mut seen = 0u64;
        loop {
            let chunk = tokio::time::timeout(self.read_timeout, resp.chunk())
                .await
                .map_err(|_| EngineError::Timeout)?
                .map_err(|e| EngineError::network(error_chain(&e)))?;
            let Some(chunk) = chunk else { break };
            acquire_all(&self.limiters, chunk.len() as u64).await;
            let start = seen;
            seen += chunk.len() as u64;
            // Keep only [skip, skip + want).
            let lo = skip.saturating_sub(start).min(chunk.len() as u64) as usize;
            let mut hi = chunk.len();
            if let Some(w) = want {
                let limit = (skip + w).saturating_sub(start).min(chunk.len() as u64) as usize;
                hi = hi.min(limit);
            }
            if lo < hi {
                data.extend_from_slice(&chunk[lo..hi]);
                self.progress
                    .downloaded
                    .fetch_add((hi - lo) as u64, Ordering::Relaxed);
            }
            if want.is_some_and(|w| data.len() as u64 >= w) {
                break;
            }
        }
        if let Some(w) = want
            && (data.len() as u64) < w
        {
            // Undo the partial accounting: the segment will be fetched again.
            self.progress
                .downloaded
                .fetch_sub(data.len() as u64, Ordering::Relaxed);
            return Err(EngineError::network("media segment truncated"));
        }
        if let Some(k) = &seg.key {
            let key = self.key(&k.uri).await?;
            let before = data.len();
            data = hls::decrypt_aes128(&key, &k.iv, data)?;
            // Account the padding removed by decryption.
            self.progress
                .downloaded
                .fetch_sub((before - data.len()) as u64, Ordering::Relaxed);
        }
        if !seg.is_init {
            data = strip_disguised_image_prefix(data);
        }
        Ok(data)
    }

    async fn worker(
        self: Arc<Self>,
        stop: tokio_util::sync::CancellationToken,
    ) -> Result<(), EngineError> {
        loop {
            if stop.is_cancelled() {
                return Ok(());
            }
            let global = match &self.live {
                Some(live) => match live.pop_for_worker(&stop).await {
                    Some(g) => g,
                    None => return Ok(()),
                },
                None => match self.queue.lock().expect("media queue").pop_front() {
                    Some(g) => g,
                    None => return Ok(()),
                },
            };
            let (t, s) = self.plan.locate(global);
            let seg = self.plan.tracks[t].segments[s].clone();
            self.progress.start(global);
            let mut backoff = Backoff::default();
            let mut attempt = 0u32;
            let data = loop {
                let r = tokio::select! {
                    r = self.download(&seg) => r,
                    _ = stop.cancelled() => {
                        self.progress.finish(global, None);
                        return Ok(());
                    }
                };
                match r {
                    Ok(d) => break d,
                    Err(e) if e.is_transient() && attempt < self.max_retries => {
                        attempt += 1;
                        let delay = backoff.next_delay();
                        self.job.emit(DownloadEvent::Retrying {
                            reason: e.to_string(),
                            attempt,
                            delay,
                        });
                        tokio::select! {
                            _ = tokio::time::sleep(delay) => {}
                            _ = stop.cancelled() => {
                                self.progress.finish(global, None);
                                return Ok(());
                            }
                        }
                    }
                    Err(e) => {
                        self.progress.finish(global, None);
                        return Err(e);
                    }
                }
            };
            let len = data.len() as u64;
            if let Some(live) = &self.live {
                self.progress.finish(global, Some(len));
                live.push_ready(global, data);
            } else {
                let path = seg_file(&self.work_dir, global);
                tokio::task::spawn_blocking(move || write_segment(&path, &data))
                    .await
                    .map_err(EngineError::internal)?
                    .map_err(|e| EngineError::from_io(&e, len))?;
                self.progress.finish(global, Some(len));
            }
        }
    }
}

/// Writes a segment file durably: `.tmp` → fsync → rename.
fn write_segment(path: &Path, data: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let tmp = path.with_extension("tmp");
    let mut f = std::fs::File::create(&tmp)?;
    f.write_all(data)?;
    f.sync_data()?;
    drop(f);
    std::fs::rename(&tmp, path)
}

/// Concatenates the segments of each track into `track{t}.{ext}` files.
fn concat_tracks(plan: &MediaPlan, work_dir: &Path) -> std::io::Result<Vec<PathBuf>> {
    use std::io::Write;
    let mut out = Vec::new();
    let mut global = 0usize;
    for (t, track) in plan.tracks.iter().enumerate() {
        let path = work_dir.join(format!("track{t}.{}", track.ext));
        let mut w = std::io::BufWriter::with_capacity(1 << 20, std::fs::File::create(&path)?);
        for _ in &track.segments {
            let mut r = std::fs::File::open(seg_file(work_dir, global))?;
            std::io::copy(&mut r, &mut w)?;
            global += 1;
        }
        w.flush()?;
        w.into_inner().map_err(|e| e.into_error())?.sync_all()?;
        out.push(path);
    }
    Ok(out)
}

/// Decodes an inline RFC 2397 `data:` URI (used by some HLS playlists for AES-128 keys).
fn decode_data_uri(raw: &str) -> Result<Vec<u8>, EngineError> {
    use base64::Engine as _;
    let rest = raw
        .strip_prefix("data:")
        .or_else(|| raw.strip_prefix("DATA:"))
        .ok_or_else(|| EngineError::Hls {
            message: "invalid data: key URI".into(),
        })?;
    let (meta, payload) = rest.split_once(',').ok_or_else(|| EngineError::Hls {
        message: "malformed data: key URI (missing comma)".into(),
    })?;
    let is_b64 = meta
        .split(';')
        .any(|p| p.trim().eq_ignore_ascii_case("base64"));
    if is_b64 {
        let cleaned: String = payload.chars().filter(|c| !c.is_ascii_whitespace()).collect();
        base64::engine::general_purpose::STANDARD
            .decode(cleaned)
            .map_err(|e| EngineError::Hls {
                message: format!("invalid base64 AES-128 key: {e}"),
            })
    } else {
        Ok(percent_encoding::percent_decode_str(payload)
            .collect::<Vec<u8>>())
    }
}

/// Strips fake PNG/GIF/JPEG/BMP/WebP headers prepended to disguised MPEG-TS / fMP4 segments.
fn strip_disguised_image_prefix(mut data: Vec<u8>) -> Vec<u8> {
    if data.len() < 16 {
        return data;
    }
    let disguised = data.starts_with(b"\x89PNG\r\n\x1a\n")
        || data.starts_with(b"GIF87a")
        || data.starts_with(b"GIF89a")
        || data.starts_with(&[0xFF, 0xD8, 0xFF])
        || data.starts_with(b"BM")
        || (data.starts_with(b"RIFF") && &data[8..12] == b"WEBP");
    if !disguised {
        return data;
    }
    let limit = data.len().min(2048);
    // Look for MPEG-TS sync byte 0x47 repeating 188 bytes later.
    for i in 1..limit {
        if data[i] == 0x47
            && data.get(i + 188) == Some(&0x47)
            && (i + 376 >= data.len() || data.get(i + 376) == Some(&0x47))
        {
            data.drain(..i);
            return data;
        }
    }
    // Look for an ISO BMFF / fMP4 box (`ftyp`, `styp`, `moof`).
    for i in 4..limit.saturating_sub(4) {
        if matches!(&data[i..i + 4], b"ftyp" | b"styp" | b"moof") {
            let start = i - 4;
            data.drain(..start);
            return data;
        }
    }
    data
}

/// Detects the stream kind from the requested kind, URL and content.
fn detect_kind(kind: MediaKind, url: &Url, text: &str) -> Result<MediaKind, EngineError> {
    match kind {
        MediaKind::Hls | MediaKind::Dash | MediaKind::Paired => Ok(kind),
        MediaKind::Auto => {
            let path = url.path().to_ascii_lowercase();
            if path.ends_with(".m3u8")
                || path.ends_with(".m3u")
                || text.trim_start().starts_with("#EXTM3U")
            {
                Ok(MediaKind::Hls)
            } else if path.ends_with(".mpd") || text.contains("<MPD") {
                Ok(MediaKind::Dash)
            } else {
                Err(EngineError::Unsupported {
                    message: "not an HLS playlist or DASH manifest".into(),
                })
            }
        }
    }
}

fn direct_ext_for_url(url: &Url, fallback: &'static str) -> &'static str {
    let p = url.path().to_ascii_lowercase();
    if p.ends_with(".webm") {
        "webm"
    } else if p.ends_with(".m4a") {
        "m4a"
    } else if p.ends_with(".aac") {
        "aac"
    } else if p.ends_with(".mp3") {
        "mp3"
    } else if p.ends_with(".opus") || p.ends_with(".ogg") {
        "opus"
    } else if p.ends_with(".mp4") || p.ends_with(".m4v") || p.ends_with(".m4s") {
        "mp4"
    } else {
        fallback
    }
}

fn stopped(job: &JobShared) -> EngineError {
    match job.stop_reason() {
        Some(StopReason::Cancel { .. }) => EngineError::Cancelled,
        _ => EngineError::Paused,
    }
}

/// Entry point of a media job.
pub(crate) async fn run(
    engine: Arc<EngineInner>,
    job: Arc<JobShared>,
    req: MediaRequest,
    resume: Option<ResumeState>,
    extra_limiters: Vec<Arc<RateLimiter>>,
    mut cmd_rx: tokio::sync::mpsc::UnboundedReceiver<Command>,
) -> (Result<Completed, EngineError>, Option<ResumeState>) {
    let run_started = Instant::now();
    let r = tokio::select! {
        r = run_inner(&engine, &job, &req, resume, extra_limiters, run_started) => r,
        // Media jobs accept no live commands except the speed limit (handled by the limiter);
        // reject URL changes explicitly.
        _ = async {
            while let Some(cmd) = cmd_rx.recv().await {
                if let Command::ChangeUrl(_, reply) = cmd {
                    let _ = reply.send(Err(EngineError::Unsupported { message: "changing the address of a stream".into() }));
                }
            }
            std::future::pending::<()>().await
        } => unreachable!("the command loop never ends"),
    };
    match r {
        Ok(c) => (Ok(c), None),
        Err(failure) => {
            let (e, state) = *failure;
            if let (EngineError::Cancelled, Some(StopReason::Cancel { delete_file: true })) =
                (&e, job.stop_reason())
                && let Some(s) = &state
                && let Some(m) = &s.media
            {
                let _ = std::fs::remove_dir_all(&m.work_dir);
                return (Err(e), None);
            }
            (Err(e), state)
        }
    }
}

/// Failure with the resume state to keep (boxed: the pair is large).
type MediaResult = Result<Completed, Box<(EngineError, Option<ResumeState>)>>;

async fn run_inner(
    engine: &Arc<EngineInner>,
    job: &Arc<JobShared>,
    req: &MediaRequest,
    resume: Option<ResumeState>,
    extra_limiters: Vec<Arc<RateLimiter>>,
    run_started: Instant,
) -> MediaResult {
    let cfg = engine.config();
    let fail = |e: EngineError| Box::new((e, None));
    let connections = engine.connections(req.connections);
    let spec = ClientSpec {
        proxy: req
            .proxy
            .clone()
            .unwrap_or_else(|| cfg.default_proxy.clone()),
        http: req.http,
        connect_timeout: cfg.connect_timeout,
        read_timeout: cfg.read_timeout,
        user_agent: req
            .user_agent
            .clone()
            .filter(|u| !u.is_empty())
            .unwrap_or_else(|| cfg.user_agent.clone()),
        tls: engine.tls().map_err(fail)?,
        cookies: Default::default(),
        job: Arc::downgrade(job),
        pool_max_idle: connections,
    };
    let client = build_client(&spec).map_err(fail)?;
    let cookies = merged_cookies(&req.headers, req.cookies.as_deref());
    let headers = StreamHeaders::new(
        base_headers(&req.headers, cookies.as_deref(), req.referer.as_deref()).map_err(fail)?,
        req.url.clone(),
    );

    // Resolve the manifest (or construct a direct paired-track plan for split video + audio URLs).
    let (manifest_url, kind, plan) = if req.kind == MediaKind::Paired || req.audio_url.is_some() {
        let mut tracks = vec![Track {
            id: req.url.to_string(),
            ext: direct_ext_for_url(&req.url, "mp4"),
            segments: vec![MediaSegment {
                url: req.url.clone(),
                range: None,
                key: None,
                is_init: false,
            }],
        }];
        if let Some(audio_url) = &req.audio_url {
            tracks.push(Track {
                id: audio_url.to_string(),
                ext: direct_ext_for_url(audio_url, "m4a"),
                segments: vec![MediaSegment {
                    url: audio_url.clone(),
                    range: None,
                    key: None,
                    is_init: false,
                }],
            });
        }
        (
            req.url.clone(),
            MediaKind::Paired,
            MediaPlan {
                kind: MediaKind::Paired,
                tracks,
                name: name_from_manifest(&req.url),
            },
        )
    } else {
        let own_headers = headers.for_url(&req.url);
        let (text, manifest_url) = tokio::select! {
            r = fetch_text(&client, &own_headers, &req.url) => r.map_err(fail)?,
            _ = job.stop.cancelled() => return Err(Box::new((stopped(job), None))),
        };
        let kind = detect_kind(req.kind, &manifest_url, &text).map_err(fail)?;
        let plan = tokio::select! {
            r = async {
                match kind {
                    MediaKind::Dash => dash::plan(&client, &own_headers, &manifest_url, &text, req.variant).await,
                    _ => hls::plan(&client, &headers, &manifest_url, &text, req.variant).await,
                }
            } => r.map_err(fail)?,
            _ = job.stop.cancelled() => return Err(Box::new((stopped(job), None))),
        };
        (manifest_url, kind, plan)
    };
    if plan.total_segments() == 0 {
        return Err(fail(EngineError::Unsupported {
            message: "the stream has no segments".into(),
        }));
    }
    let ffmpeg = remux::ffmpeg_path(cfg.ffmpeg_path.as_deref());
    let can_remux = req.remux && remux::available(&ffmpeg).await;
    let faststart = cfg.mp4_faststart;

    // Destination and work directory.
    let (final_path, work_dir, done, streamed_until, streamed_parts, streamed_bytes) =
        match resume.filter(|r| r.kind == ResumeKind::Media) {
            Some(r) => {
                let m = r.media.clone().ok_or_else(|| {
                    fail(EngineError::InvalidResumeState {
                        message: "media state missing".into(),
                    })
                })?;
                let ids: Vec<String> = plan.tracks.iter().map(|t| t.id.clone()).collect();
                let counts: Vec<u32> = plan
                    .tracks
                    .iter()
                    .map(|t| t.segments.len() as u32)
                    .collect();
                if ids != m.tracks || counts != m.segment_counts {
                    return Err(Box::new((EngineError::ValidatorMismatch, Some(r))));
                }
                std::fs::create_dir_all(&m.work_dir)
                    .map_err(|e| fail(EngineError::from_io(&e, 0)))?;
                let total = plan.total_segments();
                let streamed_until = (m.streamed_until as usize).min(total);
                if streamed_until > 0 {
                    if !can_remux || plan.tracks.len() != 1 {
                        return Err(fail(EngineError::InvalidResumeState {
                            message: "cannot resume streamed MP4 parts without ffmpeg".into(),
                        }));
                    }
                    if m.streamed_parts.is_empty()
                        || !m
                            .streamed_parts
                            .iter()
                            .all(|p| m.work_dir.join(p).is_file())
                    {
                        return Err(fail(EngineError::InvalidResumeState {
                            message: "streamed media part file is missing".into(),
                        }));
                    }
                }
                let mut done = vec![false; total];
                for d in done.iter_mut().take(streamed_until) {
                    *d = true;
                }
                for &i in &m.completed {
                    let idx = i as usize;
                    if idx >= streamed_until
                        && let Some(d) = done.get_mut(idx)
                        && seg_file(&m.work_dir, idx).is_file()
                    {
                        *d = true;
                    }
                }
                (
                    r.final_path,
                    m.work_dir,
                    done,
                    streamed_until,
                    m.streamed_parts,
                    m.streamed_bytes,
                )
            }
            None => {
                let all_webm = !plan.tracks.is_empty()
                    && plan.tracks.iter().all(|t| t.ext == "webm");
                let has_webm = plan.tracks.iter().any(|t| t.ext == "webm");
                let audio_only = req.variant == crate::request::VariantSelection::AudioOnly
                    && plan.tracks.len() == 1;
                let default_ext = if can_remux {
                    if all_webm {
                        "webm"
                    } else if has_webm {
                        "mkv"
                    } else if audio_only {
                        match plan.tracks[0].ext {
                            "webm" => "webm",
                            "aac" => "aac",
                            "mp3" => "mp3",
                            "opus" => "opus",
                            _ => "m4a",
                        }
                    } else {
                        "mp4"
                    }
                } else {
                    plan.tracks
                        .first()
                        .map(|t| t.ext)
                        .unwrap_or(if kind == MediaKind::Dash { "mp4" } else { "ts" })
                };
                let name = match &req.destination.file_name {
                    Some(n) if !n.trim().is_empty() => {
                        let clean = filename::sanitize(n);
                        // Avoid muxing WebM tracks into an .mp4 path (ffmpeg rejects VP8/Vorbis in MP4).
                        if can_remux && has_webm && clean.to_ascii_lowercase().ends_with(".mp4") {
                            let stem = &clean[..clean.len() - 4];
                            format!("{stem}.{default_ext}")
                        } else {
                            clean
                        }
                    }
                    _ => filename::sanitize(&format!("{}.{default_ext}", plan.name)),
                };
                std::fs::create_dir_all(&req.destination.dir)
                    .map_err(|e| fail(EngineError::from_io(&e, 0)))?;
                let (final_path, work_dir) = claim_work_dir(
                    &req.destination.dir,
                    &name,
                    &cfg.temp_suffix,
                    req.destination.conflict,
                )
                .map_err(fail)?;
                let total = plan.total_segments();
                (
                    final_path,
                    work_dir,
                    vec![false; total],
                    0,
                    Vec::new(),
                    0,
                )
            }
        };
    let disk_done_bytes: u64 = done
        .iter()
        .enumerate()
        .skip(streamed_until)
        .filter(|(_, d)| **d)
        .filter_map(|(i, _)| {
            std::fs::metadata(seg_file(&work_dir, i))
                .ok()
                .map(|m| m.len())
        })
        .sum();
    let done_bytes = streamed_bytes.saturating_add(disk_done_bytes);
    let progress = Arc::new(MediaProgress::new(
        &plan,
        work_dir.clone(),
        done.clone(),
        done_bytes,
        streamed_until,
        streamed_parts.clone(),
        streamed_bytes,
    ));
    {
        let mut m = job.meta();
        m.final_url = Some(manifest_url.clone());
        m.part_path = Some(work_dir.clone());
        m.final_path = Some(final_path.clone());
        m.resumable = true;
    }
    job.set_source(ProgressSource::Media(progress.clone()));
    job.emit(DownloadEvent::Probed(ProbeInfo {
        final_url: manifest_url.clone(),
        file_name: final_path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default(),
        size: None,
        resumable: true,
        mime: Some(if can_remux || kind == MediaKind::Dash {
            "video/mp4".into()
        } else {
            "video/mp2t".into()
        }),
        etag: None,
        last_modified: None,
        accept_ranges: false,
        content_encoding: None,
    }));
    job.set_state(DownloadState::Downloading);

    // Parallel segment download.
    // Single-track remuxable streams pipe in-order segments directly into ffmpeg while
    // downloading (zero intermediate segment flood / track0.ts copy, ~1x disk space).
    let use_live_pipe = can_remux && plan.tracks.len() == 1;
    let mut limiters = vec![job.limiter.clone()];
    limiters.extend(extra_limiters);
    limiters.push(engine.global.clone());
    let before = progress.downloaded();
    let pending: VecDeque<usize> = done
        .iter()
        .enumerate()
        .filter(|(_, d)| !**d)
        .map(|(i, _)| i)
        .collect();
    let stop = job.stop.child_token();

    let (live, mut feeder) = if use_live_pipe {
        let disk_ready: HashSet<usize> = done
            .iter()
            .enumerate()
            .skip(streamed_until)
            .filter(|(_, d)| **d)
            .map(|(i, _)| i)
            .collect();
        let max_buffer_bytes = (cfg.memory_budget.saturating_mul(2)).clamp(64 << 20, 256 << 20);
        let max_window_ahead = (connections * 4).max(16);
        let live = Arc::new(LiveQueue::new(
            pending.clone(),
            streamed_until,
            disk_ready,
            max_buffer_bytes,
            max_window_ahead,
        ));
        let part_index = streamed_parts.len();
        let out_ext = final_path
            .extension()
            .map(|e| e.to_string_lossy().to_ascii_lowercase())
            .filter(|e| !e.is_empty())
            .unwrap_or_else(|| "mp4".into());
        let handle = tokio::spawn(run_live_feeder(
            live.clone(),
            ffmpeg.clone(),
            plan.tracks[0].ext,
            out_ext,
            plan.clone(),
            work_dir.clone(),
            part_index,
            streamed_until,
            faststart,
            stop.clone(),
            job.clone(),
        ));
        (Some(live), Some(handle))
    } else {
        (None, None)
    };

    let fetch = Arc::new(Fetch {
        client,
        headers,
        plan: plan.clone(),
        progress: progress.clone(),
        queue: Mutex::new(if live.is_some() {
            VecDeque::new()
        } else {
            pending
        }),
        live: live.clone(),
        keys: tokio::sync::Mutex::new(HashMap::new()),
        limiters,
        work_dir: work_dir.clone(),
        read_timeout: cfg.read_timeout,
        max_retries: req.max_retries.unwrap_or(cfg.max_retries),
        job: job.clone(),
    });
    let mut workers = tokio::task::JoinSet::new();
    for _ in 0..connections {
        workers.spawn(fetch.clone().worker(stop.clone()));
    }
    let mut meter_tick = tokio::time::interval(Duration::from_millis(250));
    let mut error: Option<EngineError> = None;
    let mut feeder_outcome: Option<FeederOutcome> = None;
    while !workers.is_empty() {
        tokio::select! {
            Some(r) = workers.join_next() => {
                let r = r.unwrap_or_else(|e| Err(EngineError::internal(format!("segment worker panicked: {e}"))));
                if let Err(e) = r {
                    error.get_or_insert(e);
                    stop.cancel();
                }
            }
            r = async { feeder.as_mut().expect("checked").await }, if feeder.is_some() => {
                feeder = None;
                match r.unwrap_or_else(|e| Err(EngineError::internal(format!("remux feeder panicked: {e}")))) {
                    Ok(outcome) => feeder_outcome = Some(outcome),
                    Err(e) => {
                        error.get_or_insert(e);
                        stop.cancel();
                    }
                }
            }
            _ = meter_tick.tick() => {
                let active = progress.lock().active.len() as u32;
                job.update_rates(progress.downloaded(), progress.total_estimate(), active, connections as u32);
            }
        }
    }
    if let Some(live) = &live {
        live.mark_workers_done();
    }
    if let Some(handle) = feeder.take() {
        match handle
            .await
            .unwrap_or_else(|e| Err(EngineError::internal(format!("remux feeder panicked: {e}"))))
        {
            Ok(outcome) => feeder_outcome = Some(outcome),
            Err(e) => {
                error.get_or_insert(e);
            }
        }
    }
    if let Some(outcome) = feeder_outcome
        && let Some(part_name) = outcome.part_name
    {
        progress.record_streamed_part(
            outcome.streamed_until,
            part_name,
            outcome.streamed_bytes_added,
        );
    }

    let state = progress.resume_state(job);
    if let Some(e) = error {
        return Err(Box::new((e, state)));
    }
    if job.stop.is_cancelled() && !progress.all_done() {
        return Err(Box::new((stopped(job), state)));
    }

    // Finalize / Merge.
    let mut warning = None;
    let mut extra_files = Vec::new();
    let output = if use_live_pipe {
        let parts: Vec<PathBuf> = progress
            .streamed_parts()
            .into_iter()
            .map(|p| work_dir.join(p))
            .collect();
        match parts.as_slice() {
            [single] => {
                job.set_state(DownloadState::Finalizing);
                place(single, &final_path, req.destination.conflict)
                    .map_err(|e| Box::new((e, state.clone())))?
            }
            many if !many.is_empty() => {
                job.start_merge();
                let remux_ext = final_path
            .extension()
            .map(|e| e.to_string_lossy().to_ascii_lowercase())
            .unwrap_or_else(|| "mp4".into());
        let tmp = part_path_for(&final_path, &format!(".remux.{remux_ext}"));
                let job_p = job.clone();
                tokio::select! {
                    r = remux::concat_mp4_parts(
                        &ffmpeg,
                        many,
                        &work_dir,
                        &tmp,
                        faststart,
                        move |done, total| job_p.update_merge_progress(done, total),
                    ) => r.map_err(|e| Box::new((e, state.clone())))?,
                    _ = job.stop.cancelled() => {
                        let _ = std::fs::remove_file(&tmp);
                        return Err(Box::new((stopped(job), state)));
                    }
                }
                place(&tmp, &final_path, req.destination.conflict)
                    .map_err(|e| Box::new((e, state.clone())))?
            }
            _ => {
                return Err(Box::new((
                    EngineError::Remux {
                        message: "live remux produced no output parts".into(),
                    },
                    state,
                )));
            }
        }
    } else if can_remux {
        // Dual-track (e.g. DASH video+audio or HLS separate audio): pipe segments directly into
        // ffmpeg without writing intermediate track0.*/track1.* files.
        job.start_merge();
        let mut slices = Vec::with_capacity(plan.tracks.len());
        let mut start = 0usize;
        for track in &plan.tracks {
            slices.push(remux::TrackSlice {
                start,
                count: track.segments.len(),
                ext: track.ext,
            });
            start += track.segments.len();
        }
        let remux_ext = final_path
            .extension()
            .map(|e| e.to_string_lossy().to_ascii_lowercase())
            .unwrap_or_else(|| "mp4".into());
        let tmp = part_path_for(&final_path, &format!(".remux.{remux_ext}"));
        let job_p = job.clone();
        tokio::select! {
            r = remux::mux_from_segments(
                &ffmpeg,
                &slices,
                &work_dir,
                &tmp,
                faststart,
                move |done, total| job_p.update_merge_progress(done, total),
            ) => r.map_err(|e| Box::new((e, state.clone())))?,
            _ = job.stop.cancelled() => {
                let _ = std::fs::remove_file(&tmp);
                return Err(Box::new((stopped(job), state)));
            }
        }
        place(&tmp, &final_path, req.destination.conflict)
            .map_err(|e| Box::new((e, state.clone())))?
    } else {
        job.set_state(DownloadState::Merging);
        let plan2 = plan.clone();
        let wd = work_dir.clone();
        let tracks = tokio::task::spawn_blocking(move || concat_tracks(&plan2, &wd))
            .await
            .map_err(|e| Box::new((EngineError::internal(e), state.clone())))?
            .map_err(|e| Box::new((EngineError::from_io(&e, 0), state.clone())))?;
        warning = Some(if req.remux {
            "ffmpeg was not found; the stream was saved without remuxing".to_string()
        } else {
            "remuxing disabled; the stream was saved as downloaded".to_string()
        });
        let main = place(&tracks[0], &final_path, req.destination.conflict)
            .map_err(|e| Box::new((e, state.clone())))?;
        for (t, path) in tracks.iter().enumerate().skip(1) {
            let stem = main
                .file_stem()
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_default();
            let target = main.with_file_name(format!(
                "{stem}.{}.{}",
                if t == 1 { "audio" } else { "extra" },
                plan.tracks[t].ext
            ));
            extra_files.push(
                place(path, &target, ConflictPolicy::Rename)
                    .map_err(|e| Box::new((e, state.clone())))?,
            );
        }
        main
    };
    let _ = std::fs::remove_dir_all(&work_dir);
    let size = std::fs::metadata(&output).map(|m| m.len()).unwrap_or(0);
    {
        let mut m = job.meta();
        m.final_path = Some(output.clone());
        m.total = Some(size);
    }
    Ok(Completed {
        path: output,
        size,
        checksum_ok: None,
        elapsed: run_started.elapsed(),
        transferred: progress.downloaded().saturating_sub(before),
        extra_files,
        warning,
    })
}

/// Chooses the final path and creates its work directory atomically.
fn claim_work_dir(
    dir: &Path,
    name: &str,
    suffix: &str,
    conflict: ConflictPolicy,
) -> Result<(PathBuf, PathBuf), EngineError> {
    let dsuffix = format!("{suffix}.d");
    for n in 0..10_000u32 {
        let candidate = if n == 0 {
            name.to_string()
        } else {
            filename::numbered_name(name, n)
        };
        let final_path = dir.join(&candidate);
        if final_path.exists() {
            match conflict {
                ConflictPolicy::Rename => continue,
                ConflictPolicy::Fail => return Err(EngineError::FileExists { path: final_path }),
                ConflictPolicy::Overwrite => {}
            }
        }
        let work = part_path_for(&final_path, &dsuffix);
        match std::fs::create_dir(&work) {
            Ok(()) => return Ok((final_path, work)),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                if conflict == ConflictPolicy::Rename {
                    continue;
                }
                return Ok((final_path, work));
            }
            Err(e) => return Err(EngineError::from_io(&e, 0)),
        }
    }
    Err(EngineError::FileExists {
        path: dir.join(name),
    })
}

/// Moves a finished output into place according to the conflict policy.
fn place(from: &Path, to: &Path, conflict: ConflictPolicy) -> Result<PathBuf, EngineError> {
    let io = |e: std::io::Error| EngineError::Io {
        message: format!("cannot move {}: {e}", from.display()),
    };
    match conflict {
        ConflictPolicy::Overwrite => storage::rename_replace(from, to)
            .map(|_| to.to_path_buf())
            .map_err(io),
        ConflictPolicy::Fail => {
            if storage::rename_no_replace(from, to).map_err(io)? {
                Ok(to.to_path_buf())
            } else {
                Err(EngineError::FileExists {
                    path: to.to_path_buf(),
                })
            }
        }
        ConflictPolicy::Rename => {
            let name = to
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default();
            for n in 0..10_000u32 {
                let candidate = if n == 0 {
                    to.to_path_buf()
                } else {
                    to.with_file_name(filename::numbered_name(&name, n))
                };
                if storage::rename_no_replace(from, &candidate).map_err(io)? {
                    return Ok(candidate);
                }
            }
            Err(EngineError::FileExists {
                path: to.to_path_buf(),
            })
        }
    }
}

/// Base name for a manifest URL (`.../master.m3u8` → `master`).
pub(crate) fn name_from_manifest(url: &Url) -> String {
    let name = filename::name_from_url(url).unwrap_or_else(|| "video".into());
    let stem = match name.rsplit_once('.') {
        Some((s, ext)) if ["m3u8", "m3u", "mpd"].contains(&ext.to_ascii_lowercase().as_str()) => {
            s.to_string()
        }
        _ => name,
    };
    if stem.is_empty() {
        "video".into()
    } else {
        stem
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kind_detection_and_names() {
        let mut req = MediaRequest::new(Url::parse("http://h/a.m3u8").unwrap(), ".");
        assert_eq!(
            detect_kind(req.kind, &req.url.clone(), "").unwrap(),
            MediaKind::Hls
        );
        let u = Url::parse("http://h/x?y").unwrap();
        assert_eq!(
            detect_kind(req.kind, &u, "<?xml?><MPD>").unwrap(),
            MediaKind::Dash
        );
        assert!(detect_kind(req.kind, &u, "hello").is_err());
        req.kind = MediaKind::Dash;
        assert_eq!(
            detect_kind(req.kind, &u, "#EXTM3U").unwrap(),
            MediaKind::Dash
        );
        assert_eq!(
            name_from_manifest(&Url::parse("http://h/v/master.m3u8").unwrap()),
            "master"
        );
        assert_eq!(
            name_from_manifest(&Url::parse("http://h/").unwrap()),
            "video"
        );
    }

    #[test]
    fn credentials_stay_with_the_streams_site() {
        let mut h = HeaderMap::new();
        h.insert(header::COOKIE, "sid=secret".parse().unwrap());
        h.insert(header::AUTHORIZATION, "Bearer tok".parse().unwrap());
        h.insert(header::REFERER, "https://www.example.com/".parse().unwrap());
        let own = Url::parse("https://www.example.com/video/master.m3u8").unwrap();
        let headers = StreamHeaders::new(h, own);
        let sent = |url: &str| {
            let h = headers.for_url(&Url::parse(url).unwrap());
            assert!(h.contains_key(header::REFERER), "{url}");
            (
                h.contains_key(header::COOKIE),
                h.contains_key(header::AUTHORIZATION),
            )
        };
        // The link's own origin: everything.
        assert_eq!(sent("https://www.example.com/video/seg0.ts"), (true, true));
        // A sibling subdomain or the parent domain: the cookies, not the Authorization header.
        assert_eq!(sent("https://media.example.com/seg0.ts"), (true, false));
        assert_eq!(sent("https://example.com/key.bin"), (true, false));
        // Another site, a shared host's other tenant, or plain http: neither.
        assert_eq!(sent("https://cdn.other.net/seg0.ts"), (false, false));
        assert_eq!(sent("https://example.com.evil.net/key.bin"), (false, false));
        assert_eq!(sent("http://www.example.com/video/seg0.ts"), (false, false));
        assert_eq!(sent("http://media.example.com/seg0.ts"), (false, false));
    }

    #[test]
    fn work_dir_claiming() {
        let dir = tempfile::tempdir().unwrap();
        let (f1, w1) =
            claim_work_dir(dir.path(), "v.mp4", ".prismpart", ConflictPolicy::Rename).unwrap();
        assert_eq!(f1, dir.path().join("v.mp4"));
        assert!(w1.is_dir());
        let (f2, _) =
            claim_work_dir(dir.path(), "v.mp4", ".prismpart", ConflictPolicy::Rename).unwrap();
        assert_eq!(f2, dir.path().join("v (1).mp4"));
        std::fs::write(dir.path().join("x.mp4"), b"1").unwrap();
        assert!(claim_work_dir(dir.path(), "x.mp4", ".prismpart", ConflictPolicy::Fail).is_err());
    }

    #[test]
    fn decodes_data_uri_aes_keys() {
        // 16 bytes 0x00..0x0f in base64: AAECAwQFBgcICQoLDA0ODw==
        let key = decode_data_uri("data:application/octet-stream;base64,AAECAwQFBgcICQoLDA0ODw==").unwrap();
        assert_eq!(key, (0u8..16).collect::<Vec<_>>());
        assert!(decode_data_uri("data:application/octet-stream;base64,!!!invalid!!!").is_err());
    }

    #[test]
    fn strips_fake_png_header_from_mpegts_segment() {
        let mut disguised = b"\x89PNG\r\n\x1a\nfake-png-header-bytes".to_vec();
        let mut ts = vec![0u8; 188 * 3];
        ts[0] = 0x47;
        ts[188] = 0x47;
        ts[376] = 0x47;
        disguised.extend_from_slice(&ts);
        let stripped = strip_disguised_image_prefix(disguised);
        assert_eq!(stripped.len(), ts.len());
        assert_eq!(stripped[0], 0x47);
        assert_eq!(stripped[188], 0x47);

        // Clean MPEG-TS passes through untouched.
        let untouched = strip_disguised_image_prefix(ts.clone());
        assert_eq!(untouched, ts);
    }

    #[test]
    fn dual_aes128_and_sample_aes_prefers_aes128() {
        let text = "#EXTM3U\n#EXT-X-VERSION:6\n#EXT-X-TARGETDURATION:2\n\
            #EXT-X-KEY:METHOD=AES-128,URI=\"data:application/octet-stream;base64,AAECAwQFBgcICQoLDA0ODw==\"\n\
            #EXT-X-KEY:METHOD=SAMPLE-AES,URI=\"skd://fairplay\",KEYFORMAT=\"com.apple.streamingkeydelivery\"\n\
            #EXTINF:2,\nseg0.ts\n#EXT-X-ENDLIST\n";
        let base = Url::parse("https://cdn.example.com/hls/media.m3u8").unwrap();
        let media = match m3u8_rs::parse_playlist_res(text.as_bytes()).unwrap() {
            m3u8_rs::Playlist::MediaPlaylist(m) => m,
            _ => panic!("expected media playlist"),
        };
        let track = hls::build_track("id".into(), TrackKind::Main, text, &media, &base).unwrap();
        assert_eq!(track.segments.len(), 1);
        assert!(track.segments[0].key.as_ref().unwrap().uri.as_str().starts_with("data:"));
    }

    #[test]
    fn dash_audio_only_and_webm_variants() {
        use crate::request::VariantSelection;
        let mpd_text = r#"<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT10S">
 <Period id="0">
  <AdaptationSet contentType="video" mimeType="video/webm" codecs="vp9">
   <Representation id="v1" bandwidth="800000" width="1280" height="720" frameRate="60/1">
    <BaseURL>video.webm</BaseURL>
   </Representation>
  </AdaptationSet>
  <AdaptationSet contentType="audio" mimeType="audio/webm" codecs="opus" lang="en">
   <Representation id="a1" bandwidth="128000">
    <BaseURL>audio.webm</BaseURL>
   </Representation>
  </AdaptationSet>
 </Period>
</MPD>"#;
        let url = Url::parse("https://cdn.example.com/stream.mpd").unwrap();
        let vars = dash::list_variants(mpd_text, &url).unwrap();
        assert_eq!(vars.len(), 1);
        assert_eq!(vars[0].fps, Some(60.0));
        assert_eq!(vars[0].duration, Some(10.0));
        assert!(vars[0].has_audio);
        assert_eq!(vars[0].audio_tracks.len(), 1);
        assert_eq!(vars[0].audio_tracks[0].lang.as_deref(), Some("en"));

        let parsed = dash_mpd_core::parse(mpd_text).unwrap();
        let full = dash::plan_from_mpd(&parsed, &url, VariantSelection::Best).unwrap();
        assert_eq!(full.tracks.len(), 2);
        assert_eq!(full.tracks[0].ext, "webm");
        assert_eq!(full.tracks[1].ext, "webm");

        let audio_only = dash::plan_from_mpd(&parsed, &url, VariantSelection::AudioOnly).unwrap();
        assert_eq!(audio_only.tracks.len(), 1);
        assert_eq!(audio_only.tracks[0].id, "a1");
        assert_eq!(audio_only.tracks[0].ext, "webm");
    }
}
