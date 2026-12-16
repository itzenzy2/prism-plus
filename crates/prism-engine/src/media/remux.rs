//! ffmpeg invocation for remuxing/muxing media tracks into MP4.
//!
//! Supports three zero-copy-intermediate modes:
//! - [`LivePipeMuxer`]: streams single-track segments straight into `ffmpeg`'s `stdin` (`pipe:0`)
//!   while downloading, writing directly to the destination drive with ~1× disk space.
//! - [`mux_from_segments`]: streams on-disk segment files directly into `ffmpeg` over `stdin`
//!   (and a second OS pipe for dual-track streams), avoiding `track0.*`/`track1.*` copies.
//! - [`concat_mp4_parts`]: joins finalized MP4 parts from a paused/resumed live stream.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::error::EngineError;
use crate::media::seg_file;

/// Cap stderr captured from ffmpeg so noisy streams cannot grow memory unboundedly.
const MAX_STDERR_BYTES: usize = 64 * 1024;

/// Chunk size when streaming segment files into ffmpeg pipes.
const PIPE_BUF_SIZE: usize = 256 * 1024;

/// The ffmpeg executable to use.
pub(crate) fn ffmpeg_path(configured: Option<&Path>) -> PathBuf {
    configured
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("ffmpeg"))
}

fn command(ffmpeg: &Path) -> tokio::process::Command {
    let mut cmd = tokio::process::Command::new(ffmpeg);
    cmd.stdin(Stdio::null()).kill_on_drop(true);
    #[cfg(windows)]
    {
        // CREATE_NO_WINDOW: no console window flashing up from a GUI app.
        cmd.creation_flags(0x0800_0000);
    }
    cmd
}

/// Whether ffmpeg can be executed.
pub(crate) async fn available(ffmpeg: &Path) -> bool {
    command(ffmpeg)
        .arg("-version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .await
        .is_ok_and(|s| s.success())
}

/// Whether `ffmpeg`'s MP4 muxer knows `-movie_timescale` (ffmpeg 5.0 and newer). An older one
/// (Ubuntu 22.04 ships 4.4) stops at the unknown option, and writes 1000 by itself anyway.
/// The answer is kept per executable; a failed check isn't kept.
async fn knows_movie_timescale(ffmpeg: &Path) -> bool {
    use std::collections::HashMap;
    use std::sync::{LazyLock, Mutex};
    static KNOWN: LazyLock<Mutex<HashMap<PathBuf, bool>>> = LazyLock::new(Default::default);
    if let Some(known) = KNOWN.lock().ok().and_then(|k| k.get(ffmpeg).copied()) {
        return known;
    }
    let Ok(out) = command(ffmpeg)
        .args(["-hide_banner", "-h", "muxer=mp4"])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .await
    else {
        return false;
    };
    let known = [&out.stdout, &out.stderr]
        .iter()
        .any(|o| String::from_utf8_lossy(o).contains("-movie_timescale"));
    if let Ok(mut k) = KNOWN.lock() {
        k.insert(ffmpeg.to_path_buf(), known);
    }
    known
}

/// Explicit input demuxer flag when piping raw track bytes to ffmpeg.
///
/// MPEG-TS benefits from explicit `-f mpegts` (faster probe, resilient to leading junk).
/// Fragmented MP4 / AAC / MP3 auto-probe cleanly without `-f`.
fn pipe_input_format(ext: &str) -> Option<&'static str> {
    match ext {
        "ts" => Some("mpegts"),
        _ => None,
    }
}

/// Appends the shared mux output arguments (`-c copy`, optional `-movie_timescale 1000`,
/// optional `-movflags +faststart`, `-f <format>`, `<out>`).
fn push_output_args(a: &mut Vec<OsString>, out: &Path, timescale: bool, faststart: bool) {
    a.extend(["-c", "copy"].map(OsString::from));
    let ext = out
        .extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    let format = match ext.as_str() {
        "webm" => "webm",
        "mkv" => "matroska",
        "m4a" => "ipod",
        "aac" => "adts",
        "mp3" => "mp3",
        "opus" | "ogg" => "ogg",
        _ => "mp4",
    };
    let is_mp4_family = matches!(format, "mp4" | "ipod");
    if timescale && is_mp4_family {
        // ffmpeg 9.1's automatic movie timescale breaks the audio of long files on Apple's
        // players (64-bit edit lists, #241).
        a.extend(["-movie_timescale", "1000"].map(OsString::from));
    }
    if faststart && is_mp4_family {
        a.extend(["-movflags", "+faststart"].map(OsString::from));
    }
    a.extend(["-f", format].map(OsString::from));
    a.push(out.into());
}

