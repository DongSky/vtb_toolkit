import { t, tm, useLocale } from "../i18n";
import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

/** Danmaku TTS controls (macOS `say`). Reads chat aloud for solo streamers. */
export default function TtsControls() {
  useLocale();
  const [supported, setSupported] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [paidOnly, setPaidOnly] = useState(false);

  useEffect(() => {
    Promise.resolve(invoke<{ supported: boolean; enabled: boolean; paid_only: boolean }>("tts_status"))
      .then((s) => {
        setSupported(Boolean(s?.supported));
        setEnabled(Boolean(s?.enabled));
        setPaidOnly(Boolean(s?.paid_only));
      })
      .catch((e) => setError(String(e)));
  }, []);

  const apply = async (e: boolean, p: boolean) => {
    setBusy(true);
    setError(null);
    try {
      await invoke("tts_set", { enabled: e, paidOnly: p });
      setEnabled(e);
      setPaidOnly(p);
    } catch (err) {
      setError(String(err));
    } finally { setBusy(false); }
  };

  return (
    <details className="tts-controls" data-testid="tts-controls">
      <summary>{t("弹幕语音朗读（TTS）")}</summary>
      <div className="form-col" style={{ marginTop: 8 }}>
        <label>
          <input
            type="checkbox"
            data-testid="tts-enabled"
            checked={enabled}
            disabled={!supported || busy}
            onChange={(e) => apply(e.target.checked, paidOnly)}
          />
          {t("开启弹幕朗读（连接弹幕后生效）")}{" "}</label>
        <label>
          <input
            type="checkbox"
            data-testid="tts-paid-only"
            checked={paidOnly}
            disabled={!enabled || busy || !supported}
            onChange={(e) => apply(enabled, e.target.checked)}
          />
          {t("只朗读 SC / 礼物 / 上舰")}{" "}</label>
        {error && <p role="alert" className="error">{tm(error)}</p>}
        <p className="login-note">{t("仅 macOS 支持（使用系统 say 命令）。")}</p>
      </div>
    </details>
  );
}
