//! Whisper model catalog + download management.

use crate::error::{AsrError, Result};
use sha2::{Digest, Sha256};
use std::io::Read;
use std::path::{Path, PathBuf};

/// A known whisper.cpp ggml model.
#[derive(Debug, Clone, serde::Serialize)]
pub struct ModelInfo {
    /// Short name, e.g. "small".
    pub name: &'static str,
    /// File name under the models dir.
    pub file: &'static str,
    pub url: &'static str,
    /// Approximate download size in MB (display only).
    pub size_mb: u64,
    /// Exact official file size and SHA-256 (Hugging Face LFS object ID).
    pub size_bytes: u64,
    pub sha256: &'static str,
    /// One-line guidance.
    pub note: &'static str,
}

pub const CATALOG: &[ModelInfo] = &[
    ModelInfo {
        name: "tiny",
        file: "ggml-tiny.bin",
        url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-tiny.bin",
        size_mb: 75,
        size_bytes: 77_691_713,
        sha256: "be07e048e1e599ad46341c8d2a135645097a538221678b7acdd1b1919c6e1b21",
        note: "最快，质量最低，适合冒烟测试",
    },
    ModelInfo {
        name: "base",
        file: "ggml-base.bin",
        url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin",
        size_mb: 142,
        size_bytes: 147_951_465,
        sha256: "60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe",
        note: "快，日常低配",
    },
    ModelInfo {
        name: "small",
        file: "ggml-small.bin",
        url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.bin",
        size_mb: 466,
        size_bytes: 487_601_967,
        sha256: "1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b",
        note: "速度/质量均衡，推荐实时字幕",
    },
    ModelInfo {
        name: "medium",
        file: "ggml-medium.bin",
        url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-medium.bin",
        size_mb: 1500,
        size_bytes: 1_533_763_059,
        sha256: "6c14d5adee5f86394037b4e4e8b59f1673b6cee10e3cf0b11bbdbee79c156208",
        note: "质量好，实时需较强机器",
    },
    ModelInfo {
        name: "large-v3-turbo",
        file: "ggml-large-v3-turbo.bin",
        url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo.bin",
        size_mb: 1620,
        size_bytes: 1_624_555_275,
        sha256: "1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69",
        note: "质量最好且比 large-v3 快，推荐离线处理",
    },
];

/// Models directory: override, Windows local app data, or the home cache.
pub fn models_dir() -> PathBuf {
    if let Some(dir) = std::env::var_os("VTB_MODELS_DIR") {
        return PathBuf::from(dir);
    }
    #[cfg(windows)]
    if let Some(dir) = std::env::var_os("LOCALAPPDATA") {
        return PathBuf::from(dir).join("vtb-toolkit/models");
    }
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(|h| PathBuf::from(h).join(".cache/vtb-toolkit"))
        .unwrap_or_else(|| PathBuf::from("."))
}

/// Catalog entry + local state.
#[derive(Debug, Clone, serde::Serialize)]
pub struct ModelStatus {
    pub name: String,
    pub size_mb: u64,
    pub note: String,
    pub downloaded: bool,
    pub path: String,
}

pub fn list_models() -> Vec<ModelStatus> {
    let dir = models_dir();
    CATALOG
        .iter()
        .map(|m| {
            let path = dir.join(m.file);
            ModelStatus {
                name: m.name.to_string(),
                size_mb: m.size_mb,
                note: m.note.to_string(),
                downloaded: verify_download(&path, m).is_ok(),
                path: path.to_string_lossy().into_owned(),
            }
        })
        .collect()
}

pub fn find(name: &str) -> Option<&'static ModelInfo> {
    CATALOG.iter().find(|m| m.name == name)
}

/// Size alone also matches preallocated/incomplete external downloads.
fn verify_download(path: &Path, info: &ModelInfo) -> Result<()> {
    let mut file = std::fs::File::open(path)?;
    if file.metadata()?.len() != info.size_bytes {
        return Err(AsrError::Model(format!(
            "{} 模型尚未下载完成或已损坏，请等待下载完成或重新下载",
            info.name
        )));
    }
    let mut hash = Sha256::new();
    let mut buf = [0u8; 65536];
    loop {
        let read = file.read(&mut buf)?;
        if read == 0 {
            break;
        }
        hash.update(&buf[..read]);
    }
    if format!("{:x}", hash.finalize()) != info.sha256 {
        return Err(AsrError::Model(format!(
            "{} 模型校验失败，请等待下载完成或重新下载",
            info.name
        )));
    }
    Ok(())
}

/// Validate catalog models before passing their contents to native Whisper.
/// Custom/quantized models with other names remain supported by the engine.
pub fn validate_model(path: &Path) -> Result<()> {
    if let Some(info) = CATALOG
        .iter()
        .find(|m| path.file_name().is_some_and(|name| name == m.file))
    {
        verify_download(path, info)?;
    } else {
        let mut magic = [0u8; 4];
        std::fs::File::open(path)?.read_exact(&mut magic)?;
        if &magic != b"lmgg" {
            return Err(AsrError::Model(
                "不是有效的 Whisper GGML 模型，请选择 ggml-*.bin".into(),
            ));
        }
    }
    Ok(())
}