/// Arguments for piping one or two tracks into ffmpeg (`pipe:0`, plus optional second pipe).
fn pipe_mux_args(
    inputs: &[(&str, OsString)],
    out: &Path,
    timescale: bool,
    faststart: bool,
) -> Vec<OsString> {
    let mut a: Vec<OsString> = ["-hide_banner", "-loglevel", "error", "-y"]
        .map(OsString::from)
        .into();
    for (ext, src) in inputs {
        if let Some(fmt) = pipe_input_format(ext) {
            a.extend(["-f".into(), OsString::from(fmt)]);
        }
        a.extend(["-i".into(), src.clone()]);
    }
    let audio_from = if inputs.len() == 1 { "0:a?" } else { "1:a?" };
    a.extend(["-map", "0:v?", "-map", audio_from].map(OsString::from));
    push_output_args(&mut a, out, timescale, faststart);
    a
}

/// Arguments for concatenating finalized MP4 parts via ffmpeg's `concat` demuxer.
fn concat_parts_args(
    list_file: &Path,
    out: &Path,
    timescale: bool,
    faststart: bool,
) -> Vec<OsString> {
    let mut a: Vec<OsString> = [
        "-hide_banner",
        "-loglevel",
        "error",
        "-nostdin",
        "-y",
        "-progress",
        "pipe:1",
        "-f",
        "concat",
        "-safe",
        "0",
    ]
    .map(OsString::from)
    .into();
    a.extend(["-i".into(), list_file.into()]);
    a.extend(["-map", "0:v?", "-map", "0:a?"].map(OsString::from));
    push_output_args(&mut a, out, timescale, faststart);
    a
}

fn format_stderr_tail(stderr: &str) -> String {
    stderr
        .lines()
        .rev()
        .take(5)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect::<Vec<_>>()
        .join(" | ")
}

fn spawn_stderr_drain(stderr: Option<tokio::process::ChildStderr>) -> JoinHandle<String> {
    tokio::spawn(async move {
        let Some(mut err) = stderr else {
            return String::new();
        };
        let mut buf = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            match err.read(&mut chunk).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if buf.len() < MAX_STDERR_BYTES {
                        let take = (MAX_STDERR_BYTES - buf.len()).min(n);
                        buf.extend_from_slice(&chunk[..take]);
                    }
                }
            }
        }
        String::from_utf8_lossy(&buf).into_owned()
    })
}

/// A live `ffmpeg` process consuming a single track from `stdin` (`pipe:0`) and writing directly
/// to an `.mp4` file on disk.
pub(crate) struct LivePipeMuxer {
    child: Child,
    stdin: Option<ChildStdin>,
    stderr: JoinHandle<String>,
    out: PathBuf,
}

impl LivePipeMuxer {
    /// Spawns `ffmpeg` ready to receive raw bytes for a single track of `input_ext`.
    pub(crate) async fn spawn(
        ffmpeg: &Path,
        input_ext: &str,
        out: &Path,
        faststart: bool,
    ) -> Result<Self, EngineError> {
        let timescale = knows_movie_timescale(ffmpeg).await;
        let args = pipe_mux_args(&[(input_ext, OsString::from("pipe:0"))], out, timescale, faststart);
        let mut cmd = command(ffmpeg);
        cmd.args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
        let mut child = cmd.spawn().map_err(|e| EngineError::Remux {
            message: format!("cannot run {}: {e}", ffmpeg.display()),
        })?;
        let stdin = child.stdin.take();
        let stderr = spawn_stderr_drain(child.stderr.take());
        Ok(Self {
            child,
            stdin,
            stderr,
            out: out.to_path_buf(),
        })
    }

