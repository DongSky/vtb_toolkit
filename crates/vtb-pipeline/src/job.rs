//! Offline job orchestration: recording file → transcript → translation →
//! subtitles → highlights → clips, with per-stage progress reporting.

use crate::ai_clips::{
    analyze_transcript, fuse_candidates, visual_moments_to_highlights, visual_timestamps,
    AiClipConfig,
};
use crate::danmaku_log;
use crate::danmaku_xml;
use crate::energy::rms_series;
use crate::error::{PipelineError, Result};
use crate::markers;
use crate::subtitle;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::mpsc;
use vtb_asr::engine::AsrEngine;
use vtb_asr::streaming::{transcribe_buffer, StreamingConfig};
use vtb_common::{Highlight, TranscriptSegment, TranslatedSegment};
use vtb_highlight::fusion::{detect_highlights, FusionConfig, SignalSet};
use vtb_highlight::signals::{audio_energy_scores, danmaku_density, gift_value, keyword_score};
use vtb_translate::{translate_batch, BatchConfig, LlmBackend, StreamerProfile, TranslateConfig};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Stage {
    ExtractAudio,
    Transcribe,
    Translate,
    ExportSubtitles,
    DetectHighlights,
    AnalyzeSemantic,
    AnalyzeVisual,
    CutClips,
    Done,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JobProgress {
    pub stage: Stage,
    /// 0.0..=1.0 within the stage where known.
    pub fraction: Option<f64>,
    pub message: String,
}

#[derive(Clone)]
pub struct JobConfig {
    /// Input video/recording.
    pub input: PathBuf,
    /// Output directory (subtitles, clips, transcript JSON).
    pub output_dir: PathBuf,
    /// Optional danmaku JSONL recorded during the stream.
    pub danmaku_log: Option<PathBuf>,
    /// Session start (needed to align danmaku offsets); defaults to file
    /// mtime minus duration heuristics — better supplied by the recorder.
    pub session_start: Option<DateTime<Utc>>,
    /// Translate transcripts?
    pub translate: bool,
    /// Detect highlights and cut clips?
    pub highlights: bool,
    pub target_lang: String,
    pub ffmpeg: PathBuf,
    pub fusion: FusionConfig,
    pub streaming: StreamingConfig,
    /// Burn bilingual subtitles into exported clips (re-encode).
    pub burn_subtitles: bool,
    /// Highlight analysis window size in ms.
    pub window_ms: u64,
    /// 歌切: detect sustained music/song segments and cut them separately.
    pub song_clips: bool,
    /// Discover clip candidates from timestamped ASR text.
    pub semantic_highlights: bool,
    /// Discover clip candidates by scanning timestamped video frames.
    pub visual_highlights: bool,
    pub ai_clips: AiClipConfig,
}

impl JobConfig {
    pub fn new(input: impl Into<PathBuf>, output_dir: impl Into<PathBuf>) -> Self {
        Self {
            input: input.into(),
            output_dir: output_dir.into(),
            danmaku_log: None,
            session_start: None,
            translate: false,
            highlights: true,
            target_lang: "zh".into(),
            ffmpeg: PathBuf::from("ffmpeg"),
            fusion: FusionConfig::default(),
            streaming: StreamingConfig::default(),
            burn_subtitles: false,
            window_ms: 10_000,
            song_clips: false,
            semantic_highlights: false,
            visual_highlights: false,
            ai_clips: AiClipConfig::default(),
        }
    }
}

/// Results of a completed job.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct JobOutput {
    pub transcript: Vec<TranscriptSegment>,
    pub translations: Vec<TranslatedSegment>,
    pub highlights: Vec<Highlight>,
    pub subtitle_files: Vec<PathBuf>,
    pub clip_files: Vec<PathBuf>,
    /// Bilibili-compatible danmaku XML, when a danmaku log was provided.
    #[serde(default)]
    pub danmaku_xml: Option<PathBuf>,
    /// Per-window signal curves (高能进度条 data).
    #[serde(default)]
    pub signals_json: Option<PathBuf>,
    /// Normalized candidates produced by transcript semantic analysis.
    #[serde(default)]
    pub semantic_candidates_json: Option<PathBuf>,
    /// Normalized candidates produced by global frame analysis.
    #[serde(default)]
    pub visual_candidates_json: Option<PathBuf>,
    /// Timestamp list (打点+高能, B站评论格式), when a marker log existed.
    #[serde(default)]
    pub timestamps_txt: Option<PathBuf>,
    /// 歌切 detected song segments.
    #[serde(default)]
    pub songs: Vec<vtb_highlight::music::MusicSegment>,
    #[serde(default)]
    pub song_files: Vec<PathBuf>,
    /// LLM usage of the translation stage, when translation ran.
    #[serde(default)]
    pub translate_usage: Option<vtb_translate::UsageStats>,
}

