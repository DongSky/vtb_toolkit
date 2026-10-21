//! Session review (高能进度条) commands: load analysis artifacts from an
//! offline-processing output directory, export arbitrary clips.

use serde::Serialize;
use std::path::{Path, PathBuf};
use vtb_common::{Highlight, HighlightSignals};

#[derive(Serialize)]
pub struct ReviewData {
    /// signals.json content, when present.
    pub signals: Option<serde_json::Value>,
    /// highlights.json content, when present.
    pub highlights: Vec<Highlight>,
    /// Existing clip files.
    pub clips: Vec<String>,
    /// Recording file next to / referenced by the analysis (best effort).
    pub video: Option<String>,
}

fn read_json(path: &Path) -> Option<serde_json::Value> {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
}

/// Discover the source recording for an analysis dir: prefer flv/ts
/// originals in the parent (recorder layout) over remuxed mp4 duplicates.
/// Shared by review_load / edl_export / the editor-export commands.
pub(crate) fn discover_source_video(dir: &Path) -> Option<PathBuf> {
    if dir.join(vtb_pipeline::artifacts::MANIFEST).exists() {
        // An explicit but missing input must never silently switch to another recording.
        return vtb_pipeline::artifacts::AnalysisSource::read(dir)
            .map(|s| s.source_video)
            .filter(|p| p.is_file());
    }
    std::iter::once(dir)
        .chain(dir.parent())
        .find_map(|directory| {
            std::fs::read_dir(directory).ok().and_then(|rd| {
                let mut media: Vec<PathBuf> = rd
                    .flatten()
                    .map(|e| e.path())
                    .filter(|p| {
                        !p.file_name()
                            .is_some_and(|n| n.to_string_lossy().ends_with(".proxy.mp4"))
                            && p.metadata().is_ok_and(|m| m.is_file() && m.len() > 0)
                            && p.extension()
                                .and_then(|e| e.to_str())
                                .map(|e| {
                                    matches!(
                                        e.to_ascii_lowercase().as_str(),
                                        "flv" | "mp4" | "ts" | "mkv" | "webm" | "mov"
                                    )
                                })
                                .unwrap_or(false)
                    })
                    .collect();
                media.sort();
                media
                    .iter()
                    .find(|p| p.extension().map(|e| e != "mp4").unwrap_or(false))
                    .cloned()
                    .or_else(|| media.into_iter().next())
            })
        })
}

/// Load review artifacts from an offline output directory.
#[tauri::command]
pub async fn review_load(dir: String) -> Result<ReviewData, String> {
    let dir = PathBuf::from(dir);
    if !dir.is_dir() {
        return Err("目录不存在".into());
    }
    let signals = read_json(&dir.join("signals.json"));
    let highlights: Vec<Highlight> = read_json(&dir.join("highlights.json"))
        .and_then(|v| serde_json::from_value(v).ok())
        .unwrap_or_default();

    let mut clips = vec![];
    if let Ok(rd) = std::fs::read_dir(dir.join("clips")) {
        for e in rd.flatten() {
            let path = e.path();
            if path.is_file()
                && path.extension().is_some_and(|e| {
                    matches!(
                        e.to_string_lossy().to_ascii_lowercase().as_str(),
                        "mp4" | "mkv" | "flv" | "ts" | "webm" | "mov"
                    )
                })
            {
                clips.push(path.to_string_lossy().into_owned());
            }
        }
        clips.sort();
    }

    // Find a likely source video: parent dir media files (recorder layout
    // puts out/ next to rec.flv / parts).
    let video = discover_source_video(&dir).map(|p| {
        // WebView2 can play the recorder's remuxed MP4 directly.
        let mp4 = p.with_extension("mp4");
        let preview = if mp4.metadata().is_ok_and(|m| m.len() > 0) {
            mp4
        } else {
            p
        };
        preview.to_string_lossy().into_owned()
    });

    Ok(ReviewData {
        signals,
        highlights,
        clips,
        video,
    })
}

/// Cut an arbitrary [start_ms, end_ms] range out of a recording.
#[tauri::command]
pub async fn clip_export(
    input: String,
    output_dir: String,
    start_ms: u64,
    end_ms: u64,
    reencode: Option<bool>,
) -> Result<String, String> {
    if end_ms <= start_ms {
        return Err("结束时间必须大于开始时间".into());
    }
    let opts = vtb_highlight::clip::ClipOptions {
        input: PathBuf::from(&input),
        output_dir: PathBuf::from(&output_dir),
        reencode: reencode.unwrap_or(true),
        burn_subtitles: None,
    };
    let h = Highlight {
        start_ms,
        end_ms,
        score: 1.0,
        reason: "手动导出".into(),
        signals: HighlightSignals::default(),
        title: None,
    };
    let out = vtb_highlight::clip::cut_clip(Path::new("ffmpeg"), &opts, &h)
        .await
        .map_err(|e| e.to_string())?;
    Ok(out.to_string_lossy().into_owned())
}