    /// Writes a segment's bytes into `ffmpeg`'s stdin. If the pipe breaks, waits for `ffmpeg`
    /// to exit so its stderr message is surfaced.
    pub(crate) async fn write_all(&mut self, data: &[u8]) -> Result<(), EngineError> {
        let Some(stdin) = self.stdin.as_mut() else {
            return Err(EngineError::Remux {
                message: "ffmpeg input pipe already closed".into(),
            });
        };
        if let Err(io_err) = stdin.write_all(data).await {
            self.stdin = None;
            let status = self.child.wait().await.ok();
            let err_text = (&mut self.stderr).await.unwrap_or_default();
            let tail = format_stderr_tail(&err_text);
            let _ = std::fs::remove_file(&self.out);
            let msg = if !tail.is_empty() {
                match status {
                    Some(s) => format!("exit {s}: {tail}"),
                    None => tail,
                }
            } else {
                format!("ffmpeg stdin write failed: {io_err}")
            };
            return Err(EngineError::Remux { message: msg });
        }
        Ok(())
    }

    /// Closes stdin (sending EOF) and waits for `ffmpeg` to finalize the MP4 output.
    pub(crate) async fn finish(mut self) -> Result<(), EngineError> {
        if let Some(mut stdin) = self.stdin.take() {
            let _ = stdin.flush().await;
            drop(stdin);
        }
        let status = self.child.wait().await.map_err(|e| EngineError::Remux {
            message: format!("ffmpeg wait failed: {e}"),
        })?;
        let err_text = self.stderr.await.unwrap_or_default();
        if !status.success() {
            let _ = std::fs::remove_file(&self.out);
            return Err(EngineError::Remux {
                message: format!("exit {status}: {}", format_stderr_tail(&err_text)),
            });
        }
        Ok(())
    }

    /// Kills `ffmpeg` and removes the incomplete output file.
    pub(crate) fn abort(mut self) {
        self.stdin = None;
        let _ = self.child.start_kill();
        self.stderr.abort();
        let _ = std::fs::remove_file(&self.out);
    }
}

/// Streams `seg-{slice.start..slice.start+slice.count}.bin` into `writer`, updating `fed` and
/// invoking `on_progress`.
async fn feed_segment_range<W, F>(
    work_dir: &Path,
    slice: TrackSlice,
    writer: &mut W,
    fed: &AtomicU64,
    total_bytes: u64,
    on_progress: &F,
    stop: &CancellationToken,
) -> std::io::Result<()>
where
    W: AsyncWrite + Unpin,
    F: Fn(u64, u64),
{
    let mut buf = vec![0u8; PIPE_BUF_SIZE];
    for g in slice.start..slice.start + slice.count {
        if stop.is_cancelled() {
            return Ok(());
        }
        let mut f = tokio::fs::File::open(seg_file(work_dir, g)).await?;
        loop {
            let n = f.read(&mut buf).await?;
            if n == 0 {
                break;
            }
            if stop.is_cancelled() {
                return Ok(());
            }
            writer.write_all(&buf[..n]).await?;
            let done = fed.fetch_add(n as u64, Ordering::Relaxed) + n as u64;
            on_progress(done, total_bytes);
        }
    }
    writer.flush().await?;
    Ok(())
}

/// Describes one track's slice of global segment indices for [`mux_from_segments`].
#[derive(Debug, Clone, Copy)]
pub(crate) struct TrackSlice {
    pub start: usize,
    pub count: usize,
    pub ext: &'static str,
}

/// Muxes 1 or 2 tracks directly from `work_dir/seg-NNNNNN.bin` into `out` without writing
/// intermediate `track0.*`/`track1.*` files.
pub(crate) async fn mux_from_segments<F>(
    ffmpeg: &Path,
    tracks: &[TrackSlice],
    work_dir: &Path,
    out: &Path,
    faststart: bool,
    on_progress: F,
) -> Result<(), EngineError>
where
    F: Fn(u64, u64) + Send + Sync + 'static,
{
    let total_segs: usize = tracks.iter().map(|t| t.count).sum();
    let wd_for_meta = work_dir.to_path_buf();
    let total_bytes: u64 = tokio::task::spawn_blocking(move || {
        (0..total_segs)
            .filter_map(|g| std::fs::metadata(seg_file(&wd_for_meta, g)).ok())
            .map(|m| m.len())
            .sum()
    })
    .await
    .map_err(EngineError::internal)?;

    let on_progress = Arc::new(on_progress);
    let fed = Arc::new(AtomicU64::new(0));

    match tracks {
        [t0] => {
            let mut muxer = LivePipeMuxer::spawn(ffmpeg, t0.ext, out, faststart).await?;
            let mut buf = vec![0u8; PIPE_BUF_SIZE];
            for g in t0.start..t0.start + t0.count {
                let mut f = tokio::fs::File::open(seg_file(work_dir, g))
                    .await
                    .map_err(|e| EngineError::from_io(&e, 0))?;
                loop {
                    let n = f
                        .read(&mut buf)
                        .await
                        .map_err(|e| EngineError::from_io(&e, 0))?;
                    if n == 0 {
                        break;
                    }
                    muxer.write_all(&buf[..n]).await?;
                    let done = fed.fetch_add(n as u64, Ordering::Relaxed) + n as u64;
                    on_progress(done, total_bytes);
                }
            }
            muxer.finish().await
        }
        [t0, t1] => {
            mux_two_tracks_piped(
                ffmpeg,
                *t0,
                *t1,
                work_dir,
                out,
                faststart,
                fed,
                total_bytes,
                on_progress,
            )
            .await
        }
        _ => Err(EngineError::Unsupported {
            message: format!("cannot mux {} tracks", tracks.len()),
        }),
    }
}