async fn verify_download_async(path: PathBuf, info: &'static ModelInfo) -> Result<()> {
    tokio::task::spawn_blocking(move || verify_download(&path, info))
        .await
        .map_err(|e| AsrError::Model(format!("verify task: {e}")))?
}

/// Download a model with progress callbacks `(downloaded_bytes, total)`.
/// Writes to a `.part` file and renames on completion, so an interrupted
/// download never looks like a valid model.
pub async fn download_model(
    name: &str,
    mut progress: impl FnMut(u64, Option<u64>) + Send,
) -> Result<PathBuf> {
    // Multiple windows must never write the same .part file concurrently.
    static DOWNLOAD: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _download = DOWNLOAD.lock().await;
    let info = find(name).ok_or_else(|| AsrError::Config(format!("unknown model {name}")))?;
    let dir = models_dir();
    std::fs::create_dir_all(&dir)?;
    let dest = dir.join(info.file);
    if verify_download_async(dest.clone(), info).await.is_ok() {
        return Ok(dest);
    }
    let part = dir.join(format!("{}.part", info.file));

    let client = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(15))
        .read_timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|e| AsrError::Config(e.to_string()))?;
    let resp = client
        .get(info.url)
        .send()
        .await
        .map_err(|e| AsrError::Config(format!("download: {e}")))?;
    if !resp.status().is_success() {
        return Err(AsrError::Config(format!("download HTTP {}", resp.status())));
    }
    let total = resp.content_length();

    use std::io::Write;
    let mut file = std::fs::File::create(&part)?;
    let mut stream = resp;
    let mut downloaded: u64 = 0;
    while let Some(chunk) = stream
        .chunk()
        .await
        .map_err(|e| AsrError::Config(format!("download: {e}")))?
    {
        file.write_all(&chunk)?;
        downloaded += chunk.len() as u64;
        progress(downloaded, total);
    }
    file.flush()?;
    drop(file);
    verify_download_async(part.clone(), info).await?;
    std::fs::rename(&part, &dest)?;
    Ok(dest)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalog_is_sane() {
        assert!(CATALOG.len() >= 4);
        for m in CATALOG {
            assert!(m.url.starts_with("https://huggingface.co/"));
            assert!(m.url.ends_with(m.file));
            assert!(m.size_mb > 10);
        }
        // Names unique.
        let mut names: Vec<_> = CATALOG.iter().map(|m| m.name).collect();
        names.sort();
        names.dedup();
        assert_eq!(names.len(), CATALOG.len());
        assert!(find("small").is_some());
        assert!(find("nope").is_none());
    }

    #[test]
    fn list_reflects_local_files() {
        let dir = tempfile::tempdir().unwrap();
        // Env-var override is process-global: guard with a lock-free
        // convention — this is the only test setting it.
        std::env::set_var("VTB_MODELS_DIR", dir.path());
        let before = list_models();
        assert!(before.iter().all(|m| !m.downloaded));

        // A too-small file is not "downloaded" (guards .part corruption).
        std::fs::write(dir.path().join("ggml-tiny.bin"), b"tiny").unwrap();
        let small = list_models();
        assert!(!small.iter().find(|m| m.name == "tiny").unwrap().downloaded);

        // A plausible-size file must not be offered as a downloaded model.
        let big = vec![0u8; 2_000_000];
        std::fs::write(dir.path().join("ggml-tiny.bin"), &big).unwrap();
        let after = list_models();
        let tiny = after.iter().find(|m| m.name == "tiny").unwrap();
        assert!(!tiny.downloaded);
        assert!(tiny.path.ends_with("ggml-tiny.bin"));
        std::env::remove_var("VTB_MODELS_DIR");
        #[cfg(windows)]
        {
            // An installed app must not put models in its working directory.
            let local = std::env::var_os("LOCALAPPDATA").unwrap();
            assert!(models_dir().starts_with(PathBuf::from(local)));
            assert!(models_dir().is_absolute());
        }
    }

    #[test]
    fn rejects_corrupt_files_even_when_size_matches() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.bin");
        let info = ModelInfo {
            size_bytes: 3,
            sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
            ..CATALOG[0].clone()
        };
        std::fs::write(&path, b"abc").unwrap();
        assert!(verify_download(&path, &info).is_ok());
        std::fs::write(&path, b"abd").unwrap();
        assert!(verify_download(&path, &info)
            .unwrap_err()
            .to_string()
            .contains("校验失败"));
        std::fs::write(&path, b"ab").unwrap();
        assert!(verify_download(&path, &info).is_err());
    }
}
