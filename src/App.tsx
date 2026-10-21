import { t, t as translate, tm, useLocale } from "./i18n";
import { useEffect, useState } from "react";
import "./App.css";
import "./workspace.css";
import Icon from "./components/Icon";
import { usePersisted } from "./hooks/usePersisted";
import DanmakuPanel from "./components/DanmakuPanel";
import RecorderPanel from "./components/RecorderPanel";
import OfflinePanel from "./components/OfflinePanel";
import SubtitlePanel from "./components/SubtitlePanel";
import YoutubeUpload from "./components/YoutubeUpload";
import LoginPanel from "./components/LoginPanel";
import ObsPanel from "./components/ObsPanel";
import RoomsPanel from "./components/RoomsPanel";
import ReviewPanel from "./components/ReviewPanel";
import HotwordsPanel from "./components/HotwordsPanel";
import LanguageSwitcher from "./components/LanguageSwitcher";
import AiSettingsPanel from "./components/AiSettingsPanel";
import type { ServiceKind } from "./hooks/useAiSettings";
import { openUrl } from "@tauri-apps/plugin-opener";
import { invoke } from "@tauri-apps/api/core";

type Tab = "rooms" | "danmaku" | "recorder" | "subtitle" | "offline" | "review" | "hotwords" | "obs" | "account" | "settings";

const TABS: { id: Tab; label: string }[] = [
  { id: "rooms", label: "房间" },
  { id: "danmaku", label: "弹幕" },
  { id: "recorder", label: "录制" },
  { id: "subtitle", label: "实时字幕" },
  { id: "offline", label: "离线处理" },
  { id: "review", label: "复盘" },
  { id: "hotwords", label: "热词表" },
  { id: "obs", label: "OBS输出" },
  { id: "account", label: "账号" },
  { id: "settings", label: "设置" },
];

const GROUPS = [
  { label: "直播现场", tabs: ["rooms", "danmaku", "recorder", "subtitle", "obs"] },
  { label: "录播制作", tabs: ["offline", "review", "hotwords"] },
  { label: "偏好", tabs: ["account", "settings"] },
];
const PAGE_COPY: Record<Tab, [string, string]> = {
  rooms: ["房间管理", "收藏直播间，让每一场直播井然有序。"],
  danmaku: ["弹幕工作台", "连接观众，留住每一个值得回应的瞬间。"],
  recorder: ["录制中心", "从开播到结束，安心保存每一场内容。"],
  subtitle: ["实时字幕", "让每一句表达，都被清楚理解。"],
  obs: ["OBS 输出", "把评论与字幕，融入你的直播画面。"],
  offline: ["离线制作", "从一场录播，到字幕、翻译与精彩切片。"],
  review: ["录播复盘", "沿着时间轴，找到值得留下的高光。"],
  hotwords: ["热词词典", "记住人名、专有名词和你们之间的梗。"],
  account: ["账号管理", "管理直播平台的登录与投稿授权。"],
  settings: ["工作台设置", "为你的创作流程，配置合适的 AI 服务。"],
};

