import { t, tm, useLocale } from "../i18n";
import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

interface NotifyCfg {
  bark_key?: string;
  serverchan_key?: string;
  telegram?: { bot_token: string; chat_id: string };
  webhook_urls?: string[];
}

/** Notification channels for recording events (Bark/ServerChan/TG/webhook). */
export default function NotifySettings() {
  useLocale();
  const [bark, setBark] = useState("");
  const [serverchan, setServerchan] = useState("");
  const [tgToken, setTgToken] = useState("");
  const [tgChat, setTgChat] = useState("");
  const [webhooks, setWebhooks] = useState("");
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    Promise.resolve(invoke<Record<string, unknown>>("config_load"))
      .then((cfg) => {
        const n = (cfg?.notify ?? {}) as NotifyCfg;
        setBark(n.bark_key ?? "");
        setServerchan(n.serverchan_key ?? "");
        setTgToken(n.telegram?.bot_token ?? "");
        setTgChat(n.telegram?.chat_id ?? "");
        setWebhooks((n.webhook_urls ?? []).join("\n"));
      })
      .catch((e) => setError(String(e)))
      .finally(() => setLoading(false));
  }, []);

  const save = async () => {
    setSaved(false);
    setError(null);
    if (Boolean(tgToken.trim()) !== Boolean(tgChat.trim())) {
      setError("Telegram Bot Token 和 Chat ID 必须同时填写");
      return;
    }
    const value: NotifyCfg = {};
    if (bark) value.bark_key = bark;
    if (serverchan) value.serverchan_key = serverchan;
    if (tgToken && tgChat) value.telegram = { bot_token: tgToken, chat_id: tgChat };
    const urls = webhooks
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    if (urls.length) value.webhook_urls = urls;
    if (urls.some((url) => {
      try { return !["https:", "http:"].includes(new URL(url).protocol); }
      catch { return true; }
    })) {
      setError("Webhook 地址必须是有效的 HTTP 或 HTTPS URL");
      return;
    }
    setSaving(true);
    try {
      await invoke("config_set", { key: "notify", value });
      setSaved(true);
      setTimeout(() => setSaved(false), 1500);
    } catch (e) {
      setError(String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <details className="notify-settings" data-testid="notify-settings">
      <summary>{t("通知设置（开播/录制完成/异常推送）")}</summary>
      <fieldset disabled={loading || saving} className="form-col task-fields" style={{ marginTop: 8 }} onChange={() => setSaved(false)}>
        <input
          data-testid="notify-bark"
          type="password"
          placeholder={t("Bark Key（https://api.day.app/后面的部分）")}
          value={bark}
          onChange={(e) => setBark(e.target.value)}
        />
        <input
          data-testid="notify-serverchan"
          type="password"
          placeholder="ServerChan SendKey"
          value={serverchan}
          onChange={(e) => setServerchan(e.target.value)}
        />
        <div className="form-row">
          <input
            data-testid="notify-tg-token"
            type="password"
            placeholder="Telegram Bot Token"
            value={tgToken}
            onChange={(e) => setTgToken(e.target.value)}
          />
          <input
            data-testid="notify-tg-chat"
            placeholder="Chat ID"
            value={tgChat}
            onChange={(e) => setTgChat(e.target.value)}
          />
        </div>
        <textarea
          data-testid="notify-webhooks"
          placeholder={t("Webhook URL（每行一个，POST JSON）")}
          value={webhooks}
          onChange={(e) => setWebhooks(e.target.value)}
        />
        <button data-testid="notify-save" onClick={save}>
          {saving ? t("保存中…") : saved ? t("已保存") : t("保存通知设置")}
        </button>
      </fieldset>
      {error && <p role="alert" className="error">{tm(error)}</p>}
    </details>
  );
}
