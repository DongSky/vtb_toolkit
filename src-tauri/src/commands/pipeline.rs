//! Offline processing command: run the full pipeline on a recording.

use crate::state::AppState;
use std::path::PathBuf;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, State};
use tokio::sync::mpsc;
use vtb_pipeline::{JobConfig, OfflineJob};
use vtb_translate::{AnthropicBackend, LlmBackend, OpenAiCompatBackend, StreamerProfile};

pub const EVENT_JOB_PROGRESS: &str = "job://progress";
pub const EVENT_JOB_DONE: &str = "job://done";

#[derive(serde::Deserialize)]
pub struct OfflineOptions {
    pub job_id: String,
    pub input: String,
    pub output_dir: String,
    #[serde(default)]
    pub danmaku_log: Option<String>,
    /// RFC3339 session start (for danmaku offset alignment).
    #[serde(default)]
    pub session_start: Option<String>,
    #[serde(default)]
    pub translate: bool,
    #[serde(default = "default_true")]
    pub highlights: bool,
    #[serde(default = "default_lang")]
    pub target_lang: String,
    /// Path to a ggml whisper model.
    pub model_path: String,
    /// Whisper language hint ("auto" for detection).
    #[serde(default)]
    pub asr_lang: Option<String>,
    /// LLM backend: "anthropic" | "openai"
    #[serde(default)]
    pub llm_provider: Option<String>,
    #[serde(default)]
    pub llm_api_key: Option<String>,
    #[serde(default)]
    pub llm_model: Option<String>,
    #[serde(default)]
    pub llm_base_url: Option<String>,
    /// Streamer profile JSON path for personalized translation.
    #[serde(default)]
    pub profile_path: Option<String>,
    /// Burn bilingual subtitles into clips (requires ffmpeg with libass).
    #[serde(default)]
    pub burn_subtitles: bool,
    /// Multimodal rescoring of highlights (vision model, needs API key).
    #[serde(default)]
    pub multimodal: bool,
    /// Discover highlights from the meaning of timestamped ASR text.
    #[serde(default)]
    pub semantic_highlights: bool,
    /// Coarsely scan the full recording with timestamped frames.
    #[serde(default)]
    pub visual_highlights: bool,
    /// Context added before/after an AI-proposed moment.
    #[serde(default)]
    pub ai_pre_roll_secs: Option<u64>,
    #[serde(default)]
    pub ai_post_roll_secs: Option<u64>,
    /// Visual sampling cadence and unattended output cap.
    #[serde(default)]
    pub visual_sample_secs: Option<u64>,
    #[serde(default)]
    pub ai_max_clips: Option<usize>,
    /// 歌切 mode: cut sustained song segments separately.
    #[serde(default)]
    pub song_clips: bool,
    /// Hotword table names applied to ASR (initial prompt) + translation.
    #[serde(default)]
    pub hotword_tables: Vec<String>,
}

fn default_true() -> bool {
    true
}
fn default_lang() -> String {
    "zh".into()
}

#[derive(serde::Serialize, Clone)]
struct ProgressPayload {
    job_id: String,
    stage: String,
    fraction: Option<f64>,
    message: String,
}

#[derive(serde::Serialize, Clone)]
struct DonePayload {
    job_id: String,
    ok: bool,
    message: String,
    transcript_segments: usize,
    translations: usize,
    highlights: usize,
    clips: usize,
}

/// Shared LLM backend construction (also used by the live subtitle
/// command). Reads the latest AI settings for each new task. Explicit legacy
/// options override public fields; scoped keychain credentials precede matching
/// environment credentials. Vision and image services resolve independently.
pub fn build_backend_pub(
    app: &AppHandle,
    provider: Option<String>,
    api_key: Option<String>,
    model: Option<String>,
    base_url: Option<String>,
) -> Result<Arc<dyn LlmBackend>, String> {
    let service = super::ai::resolve_text(app, provider, api_key, model, base_url)?;
    let resolved = service.public;
    let api_key = service.api_key.unwrap_or_default();
    match resolved.provider.as_str() {
        "openai" => Ok(Arc::new(OpenAiCompatBackend::new(
            resolved.base_url,
            api_key,
            resolved.model,
        ))),
        _ => {
            let mut b = AnthropicBackend::new(api_key, resolved.model);
            b = b.with_base_url(resolved.base_url);
            Ok(Arc::new(b))
        }
    }
}