/// Export the session's highlights as a CMX3600 EDL next to
/// `highlights.json`. Premiere/Resolve import it as a cuts-only timeline
/// of every 高能片段. Returns the EDL path.
#[tauri::command]
pub async fn edl_export(dir: String) -> Result<String, String> {
    let dir = PathBuf::from(dir);
    let highlights: Vec<Highlight> = std::fs::read_to_string(dir.join("highlights.json"))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default();
    if highlights.is_empty() {
        return Err("没有可导出的高能片段".into());
    }
    // Source file name: same discovery as review_load's video field.
    let source = discover_source_video(&dir)
        .and_then(|p| p.file_name().map(|n| n.to_string_lossy().into_owned()))
        .unwrap_or_else(|| "recording.flv".into());

    let title = dir
        .parent()
        .and_then(|p| p.file_name())
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "session".into());
    let edl = vtb_highlight::export::edl_from_highlights(
        &title,
        &source,
        &highlights,
        vtb_highlight::export::DEFAULT_FPS,
    );
    let out = dir.join("highlights.edl");
    std::fs::write(&out, edl).map_err(|e| e.to_string())?;
    Ok(out.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn manual_clip_defaults_to_exact_selection_between_keyframes() {
        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("long-gop.mp4");
        let status = tokio::process::Command::new("ffmpeg")
            .args([
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc2=size=160x90:rate=25:duration=6",
                "-c:v",
                "libx264",
                "-g",
                "250",
            ])
            .arg(&source)
            .status()
            .await
            .expect("ffmpeg is required for media regression tests");
        assert!(status.success());
        let clip = clip_export(
            source.to_string_lossy().into_owned(),
            root.path().join("clips").to_string_lossy().into_owned(),
            3000,
            5000,
            None,
        )
        .await
        .unwrap();
        let probe = tokio::process::Command::new("ffprobe")
            .args([
                "-v",
                "error",
                "-show_entries",
                "format=duration",
                "-of",
                "default=nw=1:nk=1",
            ])
            .arg(clip)
            .output()
            .await
            .unwrap();
        assert!(probe.status.success());
        let duration: f64 = String::from_utf8_lossy(&probe.stdout)
            .trim()
            .parse()
            .unwrap();
        assert!(
            (duration - 2.0).abs() < 0.1,
            "expected 2-second selection, got {duration}"
        );
    }

    #[tokio::test]
    async fn exact_input_wins_over_neighbor_and_proxy_and_missing_input_is_not_guessed() {
        let session = tempfile::tempdir().unwrap();
        let output = tempfile::tempdir().unwrap();
        let source = session.path().join("source.mp4");
        std::fs::write(&source, b"video").unwrap();
        std::fs::write(output.path().join("wrong.mp4"), b"other").unwrap();
        vtb_pipeline::artifacts::AnalysisSource::write(output.path(), &source).unwrap();
        assert_eq!(discover_source_video(output.path()), Some(source.clone()));
        std::fs::remove_file(source).unwrap();
        assert_eq!(discover_source_video(output.path()), None);
    }

    #[test]
    fn legacy_discovery_ignores_proxy() {
        let session = tempfile::tempdir().unwrap();
        std::fs::write(session.path().join("a.proxy.mp4"), b"proxy").unwrap();
        let original = session.path().join("z.MP4");
        std::fs::write(&original, b"video").unwrap();
        assert_eq!(discover_source_video(session.path()), Some(original));
    }

    #[tokio::test]
    async fn session_and_analysis_directories_preview_remuxed_video() {
        let session = tempfile::tempdir().unwrap();
        let output = session.path().join("out");
        std::fs::create_dir(&output).unwrap();
        let mkv = session.path().join("recording-p00_000.mkv");
        let mp4 = mkv.with_extension("mp4");
        std::fs::write(&mkv, b"original").unwrap();
        std::fs::write(&mp4, b"remux").unwrap();
        std::fs::write(session.path().join("recording-p00.mkv"), b"").unwrap();
        for dir in [session.path(), output.as_path()] {
            assert_eq!(discover_source_video(dir), Some(mkv.clone()));
            let data = review_load(dir.to_string_lossy().into_owned())
                .await
                .unwrap();
            assert_eq!(data.video, Some(mp4.to_string_lossy().into_owned()));
        }
    }
}