#[cfg(windows)]
#[allow(clippy::too_many_arguments)]
async fn mux_two_tracks_piped<F>(
    ffmpeg: &Path,
    t0: TrackSlice,
    t1: TrackSlice,
    work_dir: &Path,
    out: &Path,
    faststart: bool,
    fed: Arc<AtomicU64>,
    total_bytes: u64,
    on_progress: Arc<F>,
) -> Result<(), EngineError>
where
    F: Fn(u64, u64) + Send + Sync + 'static,
{
    use tokio::net::windows::named_pipe::{PipeMode, ServerOptions};

    let pipe_name = format!(r"\\.\pipe\prism-remux-{}", uuid::Uuid::new_v4().simple());
    let pipe = ServerOptions::new()
        .first_pipe_instance(true)
        .access_inbound(false)
        .access_outbound(true)
        .pipe_mode(PipeMode::Byte)
        .out_buffer_size(PIPE_BUF_SIZE as u32)
        .create(&pipe_name)
        .map_err(|e| EngineError::from_io(&e, 0))?;

    let timescale = knows_movie_timescale(ffmpeg).await;
    let args = pipe_mux_args(
        &[
            (t0.ext, OsString::from("pipe:0")),
            (t1.ext, OsString::from(&pipe_name)),
        ],
        out,
        timescale,
        faststart,
    );
    let mut cmd = command(ffmpeg);
    cmd.args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| EngineError::Remux {
        message: format!("cannot run {}: {e}", ffmpeg.display()),
    })?;
    let mut stdin = child.stdin.take().ok_or_else(|| EngineError::Remux {
        message: "ffmpeg stdin unavailable".into(),
    })?;
    let stderr_task = spawn_stderr_drain(child.stderr.take());

    let stop = CancellationToken::new();

    // Ensure background feeder tasks stop if this future is cancelled mid-mux.
    struct AbortGuard {
        stop: CancellationToken,
        out: PathBuf,
        armed: bool,
    }
    impl Drop for AbortGuard {
        fn drop(&mut self) {
            self.stop.cancel();
            if self.armed {
                let _ = std::fs::remove_file(&self.out);
            }
        }
    }
    let mut guard = AbortGuard {
        stop: stop.clone(),
        out: out.to_path_buf(),
        armed: true,
    };

    let wd0 = work_dir.to_path_buf();
    let fed0 = Arc::clone(&fed);
    let cb0 = Arc::clone(&on_progress);
    let stop0 = stop.clone();
    let task0 = tokio::spawn(async move {
        let r = feed_segment_range(
            &wd0,
            t0,
            &mut stdin,
            &fed0,
            total_bytes,
            &*cb0,
            &stop0,
        )
        .await;
        drop(stdin);
        r
    });

    let wd1 = work_dir.to_path_buf();
    let fed1 = Arc::clone(&fed);
    let cb1 = Arc::clone(&on_progress);
    let stop1 = stop.clone();
    let task1 = tokio::spawn(async move {
        let mut pipe = pipe;
        tokio::select! {
            r = pipe.connect() => r?,
            _ = stop1.cancelled() => return Ok(()),
        }
        let r = feed_segment_range(
            &wd1,
            t1,
            &mut pipe,
            &fed1,
            total_bytes,
            &*cb1,
            &stop1,
        )
        .await;
        drop(pipe);
        r
    });

    let status = child.wait().await.map_err(|e| EngineError::Remux {
        message: format!("ffmpeg wait failed: {e}"),
    })?;
    stop.cancel();
    let r0 = task0.await.map_err(EngineError::internal)?;
    let r1 = task1.await.map_err(EngineError::internal)?;
    let err_text = stderr_task.await.unwrap_or_default();

    if !status.success() {
        return Err(EngineError::Remux {
            message: format!("exit {status}: {}", format_stderr_tail(&err_text)),
        });
    }
    r0.map_err(|e| EngineError::from_io(&e, 0))?;
    r1.map_err(|e| EngineError::from_io(&e, 0))?;
    guard.armed = false;
    Ok(())
}