fn build_backend(app: &AppHandle, o: &OfflineOptions) -> Result<Arc<dyn LlmBackend>, String> {
    build_backend_pub(
        app,
        o.llm_provider.clone(),
        o.llm_api_key.clone(),
        o.llm_model.clone(),
        o.llm_base_url.clone(),
    )
}

#[tauri::command]
pub async fn offline_process(
    app: AppHandle,
    state: State<'_, AppState>,
    options: OfflineOptions,
) -> Result<(), String> {
    #[cfg(not(feature = "whisper"))]
    {
        let _ = (&app, &state, &options);
        return Err("built without whisper support".into());
    }

    #[cfg(feature = "whisper")]
    {
        let job_id = options.job_id.clone();
        {
            let mut jobs = state.jobs.lock().unwrap();
            jobs.retain(|_, handle| !handle.is_finished());
            if jobs.get(&job_id).map(|h| !h.is_finished()).unwrap_or(false) {
                return Err(format!("job {job_id} already running"));
            }
        }

        let mut cfg = JobConfig::new(&options.input, &options.output_dir);
        cfg.translate = options.translate;
        cfg.highlights = options.highlights;
        cfg.burn_subtitles = options.burn_subtitles;
        cfg.song_clips = options.song_clips;
        cfg.semantic_highlights = options.semantic_highlights;
        cfg.visual_highlights = options.visual_highlights;
        if let Some(seconds) = options.ai_pre_roll_secs {
            cfg.ai_clips.pre_roll_ms = seconds.min(120) * 1000;
        }
        if let Some(seconds) = options.ai_post_roll_secs {
            cfg.ai_clips.post_roll_ms = seconds.min(120) * 1000;
        }
        if let Some(seconds) = options.visual_sample_secs {
            cfg.ai_clips.visual_sample_ms = seconds.clamp(5, 300) * 1000;
        }
        if let Some(max_clips) = options.ai_max_clips {
            cfg.ai_clips.max_clips = max_clips.clamp(1, 100);
        }
        cfg.target_lang = options.target_lang.clone();
        cfg.danmaku_log = options.danmaku_log.as_ref().map(PathBuf::from);
        cfg.session_start = options
            .session_start
            .as_deref()
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .map(|d| d.with_timezone(&chrono::Utc));
        // Auto-discover the sibling danmaku log + manifest (the layout our
        // recorder produces) when not explicitly provided.
        if cfg.danmaku_log.is_none() {
            if let Some(found) =
                vtb_pipeline::danmaku_log::discover_session(std::path::Path::new(&options.input))
            {
                tracing::info!("discovered danmaku log: {:?}", found.danmaku_log);
                cfg.danmaku_log = Some(found.danmaku_log);
                if cfg.session_start.is_none() {
                    cfg.session_start = found.session_start;
                }
            }
        }

        let lang = match options.asr_lang.as_deref() {
            None | Some("auto") => None,
            Some(l) => Some(l.to_string()),
        };
        let (hotword_prompt, hotword_glossary) =
            super::hotwords::load_for_processing(&app, &options.hotword_tables);
        let mut engine_raw =
            vtb_asr::engine::WhisperEngine::load(PathBuf::from(&options.model_path), lang)
                .await
                .map_err(|e| e.to_string())?;
        if let Some(p) = &hotword_prompt {
            tracing::info!("ASR 热词表 prompt: {p}");
            engine_raw = engine_raw.with_initial_prompt(p.clone());
        }
        let engine = Arc::new(engine_raw);

        let mut job = OfflineJob::new(cfg, engine);
        if options.multimodal || options.visual_highlights {
            let service =
                super::ai::resolve_service(&app, vtb_translate::settings::ServiceKind::Vision)?;
            let resolved = service.public;
            let api_key = service.api_key.unwrap_or_default();

            match resolved.provider.as_str() {
                "openai" => {
                    let vision = Arc::new(vtb_highlight::multimodal::OpenAiVisionJudge::new(
                        resolved.base_url,
                        api_key,
                        resolved.model,
                    ));
                    if options.multimodal || options.visual_highlights {
                        let judge: Arc<dyn vtb_highlight::multimodal::MultimodalJudge> =
                            vision.clone();
                        job = job.with_judge(judge);
                    }
                    if options.visual_highlights {
                        let analyzer: Arc<dyn vtb_highlight::multimodal::VisualMomentAnalyzer> =
                            vision;
                        job = job.with_visual_analyzer(analyzer);
                    }
                }
                _ => {
                    let mut vision =
                        vtb_highlight::multimodal::AnthropicJudge::new(api_key, resolved.model);
                    vision = vision.with_base_url(resolved.base_url);
                    let vision = Arc::new(vision);
                    if options.multimodal || options.visual_highlights {
                        let judge: Arc<dyn vtb_highlight::multimodal::MultimodalJudge> =
                            vision.clone();
                        job = job.with_judge(judge);
                    }
                    if options.visual_highlights {
                        let analyzer: Arc<dyn vtb_highlight::multimodal::VisualMomentAnalyzer> =
                            vision;
                        job = job.with_visual_analyzer(analyzer);
                    }
                }
            }
        }

        let text_backend = if options.translate || options.semantic_highlights {
            Some(build_backend(&app, &options)?)
        } else {
            None
        };
        if options.semantic_highlights {
            job = job.with_semantic_backend(text_backend.as_ref().unwrap().clone());
        }
        if options.translate {
            let mut profile = match &options.profile_path {
                Some(p) => {
                    StreamerProfile::load(std::path::Path::new(p)).map_err(|e| e.to_string())?
                }
                None => StreamerProfile::default(),
            };
            super::hotwords::append_glossary(&mut profile, hotword_glossary.clone());
            job = job.with_translator(text_backend.unwrap(), profile);
        }

        let (ptx, mut prx) = mpsc::channel(64);
        job = job.with_progress(ptx);

        // Progress pump.
        let app2 = app.clone();
        let jid = job_id.clone();
        tokio::spawn(async move {
            while let Some(p) = prx.recv().await {
                let _ = app2.emit(
                    EVENT_JOB_PROGRESS,
                    ProgressPayload {
                        job_id: jid.clone(),
                        stage: format!("{:?}", p.stage),
                        fraction: p.fraction,
                        message: p.message,
                    },
                );
            }
        });

        let app3 = app.clone();
        let jid2 = job_id.clone();
        let task = tokio::spawn(async move {
            let result = job.run().await;
            let payload = match result {
                Ok(out) => DonePayload {
                    job_id: jid2.clone(),
                    ok: true,
                    message: "done".into(),
                    transcript_segments: out.transcript.len(),
                    translations: out.translations.len(),
                    highlights: out.highlights.len(),
                    clips: out.clip_files.len(),
                },
                Err(e) => DonePayload {
                    job_id: jid2.clone(),
                    ok: false,
                    message: e.to_string(),
                    transcript_segments: 0,
                    translations: 0,
                    highlights: 0,
                    clips: 0,
                },
            };
            let _ = app3.emit(EVENT_JOB_DONE, &payload);
        });

        state.jobs.lock().unwrap().insert(job_id, task);
        Ok(())
    }
}

#[tauri::command]
pub async fn offline_cancel(state: State<'_, AppState>, job_id: String) -> Result<(), String> {
    if let Some(task) = state.jobs.lock().unwrap().remove(&job_id) {
        task.abort();
        Ok(())
    } else {
        Err(format!("job {job_id} not found"))
    }
}
