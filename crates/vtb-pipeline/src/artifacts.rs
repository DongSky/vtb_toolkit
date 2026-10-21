//! Persist the exact input of an analysis; output folders need not be next to recordings.
use crate::error::Result;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

pub const MANIFEST: &str = "analysis.json";

#[derive(Debug, Serialize, Deserialize)]
pub struct AnalysisSource {
    pub source_video: PathBuf,
    pub session_dir: Option<PathBuf>,
}

impl AnalysisSource {
    pub fn write(output: &Path, input: &Path) -> Result<()> {
        // Absolute, non-verbatim paths also work in WebView and editor exports on Windows.
        let source_video = std::path::absolute(input)?;
        let session_dir = source_video
            .parent()
            .filter(|dir| {
                dir.join("danmaku.jsonl").is_file() || dir.join("markers.jsonl").is_file()
            })
            .map(Path::to_path_buf);
        let source = Self {
            source_video,
            session_dir,
        };
        std::fs::write(output.join(MANIFEST), serde_json::to_vec_pretty(&source)?)?;
        Ok(())
    }

    pub fn read(output: &Path) -> Option<Self> {
        serde_json::from_slice(&std::fs::read(output.join(MANIFEST)).ok()?).ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn independent_output_retains_source_and_session() {
        let session = tempfile::tempdir().unwrap();
        let output = tempfile::tempdir().unwrap();
        let video = session.path().join("直播.mp4");
        std::fs::write(&video, b"video").unwrap();
        std::fs::write(session.path().join("markers.jsonl"), b"").unwrap();
        AnalysisSource::write(output.path(), &video).unwrap();
        let source = AnalysisSource::read(output.path()).unwrap();
        assert_eq!(source.source_video, video);
        assert_eq!(source.session_dir.as_deref(), Some(session.path()));
    }
}
