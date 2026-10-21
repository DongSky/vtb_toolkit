import { t, tm, useLocale } from "../i18n";
import { useEffect, useRef, useState } from "react";
import { usePersisted } from "../hooks/usePersisted";
import ModelPicker from "./ModelPicker";
import LlmSettings from "./LlmSettings";
import { HotwordSelect } from "./HotwordsPanel";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

import { youtubeInput } from "../youtube/normalize";
import SpeechLanguageFields from "./SpeechLanguageFields";

interface SubtitleSegment {
  room_key?: string;
  room_id: number;
  start_ms: number;
  end_ms: number;
  text: string;
  lang: string | null;
  translated: string | null;
}

export default function SubtitlePanel() {
  useLocale();
  const [roomId, setRoomId] = usePersisted("sub.room", "");
  const [modelPath, setModelPath] = usePersisted("sub.modelPath", "");
  const [translate, setTranslate] = usePersisted("sub.translate", false);
  const [asrLang, setAsrLang] = usePersisted("sub.asrLang", "auto");
  const [targetLang, setTargetLang] = usePersisted("sub.targetLang", "zh");
  const [hotwords, setHotwords] = usePersisted<string[]>("sub.hotwords", []);
  const [active, setActive] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [stage, setStage] = useState("");
  const starting = useRef<string | null>(null);
  const [segments, setSegments] = useState<SubtitleSegment[]>([]);
  const [error, setError] = useState<string | null>(null);


  useEffect(() => {
    const un = listen<SubtitleSegment>("subtitle://segment", (e) =>
      setSegments((prev) => [...prev.slice(-199), e.payload]),
    );
    const refresh = () => invoke<string[]>("live_subtitle_status").then((v) => setActive(Array.isArray(v) ? v : [])).catch(() => {});
    void refresh();
    const off = listen("subtitle://ended", refresh);
    const offError = listen<{ room_key: string; message: string }>("subtitle://error", (e) => {
      setError(`${e.payload.room_key}: ${tm(e.payload.message)}`);
      void refresh();
    });
    const timer = setInterval(refresh, 3000);
    return () => {
      clearInterval(timer);
      void off.then((f) => f());
      void offError.then((f) => f());
      un.then((f) => f());
    };
  }, []);

  const start = async () => {
    setError(null);
    setBusy(true);
    setStage("连接中…");
    const requestId = crypto.randomUUID();
    starting.current = requestId;
    let offProgress: (() => void) | undefined;
    try {
      // Register before invoking so even the first startup stage is visible.
      offProgress = await listen<{ request_id: string; stage: string }>("subtitle://starting", (e) => {
        if (e.payload.request_id === starting.current) setStage(e.payload.stage);
      });
      const isBili = /^\d+$/.test(roomId.trim());
      const key = await invoke<string>("live_subtitle_start", {
        requestId,
        options: {
          room_id: isBili ? Number(roomId) : 0,
          ...(!isBili ? { source_url: youtubeInput(roomId) } : {}),
          model_path: modelPath,
          asr_lang: asrLang,
          target_lang: targetLang,
          translate,
          hotword_tables: hotwords,
        },
      });
      setActive((prev) => [...new Set([...prev, key || `bilibili:${roomId}`])]);
    } catch (e) {
      setError(String(e));
    } finally {
      offProgress?.();
      starting.current = null;
      setStage("");
      setBusy(false);
    }
  };

  const stop = async (source: string) => {
    try {
      await invoke("live_subtitle_stop", { source });
      setActive((prev) => prev.filter((key) => key !== source));
    } catch (e) { setError(String(e)); }
  };

  return (
    <div className="panel" data-testid="subtitle-panel">
      <h2>{t("实时字幕 / 同传")}</h2>
      <div className="form-col">
        <input
          data-testid="sub-room"
          placeholder={t("Bilibili 房间号 / YouTube 直播或频道链接")}
          value={roomId}
          onChange={(e) => setRoomId(e.target.value)}
        />
        <input
          data-testid="sub-model"
          placeholder={t("whisper 模型路径（ggml-*.bin）")}
          value={modelPath}
          onChange={(e) => setModelPath(e.target.value)}
        />
        <ModelPicker value={modelPath} onChange={setModelPath} />
        <HotwordSelect value={hotwords} onChange={setHotwords} />
        <label>
          <input
            type="checkbox"
            data-testid="sub-translate"
            checked={translate}
            onChange={(e) => setTranslate(e.target.checked)}
          />
          {t("启用同传翻译")}{" "}</label>
        {translate && <LlmSettings />}
        <SpeechLanguageFields source={asrLang} target={targetLang} translating={translate} onSource={setAsrLang} onTarget={setTargetLang} />
        <button data-testid="sub-start" disabled={busy || !roomId.trim() || !modelPath.trim()} onClick={start}>{busy ? t(stage) : t("开始")}</button>
        {busy && <p role="status">{t("首次加载模型可能较慢；超时会显示具体失败步骤。")}</p>}
        {active.map((key) => <div key={key}>{key} <button data-testid="sub-stop" onClick={() => stop(key)}>{t("停止")}</button></div>)}
      </div>
      {error && (
        <div className="error" data-testid="sub-error">
          {tm(error)}
        </div>
      )}
      {segments.length === 0 && <div className="empty-state subtitle-empty"><h3>{t("字幕将在这里呈现")}</h3><p>{t("选择直播来源和模型，开始后查看原文与译文。")}</p></div>}
      <div className="log" data-testid="sub-list">
        {segments.map((s, i) => (
          <div key={i} className="sub-row">
            <small>{s.room_key || `bilibili:${s.room_id}`} </small>
            <span className="sub-time">
              {(s.start_ms / 1000).toFixed(1)}s
            </span>{" "}
            <span className="sub-text">{s.text}</span>
            {s.translated && (
              <div className="sub-translated">{s.translated}</div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