pub struct OfflineJob {
    config: JobConfig,
    asr: Arc<dyn AsrEngine>,
    translator: Option<Arc<dyn LlmBackend>>,
    semantic_backend: Option<Arc<dyn LlmBackend>>,
    judge: Option<Arc<dyn vtb_highlight::multimodal::MultimodalJudge>>,
    visual_analyzer: Option<Arc<dyn vtb_highlight::multimodal::VisualMomentAnalyzer>>,
    profile: StreamerProfile,
    progress: Option<mpsc::Sender<JobProgress>>,
}

/// Transcript text overlapping `[start_ms, end_ms]`, newline-joined and
/// capped for prompt size.
fn excerpt(transcript: &[TranscriptSegment], start_ms: u64, end_ms: u64) -> String {
    let mut out = String::new();
    for seg in transcript {
        if seg.end_ms >= start_ms && seg.start_ms <= end_ms {
            out.push_str(&seg.text);
            out.push('\n');
            if out.len() > 2000 {
                break;
            }
        }
    }
    out
}

impl OfflineJob {
    pub fn new(config: JobConfig, asr: Arc<dyn AsrEngine>) -> Self {
        Self {
            config,
            asr,
            translator: None,
            semantic_backend: None,
            judge: None,
            visual_analyzer: None,
            profile: StreamerProfile::default(),
            progress: None,
        }
    }

    /// Attach a multimodal judge for highlight rescoring + titling.
    pub fn with_judge(
        mut self,
        judge: Arc<dyn vtb_highlight::multimodal::MultimodalJudge>,
    ) -> Self {
        self.judge = Some(judge);
        self
    }

    pub fn with_semantic_backend(mut self, backend: Arc<dyn LlmBackend>) -> Self {
        self.semantic_backend = Some(backend);
        self
    }

    pub fn with_visual_analyzer(
        mut self,
        analyzer: Arc<dyn vtb_highlight::multimodal::VisualMomentAnalyzer>,
    ) -> Self {
        self.visual_analyzer = Some(analyzer);
        self
    }

    pub fn with_translator(
        mut self,
        backend: Arc<dyn LlmBackend>,
        profile: StreamerProfile,
    ) -> Self {
        self.translator = Some(backend);
        self.profile = profile;
        self
    }

    pub fn with_progress(mut self, tx: mpsc::Sender<JobProgress>) -> Self {
        self.progress = Some(tx);
        self
    }

    async fn report(&self, stage: Stage, fraction: Option<f64>, message: impl Into<String>) {
        if let Some(tx) = &self.progress {
            let _ = tx
                .send(JobProgress {
                    stage,
                    fraction,
                    message: message.into(),
                })
                .await;
        }
    }