#[cfg(not(windows))]
#[allow(clippy::too_many_arguments)]
async fn mux_two_tracks_piped<F>(
    ffmpeg: &Path,
    t0: TrackSlice,
    t1: TrackSlice,
    work_dir: &Path,
    out: &Path,
    faststart: bool,
    fed: Arc<AtomicU64>,
    total_bytes: u64,
    on_progress: Arc<F>,
) -> Result<(), EngineError>
where
    F: Fn(u64, u64) + Send + Sync + 'static,
{
    let fifo_path = work_dir.join(format!("track1-{}.fifo", uuid::Uuid::new_v4().simple()));
    let mkfifo_ok = tokio::process::Command::new("mkfifo")
        .arg(&fifo_path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .await
        .is_ok_and(|s| s.success());
    if !mkfifo_ok {
        return Err(EngineError::Remux {
            message: format!("cannot create FIFO {}", fifo_path.display()),
        });
    }

    let timescale = knows_movie_timescale(ffmpeg).await;
    let args = pipe_mux_args(
        &[
            (t0.ext, OsString::from("pipe:0")),
            (t1.ext, fifo_path.as_os_str().to_os_string()),
        ],
        out,
        timescale,
        faststart,
    );
    let mut cmd = command(ffmpeg);
    cmd.args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| {
        let _ = std::fs::remove_file(&fifo_path);
        EngineError::Remux {
            message: format!("cannot run {}: {e}", ffmpeg.display()),
        }
    })?;
    let mut stdin = child.stdin.take().ok_or_else(|| EngineError::Remux {
        message: "ffmpeg stdin unavailable".into(),
    })?;
    let stderr_task = spawn_stderr_drain(child.stderr.take());

    let stop = CancellationToken::new();

    struct FifoGuard {
        stop: CancellationToken,
        fifo: PathBuf,
        out: PathBuf,
        armed: bool,
    }
    impl Drop for FifoGuard {
        fn drop(&mut self) {
            self.stop.cancel();
            let _ = std::fs::remove_file(&self.fifo);
            if self.armed {
                let _ = std::fs::remove_file(&self.out);
            }
        }
    }
    let mut guard = FifoGuard {
        stop: stop.clone(),
        fifo: fifo_path.clone(),
        out: out.to_path_buf(),
        armed: true,
    };

    let wd0 = work_dir.to_path_buf();
    let fed0 = Arc::clone(&fed);
    let cb0 = Arc::clone(&on_progress);
    let stop0 = stop.clone();
    let task0 = tokio::spawn(async move {
        let r = feed_segment_range(
            &wd0,
            t0,
            &mut stdin,
            &fed0,
            total_bytes,
            &*cb0,
            &stop0,
        )
        .await;
        drop(stdin);
        r
    });

    let wd1 = work_dir.to_path_buf();
    let fed1 = Arc::clone(&fed);
    let cb1 = Arc::clone(&on_progress);
    let stop1 = stop.clone();
    let fifo_for_task = fifo_path.clone();
    let task1 = tokio::spawn(async move {
        let mut open_opts = tokio::fs::OpenOptions::new();
        open_opts.write(true);
        let mut f = tokio::select! {
            r = open_opts.open(&fifo_for_task) => r?,
            _ = stop1.cancelled() => return Ok(()),
        };
        let r = feed_segment_range(
            &wd1,
            t1,
            &mut f,
            &fed1,
            total_bytes,
            &*cb1,
            &stop1,
        )
        .await;
        drop(f);
        r
    });

    let status = child.wait().await.map_err(|e| EngineError::Remux {
        message: format!("ffmpeg wait failed: {e}"),
    })?;
    stop.cancel();
    let r0 = task0.await.map_err(EngineError::internal)?;
    let r1 = task1.await.map_err(EngineError::internal)?;
    let err_text = stderr_task.await.unwrap_or_default();

    if !status.success() {
        return Err(EngineError::Remux {
            message: format!("exit {status}: {}", format_stderr_tail(&err_text)),
        });
    }
    r0.map_err(|e| EngineError::from_io(&e, 0))?;
    r1.map_err(|e| EngineError::from_io(&e, 0))?;
    guard.armed = false;
    Ok(())
}

