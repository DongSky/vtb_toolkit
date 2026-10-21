import { t, tm, useLocale } from "../i18n";
import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

interface ModelStatus {
  name: string;
  size_mb: number;
  note: string;
  downloaded: boolean;
  path: string;
}

interface Progress {
  name: string;
  downloaded: number;
  total: number | null;
}

/** Whisper model picker: choose a downloaded model or fetch one. */
export default function ModelPicker({
  value,
  onChange,
}: {
  value: string;
  onChange: (path: string) => void;
}) {
  useLocale();
  const [models, setModels] = useState<ModelStatus[]>([]);
  const [downloading, setDownloading] = useState<string | null>(null);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const refresh = async () => {
    setLoading(true);
    try {
      const list = await invoke<ModelStatus[]>("asr_models");
      setModels(Array.isArray(list) ? list : []);
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    refresh();
    const un = listen<Progress>("model://progress", (e) => setProgress(e.payload));
    return () => {
      un.then((f) => f());
    };
  }, []);

  const download = async (name: string) => {
    setError(null);
    setDownloading(name);
    try {
      const path = await invoke<string>("asr_model_download", { name });
      onChange(path);
      await refresh();
    } catch (e) {
      setError(String(e));
    } finally {
      setDownloading(null);
      setProgress(null);
    }
  };

  const selected = models.find((m) => m.path.replace(/\\/g, "/") === value.replace(/\\/g, "/"));
  const custom = Boolean(value.trim()) && !selected;
  const ownProgress = progress?.name === downloading ? progress : null;

  return (
    <div className="model-picker" data-testid="model-picker">
      {loading && <p role="status" className="hint">{t("正在校验本地模型，大模型可能需要一些时间…")}</p>}
      <div className="form-row">
        <select
          data-testid="model-select"
          aria-label={t("选择 whisper 模型…")}
          value={selected?.name ?? (custom ? "custom" : "")}
          onChange={(e) => {
            const m = models.find((x) => x.name === e.target.value);
            if (m?.downloaded) onChange(m.path);
          }}
        >
          <option value="">{t("选择 whisper 模型…")}</option>
          {custom && <option value="custom">{t("自定义模型：{0}", value.split(/[\\/]/).pop())}</option>}
          {models.map((m) => (
            <option key={m.name} value={m.name} disabled={!m.downloaded}>
              {m.name} ({m.size_mb}MB{m.downloaded ? "" : t("，未下载")}) — {tm(m.note)}
            </option>
          ))}
        </select>
      </div>
      <div className="form-row" style={{ flexWrap: "wrap", gap: 6 }}>
        {models
          .filter((m) => !m.downloaded)
          .map((m) => (
            <button
              key={m.name}
              data-testid={`model-dl-${m.name}`}
              disabled={downloading !== null}
              onClick={() => download(m.name)}
            >
              {downloading === m.name
                ? ownProgress?.total
                  ? t("下载中 {0}%", Math.round((ownProgress.downloaded / ownProgress.total) * 100))
                  : t("下载中…")
                : t("下载 {0}", m.name)}
            </button>
          ))}
      </div>
      {custom && <p className="login-note">{t("使用填写的本地模型；连接时会校验完整性。下方下载按钮仅用于默认模型目录。")}</p>}
      {error && <div className="error">{tm(error)}</div>}
    </div>
  );
}