function App() {
  const locale = useLocale();
  const [appearance, setAppearance] = usePersisted("ui.appearance", "light");
  useEffect(() => { document.documentElement.dataset.appearance = appearance; }, [appearance]);
  const [tab, setTab] = useState<Tab>("danmaku");
  const [visited, setVisited] = useState<Set<Tab>>(() => new Set(["danmaku"]));
  const selectTab = (next: Tab) => {
    setVisited((prev) => new Set([...prev, next]));
    setTab(next);
  };
  const [guideError, setGuideError] = useState<string | null>(null);
  const [aiKind, setAiKind] = useState<ServiceKind>("text");
  useEffect(() => {
    const open = (event: Event) => { setAiKind((event as CustomEvent<ServiceKind>).detail ?? "text"); selectTab("settings"); };
    window.addEventListener("open-ai-settings", open);
    return () => window.removeEventListener("open-ai-settings", open);
  }, []);
  useEffect(() => {
    void import("./youtube/service").then((m) => m.startYoutubeBridge()).catch(console.error);
  }, []);

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="brand"><span className="brand-mark"><Icon name="wave" size={24} /></span><div><strong>VTB<span>Toolkit</span></strong><small>CREATOR WORKSPACE</small></div></div>
        <nav className="sidebar-nav" data-testid="tabs" aria-label={t("工作区导航")}>
          {GROUPS.map((group) => <div className="nav-group" key={group.label}>
            <p className="nav-caption">{t(group.label)}</p>
            {group.tabs.map((id) => TABS.find((item) => item.id === id)!).map((item) => <button
              key={item.id} data-testid={`tab-${item.id}`} className={tab === item.id ? "nav-item active" : "nav-item"}
              aria-label={translate(item.label)} title={translate(item.label)} aria-current={tab === item.id ? "page" : undefined}
              aria-controls={`page-${item.id}`} onClick={() => selectTab(item.id)}
            ><Icon name={item.id} /><span>{translate(item.label)}</span>{tab === item.id && <span className="nav-indicator" />}</button>)}
          </div>)}
        </nav>
        <div className="sidebar-note"><Icon name="bookmark" size={18} /><span>{t("专注创作，留住精彩。")}</span></div>
      </aside>
      <div className="workspace">
      <header className="workspace-toolbar">
        <span className="workspace-breadcrumb">{t("创作工作台")}<span>/</span><strong>{t(PAGE_COPY[tab][0])}</strong></span>
        <div className="toolbar-actions">
        <LanguageSwitcher />
        <button className="icon-button" aria-label={t(appearance === "dark" ? "切换浅色模式" : "切换深色模式")} title={t(appearance === "dark" ? "切换浅色模式" : "切换深色模式")} onClick={() => setAppearance(appearance === "dark" ? "light" : "dark")}><Icon name={appearance === "dark" ? "sun" : "moon"} size={18} /></button>
        <button className="guide-button" onClick={() => {
          setGuideError(null);
          const url = new URL(`/guide/index.html?lang=${locale}`, window.location.href).href;
          if (!("__TAURI_INTERNALS__" in window)) window.open(url, "_blank", "noopener");
          else void invoke<string>("guide_open").then((base) => openUrl(`${base}?lang=${locale}`)).catch((error) => setGuideError(String(error)));
        }}><Icon name="help" size={17} /><span>{t("使用教程")}</span></button>
        </div>
      </header>
      <main className="workspace-content">
      <div className="page-heading"><div><p className="eyebrow">{t(GROUPS.find((group) => group.tabs.includes(tab))!.label)}</p><h1>{t(PAGE_COPY[tab][0])}</h1><p className="page-description">{t(PAGE_COPY[tab][1])}</p></div><span className="page-emblem"><Icon name={tab} size={30} /></span></div>
      {guideError && <p role="alert" className="error">{t("教程打开失败: {0}", tm(guideError))}</p>}
      {TABS.filter(({ id }) => visited.has(id)).map(({ id, label }) => (
        <section key={id} id={`page-${id}`} hidden={tab !== id} aria-label={translate(label)}>
          {id === "rooms" && <RoomsPanel />}
          {id === "danmaku" && <DanmakuPanel />}
          {id === "recorder" && <RecorderPanel />}
          {id === "subtitle" && <SubtitlePanel />}
          {id === "offline" && <OfflinePanel />}
          {id === "review" && <ReviewPanel />}
          {id === "hotwords" && <HotwordsPanel />}
          {id === "obs" && <ObsPanel />}
          {id === "account" && <><LoginPanel /><YoutubeUpload /></>}
          {id === "settings" && <AiSettingsPanel initialKind={aiKind} />}
        </section>
      ))}
      </main>
      </div>
    </div>
  );
}

export default App;