/// Joins finalized MP4 parts from a paused/resumed live stream into `out`, reporting byte progress
/// from ffmpeg's `-progress pipe:1`.
pub(crate) async fn concat_mp4_parts<F>(
    ffmpeg: &Path,
    parts: &[PathBuf],
    work_dir: &Path,
    out: &Path,
    faststart: bool,
    on_progress: F,
) -> Result<(), EngineError>
where
    F: Fn(u64, u64) + Send + Sync + 'static,
{
    let list_path = work_dir.join("parts.txt");
    let mut list_content = String::new();
    let mut total_bytes = 0u64;
    for p in parts {
        total_bytes += std::fs::metadata(p).map(|m| m.len()).unwrap_or(0);
        let name = p
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        let escaped = name.replace('\'', r"'\''");
        list_content.push_str(&format!("file '{escaped}'\n"));
    }
    tokio::fs::write(&list_path, list_content)
        .await
        .map_err(|e| EngineError::from_io(&e, 0))?;

    let timescale = knows_movie_timescale(ffmpeg).await;
    let args = concat_parts_args(&list_path, out, timescale, faststart);
    let mut cmd = command(ffmpeg);
    cmd.args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| EngineError::Remux {
        message: format!("cannot run {}: {e}", ffmpeg.display()),
    })?;
    let stdout = child.stdout.take();
    let stderr_task = spawn_stderr_drain(child.stderr.take());

    if let Some(stdout) = stdout {
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if let Some(v) = line.trim().strip_prefix("total_size=")
                && let Ok(bytes) = v.trim().parse::<u64>()
            {
                on_progress(bytes, total_bytes);
            }
        }
    }

    let status = child.wait().await.map_err(|e| EngineError::Remux {
        message: format!("ffmpeg wait failed: {e}"),
    })?;
    let err_text = stderr_task.await.unwrap_or_default();
    if !status.success() {
        let _ = std::fs::remove_file(out);
        return Err(EngineError::Remux {
            message: format!("exit {status}: {}", format_stderr_tail(&err_text)),
        });
    }
    if total_bytes > 0 {
        on_progress(total_bytes, total_bytes);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pipe_mux_args_pin_timescale_and_gate_faststart() {
        // Default: fast single-pass (no +faststart), pinned movie_timescale for Apple players (#241).
        let a = pipe_mux_args(
            &[
                ("mp4", OsString::from("pipe:0")),
                ("m4a", OsString::from(r"\\.\pipe\prism-test")),
            ],
            Path::new("o.mp4"),
            true,
            false,
        );
        let a: Vec<&str> = a.iter().map(|s| s.to_str().unwrap()).collect();
        assert_eq!(
            &a[a.len() - 7..],
            [
                "-c",
                "copy",
                "-movie_timescale",
                "1000",
                "-f",
                "mp4",
                "o.mp4"
            ]
        );
        assert!(!a.contains(&"+faststart"));
        assert_eq!(&a[4..8], ["-i", "pipe:0", "-i", r"\\.\pipe\prism-test"]);

        // Opt-in faststart adds -movflags +faststart.
        let b = pipe_mux_args(
            &[("ts", OsString::from("pipe:0"))],
            Path::new("o.mp4"),
            true,
            true,
        );
        let b: Vec<&str> = b.iter().map(|s| s.to_str().unwrap()).collect();
        assert!(b.contains(&"-f") && b.contains(&"mpegts"));
        assert!(b.contains(&"+faststart"));
        assert!(b.contains(&"-movie_timescale"));

        // ffmpeg 4.4 doesn't know -movie_timescale and writes 1000 anyway.
        let c = pipe_mux_args(
            &[("mp4", OsString::from("pipe:0"))],
            Path::new("o.mp4"),
            false,
            false,
        );
        assert!(!c.iter().any(|s| s == "-movie_timescale"));
        assert!(!c.iter().any(|s| s == "+faststart"));
    }
}