    /// Run the job to completion, consuming it. Consuming `self` guarantees
    /// the progress sender is dropped when the job ends, so a receiver loop
    /// `while let Some(p) = rx.recv().await` terminates instead of
    /// deadlocking (regression found in live testing).
    pub async fn run(self) -> Result<JobOutput> {
        std::fs::create_dir_all(&self.config.output_dir)?;
        let mut out = JobOutput::default();

        // 1. Extract audio.
        self.report(Stage::ExtractAudio, None, "提取音频").await;
        let pcm =
            vtb_asr::audio::extract_audio_ffmpeg(&self.config.ffmpeg, &self.config.input).await?;
        let total_ms = (pcm.len() as u64 * 1000) / vtb_asr::SAMPLE_RATE as u64;
        crate::artifacts::AnalysisSource::write(&self.config.output_dir, &self.config.input)?;

        // 2. Transcribe.
        self.report(Stage::Transcribe, None, "语音识别").await;
        out.transcript =
            transcribe_buffer(self.asr.clone(), &pcm, self.config.streaming.clone()).await;
        let transcript_json = self.config.output_dir.join("transcript.json");
        std::fs::write(
            &transcript_json,
            serde_json::to_string_pretty(&out.transcript)?,
        )?;

        // 3. Translate (optional): bounded-concurrency batch with retries.
        if self.config.translate {
            let backend = self.translator.clone().ok_or_else(|| {
                PipelineError::Config("translate=true but no LLM backend set".into())
            })?;
            let cfg = TranslateConfig {
                target_lang: self.config.target_lang.clone(),
                ..Default::default()
            };
            self.report(Stage::Translate, Some(0.0), "翻译").await;
            // Forward batch (done, total) progress into the job channel.
            let (batch_tx, mut batch_rx) = mpsc::channel::<(usize, usize)>(32);
            let progress = self.progress.clone();
            let forward = tokio::spawn(async move {
                while let Some((done, total)) = batch_rx.recv().await {
                    if let Some(tx) = &progress {
                        let _ = tx
                            .send(JobProgress {
                                stage: Stage::Translate,
                                fraction: Some(done as f64 / total.max(1) as f64),
                                message: format!("翻译 {done}/{total}"),
                            })
                            .await;
                    }
                }
            });
            let (translations, usage) = translate_batch(
                backend,
                &self.profile,
                &cfg,
                &BatchConfig::default(),
                &out.transcript,
                Some(batch_tx),
            )
            .await;
            let _ = forward.await;
            out.translations = translations;
            out.translate_usage = Some(usage);
        }

        // 4. Subtitles.
        self.report(Stage::ExportSubtitles, None, "导出字幕").await;
        let srt = self.config.output_dir.join("subtitles.srt");
        std::fs::write(&srt, subtitle::to_srt(&out.transcript))?;
        out.subtitle_files.push(srt);
        if !out.translations.is_empty() {
            let bi_srt = self.config.output_dir.join("subtitles.bilingual.srt");
            std::fs::write(&bi_srt, subtitle::to_srt_bilingual(&out.translations))?;
            out.subtitle_files.push(bi_srt);
            let ass = self.config.output_dir.join("subtitles.bilingual.ass");
            std::fs::write(&ass, subtitle::to_ass_bilingual(&out.translations))?;
            out.subtitle_files.push(ass);
        }

        // 5. Highlights.
        if self.config.highlights {
            self.report(Stage::DetectHighlights, None, "检测高能片段")
                .await;
            let window_ms = self.config.window_ms.max(1000);
            let audio = audio_energy_scores(&rms_series(&pcm, 1000), window_ms, total_ms);

            let mut signals = SignalSet {
                audio: Some(audio),
                ..Default::default()
            };

            // Danmaku signals when a log + session start are available.
            let entries;
            if let (Some(log), Some(start)) = (&self.config.danmaku_log, self.config.session_start)
            {
                entries = danmaku_log::read_log(log)?;
                // Export a Bilibili-compatible XML alongside the analysis.
                let xml_path = self.config.output_dir.join("danmaku.xml");
                danmaku_xml::write_xml(&entries, start, &xml_path)?;
                out.danmaku_xml = Some(xml_path);
                let offsets = danmaku_log::to_offsets(&entries, start);
                signals.density = Some(danmaku_density(&offsets, window_ms, total_ms));
                signals.keyword = Some(keyword_score(&offsets, window_ms, total_ms));
                signals.gift = Some(gift_value(&offsets, window_ms, total_ms));
            }

            out.highlights = detect_highlights(&signals, &self.config.fusion, total_ms);

            // 打点 (markers): manual points are a strong prior — boost
            // covered highlights, promote uncovered ones to candidates
            // (before the judge so promoted candidates get AI titles too).
            // The marker log lives next to the danmaku log in the session
            // directory the recorder produced.
            let mut marker_offsets = Vec::new();
            if let (Some(log), Some(start)) = (&self.config.danmaku_log, self.config.session_start)
            {
                if let Some(session_dir) = log.parent() {
                    match markers::read_markers(session_dir) {
                        Ok(ms) if !ms.is_empty() => {
                            marker_offsets = markers::to_offsets(&ms, start);
                            markers::merge_marker_highlights(
                                &mut out.highlights,
                                &marker_offsets,
                                15_000,
                                15_000,
                                total_ms,
                            );
                        }
                        Ok(_) => {}
                        Err(e) => tracing::warn!("marker log read failed: {e}"),
                    }
                }
            }

            // Audience-independent discovery. These candidates are separate
            // evidence sources rather than extra coefficients in the chat
            // z-score, so a quiet room can still produce useful rough cuts.
            let mut ai_candidates = Vec::new();
            if self.config.semantic_highlights {
                let backend = self.semantic_backend.as_deref().ok_or_else(|| {
                    PipelineError::Config(
                        "semantic_highlights=true but no LLM backend is configured".into(),
                    )
                })?;
                self.report(Stage::AnalyzeSemantic, None, "分析转录语义高光")
                    .await;
                let semantic =
                    analyze_transcript(backend, &out.transcript, total_ms, &self.config.ai_clips)
                        .await;
                let path = self.config.output_dir.join("semantic_candidates.json");
                std::fs::write(&path, serde_json::to_string_pretty(&semantic)?)?;
                out.semantic_candidates_json = Some(path);
                ai_candidates.extend(semantic);
            }

            if self.config.visual_highlights {
                let analyzer = self.visual_analyzer.as_deref().ok_or_else(|| {
                    PipelineError::Config(
                        "visual_highlights=true but no vision backend is configured".into(),
                    )
                })?;
                let timestamps = visual_timestamps(total_ms, &self.config.ai_clips);
                let batch_size = self.config.ai_clips.visual_batch_size.max(1);
                let batches = timestamps.len().div_ceil(batch_size).max(1);
                let mut visual = Vec::new();
                for (index, batch) in timestamps.chunks(batch_size).enumerate() {
                    self.report(
                        Stage::AnalyzeVisual,
                        Some(index as f64 / batches as f64),
                        format!("抽帧分析 {}/{}", index + 1, batches),
                    )
                    .await;
                    let frames = match vtb_highlight::multimodal::extract_frames_at(
                        &self.config.ffmpeg,
                        &self.config.input,
                        batch,
                    )
                    .await
                    {
                        Ok(frames) => frames,
                        Err(e) => {
                            tracing::warn!("visual frame batch skipped: {e}");
                            continue;
                        }
                    };
                    let (Some(first), Some(last)) = (frames.first(), frames.last()) else {
                        continue;
                    };
                    let half_step = self.config.ai_clips.visual_sample_ms / 2;
                    let batch_start = first.at_ms.saturating_sub(half_step);
                    let batch_end = last.at_ms.saturating_add(half_step).min(total_ms);
                    let text = excerpt(&out.transcript, batch_start, batch_end);
                    let analyzed = match analyzer.analyze_timeline(&frames, &text).await {
                        Ok(moments) => Ok(moments),
                        Err(first) => {
                            tracing::warn!("visual highlight batch will retry once: {first}");
                            tokio::time::sleep(std::time::Duration::from_millis(750)).await;
                            analyzer.analyze_timeline(&frames, &text).await
                        }
                    };
                    match analyzed {
                        Ok(moments) => visual.extend(visual_moments_to_highlights(
                            moments,
                            batch,
                            total_ms,
                            &self.config.ai_clips,
                        )),
                        Err(e) => tracing::warn!("visual highlight batch ignored: {e}"),
                    }
                }
                let path = self.config.output_dir.join("visual_candidates.json");
                std::fs::write(&path, serde_json::to_string_pretty(&visual)?)?;
                out.visual_candidates_json = Some(path);
                ai_candidates.extend(visual);
            }

            if self.config.semantic_highlights || self.config.visual_highlights {
                let mut all = std::mem::take(&mut out.highlights);
                all.extend(ai_candidates);
                out.highlights = fuse_candidates(all, total_ms, &self.config.ai_clips);
            }

            // Optional multimodal rescoring: sample frames from each
            // candidate, ask a vision model for a refined score + title.
            if let Some(judge) = &self.judge {
                let n = out.highlights.len().max(1);
                for i in 0..out.highlights.len() {
                    self.report(
                        Stage::DetectHighlights,
                        Some(i as f64 / n as f64),
                        format!("AI 复核 {}/{}", i + 1, n),
                    )
                    .await;
                    let (start, end) = (out.highlights[i].start_ms, out.highlights[i].end_ms);
                    let frames = match vtb_highlight::multimodal::extract_frames(
                        &self.config.ffmpeg,
                        &self.config.input,
                        start,
                        end,
                        3,
                    )
                    .await
                    {
                        Ok(f) => f,
                        Err(e) => {
                            tracing::warn!("frame extraction failed: {e}");
                            continue;
                        }
                    };
                    let transcript_excerpt = excerpt(&out.transcript, start, end);
                    match judge.judge(&frames, &transcript_excerpt, "").await {
                        Ok(v) => vtb_highlight::multimodal::apply_verdict(
                            &mut out.highlights[i],
                            &v,
                            0.5,
                        ),
                        Err(e) => tracing::warn!("multimodal judge failed: {e}"),
                    }
                }
            }

            let hl_json = self.config.output_dir.join("highlights.json");
            std::fs::write(&hl_json, serde_json::to_string_pretty(&out.highlights)?)?;

            // Timestamp list (B站评论/简介格式): 打点 + 高能 on one shared
            // timeline. Written after the judge so AI titles are included.
            if !marker_offsets.is_empty() || !out.highlights.is_empty() {
                let list = markers::timestamp_list(&marker_offsets, &out.highlights);
                let ts_path = self.config.output_dir.join("timestamps.txt");
                match std::fs::write(&ts_path, list) {
                    Ok(()) => out.timestamps_txt = Some(ts_path),
                    Err(e) => tracing::warn!("timestamp list write failed: {e}"),
                }
            }

            // Per-window signal curves for the 高能进度条 review UI.
            let curve = serde_json::json!({
                "window_ms": window_ms,
                "total_ms": total_ms,
                "density": signals.density.as_ref().map(|s| s.values.clone()),
                "keyword": signals.keyword.as_ref().map(|s| s.values.clone()),
                "gift": signals.gift.as_ref().map(|s| s.values.clone()),
                "audio": signals.audio.as_ref().map(|s| s.values.clone()),
            });
            let curve_path = self.config.output_dir.join("signals.json");
            std::fs::write(&curve_path, serde_json::to_string(&curve)?)?;
            out.signals_json = Some(curve_path);

            // 6. Cut clips.
            let clip_opts = vtb_highlight::clip::ClipOptions {
                input: self.config.input.clone(),
                output_dir: self.config.output_dir.join("clips"),
                reencode: false,
                // Burn the bilingual ASS into clips when requested and
                // translations were produced.
                burn_subtitles: self
                    .config
                    .burn_subtitles
                    .then(|| self.config.output_dir.join("subtitles.bilingual.ass"))
                    .filter(|p| p.exists()),
            };
            let n = out.highlights.len().max(1);
            for (i, h) in out.highlights.iter().enumerate() {
                self.report(
                    Stage::CutClips,
                    Some(i as f64 / n as f64),
                    format!("切片 {}/{}", i + 1, n),
                )
                .await;
                match vtb_highlight::clip::cut_clip(&self.config.ffmpeg, &clip_opts, h).await {
                    Ok(path) => out.clip_files.push(path),
                    Err(e) => tracing::warn!("clip cut failed: {e}"),
                }
            }
        }

        // 歌切: sustained-music detection + per-song clips.
        if self.config.song_clips {
            self.report(Stage::CutClips, None, "歌切检测").await;
            let rms = rms_series(&pcm, 500);
            out.songs = vtb_highlight::music::detect_music_segments(
                &rms,
                &vtb_highlight::music::MusicConfig::default(),
            );
            let song_highlights = vtb_highlight::music::song_clip_highlights(&out.songs);
            let song_opts = vtb_highlight::clip::ClipOptions {
                input: self.config.input.clone(),
                output_dir: self.config.output_dir.join("songs"),
                reencode: false,
                burn_subtitles: None,
            };
            for (i, h) in song_highlights.iter().enumerate() {
                self.report(
                    Stage::CutClips,
                    None,
                    format!("歌切 {}/{}", i + 1, song_highlights.len()),
                )
                .await;
                match vtb_highlight::clip::cut_clip(&self.config.ffmpeg, &song_opts, h).await {
                    Ok(p) => out.song_files.push(p),
                    Err(e) => tracing::warn!("song cut failed: {e}"),
                }
            }
        }

        self.report(Stage::Done, Some(1.0), "完成").await;
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;
    use vtb_asr::engine::mock::MockEngine;
    use vtb_asr::engine::Recognition;

    fn ffmpeg_on_path() -> bool {
        std::env::var_os("PATH")
            .map(|p| std::env::split_paths(&p).any(|d| d.join("ffmpeg").exists()))
            .unwrap_or(false)
    }

    /// Generate a 6 s test video with alternating loud tone bursts so the
    /// VAD finds utterances and highlight audio-energy has variance.
    async fn generate_test_video(path: &Path) {
        let st = tokio::process::Command::new("ffmpeg")
            .args([
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc=duration=6:size=320x240:rate=10",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:duration=6,volume='if(lt(mod(t,2),1),1.0,0.0)':eval=frame",
                "-c:v",
                "libx264",
                "-preset",
                "ultrafast",
                "-c:a",
                "aac",
                "-shortest",
            ])
            .arg(path)
            .status()
            .await
            .unwrap();
        assert!(st.success());
    }

    #[tokio::test]
    async fn full_offline_job_with_mock_asr() {
        if !ffmpeg_on_path() {
            eprintln!("ffmpeg not found; skipping");
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let video = dir.path().join("rec.mp4");
        generate_test_video(&video).await;

        let engine = Arc::new(MockEngine::new(vec![
            Recognition {
                text: "第一段".into(),
                lang: Some("zh".into()),
            },
            Recognition {
                text: "第二段".into(),
                lang: Some("zh".into()),
            },
            Recognition {
                text: "第三段".into(),
                lang: Some("zh".into()),
            },
        ]));

        let mut cfg = JobConfig::new(&video, dir.path().join("out"));
        // Make the fusion permissive so short test media yields highlights.
        cfg.fusion.threshold = 0.5;
        cfg.fusion.min_len_ms = 0;
        cfg.fusion.pad_ms = 0;

        let (tx, mut rx) = mpsc::channel(64);
        let job = OfflineJob::new(cfg, engine).with_progress(tx);
        let out = job.run().await.unwrap();

        // Transcript produced and persisted.
        assert!(!out.transcript.is_empty(), "expected VAD utterances");
        assert!(dir.path().join("out/transcript.json").exists());
        assert_eq!(
            crate::artifacts::AnalysisSource::read(&dir.path().join("out"))
                .unwrap()
                .source_video,
            video
        );
        // SRT exists and is non-empty.
        let srt = std::fs::read_to_string(dir.path().join("out/subtitles.srt")).unwrap();
        assert!(srt.contains("-->"));
        // Highlights JSON persisted.
        assert!(dir.path().join("out/highlights.json").exists());
        // Progress events observed, ending with Done.
        let mut stages = Vec::new();
        while let Ok(p) = rx.try_recv() {
            stages.push(p.stage);
        }
        assert_eq!(*stages.last().unwrap(), Stage::Done);
        assert!(stages.contains(&Stage::Transcribe));
    }

    /// Regression: `run` must consume the job so its progress sender drops
    /// on completion; a `while rx.recv()` pump then terminates. With
    /// `run(&self)` this deadlocked (job outlived run, channel never closed).
    #[tokio::test]
    async fn progress_channel_closes_after_run() {
        if !ffmpeg_on_path() {
            eprintln!("ffmpeg not found; skipping");
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let video = dir.path().join("rec.mp4");
        generate_test_video(&video).await;

        let mut cfg = JobConfig::new(&video, dir.path().join("out"));
        cfg.highlights = false;
        let (tx, mut rx) = mpsc::channel(64);
        let job = OfflineJob::new(cfg, Arc::new(MockEngine::empty())).with_progress(tx);

        // Pump in a task exactly like real callers do.
        let pump = tokio::spawn(async move {
            let mut n = 0;
            while rx.recv().await.is_some() {
                n += 1;
            }
            n
        });

        job.run().await.unwrap();
        // Must complete promptly — not hang forever.
        let n = tokio::time::timeout(std::time::Duration::from_secs(5), pump)
            .await
            .expect("pump deadlocked: progress sender not dropped")
            .unwrap();
        assert!(n > 0, "expected progress events");
    }

    #[tokio::test]
    async fn job_with_danmaku_log_and_translation() {
        if !ffmpeg_on_path() {
            eprintln!("ffmpeg not found; skipping");
            return;
        }
        use crate::danmaku_log::{DanmakuLogWriter, LogEntry};
        use chrono::TimeZone;
        use vtb_common::{DanmakuMsg, LiveEvent};
        use vtb_translate::backend::mock::MockBackend;

        let dir = tempfile::tempdir().unwrap();
        let video = dir.path().join("rec.mp4");
        generate_test_video(&video).await;

        // Danmaku burst at t=2..3s.
        let start = Utc.timestamp_opt(1_700_000_000, 0).single().unwrap();
        let log_path = dir.path().join("danmaku.jsonl");
        {
            let mut w = DanmakuLogWriter::create(&log_path).unwrap();
            for i in 0..20 {
                let ts = start + chrono::Duration::milliseconds(2000 + i * 40);
                w.write(&LogEntry {
                    source: None,
                    received_at: ts,
                    event: LiveEvent::Danmaku(DanmakuMsg {
                        room_id: 1,
                        uid: i as u64,
                        username: "u".into(),
                        text: "草".into(),
                        timestamp: ts,
                        medal: None,
                        guard_level: 0,
                        is_admin: false,
                        emoticon: None,
                    }),
                })
                .unwrap();
            }
            w.flush().unwrap();
        }

        let mut cfg = JobConfig::new(&video, dir.path().join("out"));
        cfg.danmaku_log = Some(log_path);
        cfg.session_start = Some(start);
        cfg.translate = true;
        // Mock ASR reports lang "zh"; target must differ or the pipeline's
        // same-language skip (correctly) drops every segment.
        cfg.target_lang = "en".into();
        cfg.fusion.threshold = 0.8;
        cfg.fusion.min_len_ms = 0;
        cfg.fusion.pad_ms = 0;

        let engine = Arc::new(MockEngine::empty());
        let job = OfflineJob::new(cfg, engine)
            .with_translator(Arc::new(MockBackend::echo()), StreamerProfile::default());
        let out = job.run().await.unwrap();

        assert!(!out.transcript.is_empty());
        assert_eq!(out.translations.len(), out.transcript.len());
        assert!(out
            .subtitle_files
            .iter()
            .any(|p| p.to_string_lossy().contains("bilingual")));
        // Danmaku XML exported alongside the highlight analysis.
        let xml_path = out.danmaku_xml.expect("danmaku_xml path set");
        assert_eq!(xml_path, dir.path().join("out/danmaku.xml"));
        let xml = std::fs::read_to_string(&xml_path).unwrap();
        assert!(xml.contains("<chatserver>chat.bilibili.com</chatserver>"));
        assert!(xml.contains(">草</d>"));
    }

    #[tokio::test]
    async fn translate_without_backend_errors() {
        let dir = tempfile::tempdir().unwrap();
        let mut cfg = JobConfig::new(dir.path().join("missing.mp4"), dir.path());
        cfg.translate = true;
        let job = OfflineJob::new(cfg, Arc::new(MockEngine::empty()));
        // Fails at audio extraction (missing file) or config — either way Err.
        assert!(job.run().await.is_err());
    }

    /// Mock judge that titles every candidate deterministically.
    struct MockJudge;

    #[async_trait::async_trait]
    impl vtb_highlight::multimodal::MultimodalJudge for MockJudge {
        async fn judge(
            &self,
            frames: &[Vec<u8>],
            transcript: &str,
            _danmaku: &str,
        ) -> vtb_highlight::error::Result<vtb_highlight::multimodal::MultimodalVerdict> {
            assert!(!frames.is_empty(), "expected sampled frames");
            let _ = transcript;
            Ok(vtb_highlight::multimodal::MultimodalVerdict {
                score: 0.9,
                title: "AI标题".into(),
                reason: "mock复核".into(),
            })
        }
    }

    #[tokio::test]
    async fn multimodal_judge_rescoring_titles_highlights() {
        if !ffmpeg_on_path() {
            eprintln!("ffmpeg not found; skipping");
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let video = dir.path().join("rec.mp4");
        generate_test_video(&video).await;

        let mut cfg = JobConfig::new(&video, dir.path().join("out"));
        cfg.fusion.threshold = 0.5;
        cfg.fusion.min_len_ms = 0;
        cfg.fusion.pad_ms = 0;
        // 6s test video needs small windows to get >1 window (z-scores of a
        // single window are flat → no candidates).
        cfg.window_ms = 1000;

        let job =
            OfflineJob::new(cfg, Arc::new(MockEngine::empty())).with_judge(Arc::new(MockJudge));
        let out = job.run().await.unwrap();
        assert!(!out.highlights.is_empty(), "need candidates for this test");
        for h in &out.highlights {
            assert_eq!(h.title.as_deref(), Some("AI标题"));
            assert!(h.reason.contains("AI复核"));
            assert_eq!(h.signals.multimodal, Some(0.9));
        }
        // Persisted highlights carry the titles too.
        let json = std::fs::read_to_string(dir.path().join("out/highlights.json")).unwrap();
        assert!(json.contains("AI标题"));
    }
}
