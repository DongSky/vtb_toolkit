import { t, tm, sourceText, number, useLocale } from "../i18n";
import { useEffect, useRef, useState } from "react";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { usePersisted } from "../hooks/usePersisted";
import WordCloud from "./WordCloud";
import YoutubeUpload from "./YoutubeUpload";
import CoverPanel from "./CoverPanel";

interface Curve {
  window_ms: number;
  total_ms: number;
  density: number[] | null;
  keyword: number[] | null;
  gift: number[] | null;
  audio: number[] | null;
}

interface HighlightItem {
  start_ms: number;
  end_ms: number;
  score: number;
  reason: string;
  title: string | null;
}

interface ReviewData {
  signals: Curve | null;
  highlights: HighlightItem[];
  clips: string[];
  video: string | null;
}

interface TimelineMarker {
  at_ms: number;
  kind: "auto" | "manual";
  source: string;
  note: string | null;
}

interface TimelineEvent {
  at_ms: number;
  kind: string;
  label: string;
}

interface TimelineData {
  markers: TimelineMarker[];
  events: TimelineEvent[];
}

function fmt(ms: number): string {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Normalize an array to 0..1 (max-based). */
export function norm(v: number[] | null): number[] {
  if (!v || v.length === 0) return [];
  const max = v.reduce((peak, x) => Number.isFinite(x) ? Math.max(peak, x) : peak, 1e-9);
  return v.map((x) => Number.isFinite(x) ? Math.max(0, x) / max : 0);
}

export default function ReviewPanel() {
  const locale = useLocale();
  const [dir, setDir] = usePersisted("review.dir", "");
  const [accurateCut, setAccurateCut] = usePersisted("review.accurateCut", true);
  const [data, setData] = useState<ReviewData | null>(null);
  const [loadedDir, setLoadedDir] = useState("");
  const [loading, setLoading] = useState(false);
  const loadVersion = useRef(0);
  const [error, setError] = useState<string | null>(null);
  const [sel, setSel] = useState<{ start: number; end: number } | null>(null);
  const [cursor, setCursor] = useState<number | null>(null);
  const [exportMsg, setExportMsg] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [report, setReport] = useState<Record<string, unknown> | null>(null);
  const [reportMsg, setReportMsg] = useState<string | null>(null);
  const [uploadMsg, setUploadMsg] = useState<string | null>(null);
  const [youtubeFile, setYoutubeFile] = useState<string | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [previewError, setPreviewError] = useState(false);
  const [timeline, setTimeline] = useState<TimelineData | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const dragStart = useRef<number | null>(null);

  const load = async (requestedDir = dir) => {
    const version = ++loadVersion.current;
    setLoading(true);
    setError(null);
    setData(null);
    setSel(null);
    setPreview(null);
    setCursor(null);
    setTimeline(null);
    setReport(null);
    setReportMsg(null);
    setUploadMsg(null);
    setYoutubeFile(null);
    setPreviewError(false);
    try {
      const next = await invoke<ReviewData>("review_load", { dir: requestedDir });
      if (version !== loadVersion.current) return;
      setLoadedDir(requestedDir);
      setData(next);
      const [stats, markers] = await Promise.allSettled([
        invoke<Record<string, unknown>>("stats_report", { sessionDir: requestedDir }),
        invoke<TimelineData>("marker_timeline", { dir: requestedDir }),
      ]);
      if (version !== loadVersion.current) return;
      setReport(stats.status === "fulfilled" ? stats.value ?? null : null);
      setTimeline(markers.status === "fulfilled" ? markers.value ?? null : null);
    } catch (e) {
      if (version === loadVersion.current) setError(String(e));
    } finally {
      if (version === loadVersion.current) setLoading(false);
    }
  };

  const uploadClip = async (file: string) => {
    setUploadMsg("上传中…");
    try {
      const r = await invoke<{ ok: boolean; output: string }>("biliup_upload", {
        file,
        title: `【切片】${file.split(/[\\/]/).pop()}`,
        tags: ["虚拟主播", "切片"],
      });
      setUploadMsg(r.ok ? "投稿成功" : `投稿失败: ${r.output.slice(0, 300)}`);
    } catch (e) {
      setUploadMsg(String(e));
    }
  };

  const exportReport = async () => {
    try {
      const files = await invoke<string[]>("stats_export", { sessionDir: loadedDir, locale });
      setReportMsg(`已导出: ${files.join(", ")}`);
    } catch (e) {
      setReportMsg(String(e));
    }
  };

  // Draw the 高能进度条 whenever data/selection change.
  useEffect(() => {
    const canvas = canvasRef.current;
    const curve = data?.signals;
    if (!canvas || !curve || !Number.isFinite(curve.total_ms) || curve.total_ms <= 0) return;
    const ctx = canvas.getContext?.("2d");
    if (!ctx) return;
    const W = canvas.width;
    const H = canvas.height;
    ctx.clearRect(0, 0, W, H);

    // Highlight regions (behind curves).
    ctx.fillStyle = "rgba(255,140,0,0.25)";
    for (const h of data!.highlights) {
      const x0 = (h.start_ms / curve.total_ms) * W;
      const x1 = (h.end_ms / curve.total_ms) * W;
      ctx.fillRect(x0, 0, Math.max(x1 - x0, 2), H);
    }

    const drawCurve = (values: number[], color: string) => {
      if (!values.length) return;
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      values.forEach((v, i) => {
        const x = (Math.min((i + 0.5) * curve.window_ms, curve.total_ms) / curve.total_ms) * W;
        const y = H - v * (H - 4) - 2;
        i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
      });
      ctx.stroke();
    };
    drawCurve(norm(curve.density), "#e53935"); // 弹幕密度: 红
    drawCurve(norm(curve.audio), "#1e88e5"); // 音频能量: 蓝

    // 打点 + SC/舰长/开播 tick marks (full-height thin lines + top dots).
    const drawTick = (ms: number, color: string) => {
      const x = (ms / curve.total_ms) * W;
      ctx.strokeStyle = color;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, H);
      ctx.stroke();
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(x, 5, 3, 0, Math.PI * 2);
      ctx.fill();
    };
    for (const ev of timeline?.events ?? []) {
      drawTick(
        ev.at_ms,
        ev.kind === "super_chat"
          ? "#fdd835" // SC: 黄
          : ev.kind === "guard_buy"
            ? "#8e24aa" // 舰长: 紫
            : "#9e9e9e", // 开播/下播: 灰
      );
    }
    for (const m of timeline?.markers ?? []) {
      drawTick(m.at_ms, m.kind === "manual" ? "#00c853" : "#ff8f00"); // 手动: 绿, 自动: 橙
    }

    // Selection overlay.
    if (sel) {
      ctx.fillStyle = "rgba(94,156,230,0.3)";
      const x0 = (sel.start / curve.total_ms) * W;
      const x1 = (sel.end / curve.total_ms) * W;
      ctx.fillRect(Math.min(x0, x1), 0, Math.abs(x1 - x0), H);
    }
    if (cursor != null) {
      ctx.strokeStyle = "#a855f7";
      ctx.lineWidth = 2;
      const x = Math.max(0, Math.min(1, cursor / curve.total_ms)) * W;
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke();
    }
  }, [data, sel, timeline, cursor]);

  const posFromEvent = (e: React.MouseEvent): number | null => {
    const canvas = canvasRef.current;
    const curve = data?.signals;
    if (!canvas || !curve || !Number.isFinite(curve.total_ms) || curve.total_ms <= 0) return null;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0) return null;
    const frac = (e.clientX - rect.left) / rect.width;
    return Math.round(Math.max(0, Math.min(1, frac)) * curve.total_ms);
  };

  const exportSel = async () => {
    if (!sel || !data?.video || exporting) return;
    setExporting(true);
    setExportMsg(null);
    try {
      const out = await invoke<string>("clip_export", {
        input: data.video,
        outputDir: `${loadedDir}/clips`,
        startMs: Math.min(sel.start, sel.end),
        endMs: Math.max(sel.start, sel.end),
        reencode: accurateCut,
      });
      setExportMsg(`已导出: ${out}`);
      void load(loadedDir);
    } catch (e) {
      setExportMsg(`导出失败: ${e}`);
    } finally {
      setExporting(false);
    }
  };

  // Built-in preview player: play a recording/clip in-app via the asset
  // protocol (no external player round-trip).
  const openPreview = (path: string) => {
    setPreviewError(false);
    setPreview((prev) => {
      const src = convertFileSrc(path);
      return prev === src ? null : src;
    });
  };

  const seek = (ms: number) => {
    setCursor(ms);
    if (data?.video) {
      setPreviewError(false);
      setPreview(convertFileSrc(data.video));
      if (videoRef.current && preview === convertFileSrc(data.video)) videoRef.current.currentTime = ms / 1000;
    }
  };

  // Clicking the timeline while the main video is open seeks the player.
  useEffect(() => {
    if (
      cursor != null &&
      videoRef.current &&
      data?.video &&
      preview === convertFileSrc(data.video)
    ) {
      videoRef.current.currentTime = cursor / 1000;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cursor, preview, data?.video]);

  return (
    <div className="panel" data-testid="review-panel">
      <h2>{t("录播复盘（高能进度条）")}</h2>
      <div className="form-row">
        <input
          data-testid="review-dir"
          placeholder={t("录制会话目录或离线处理输出目录")}
          value={dir}
          onChange={(e) => setDir(e.target.value)}
          style={{ flex: 1 }}
        />
        <button data-testid="review-load" disabled={!dir.trim() || loading} onClick={() => void load()}>
          {loading ? t("加载中…") : t("加载")}{" "}</button>
      </div>
      {error && (
        <div className="error" data-testid="review-error">
          {tm(error)}
        </div>
      )}
      {data && (
        <>
          <p className="hint">{t("当前复盘目录：{0}", loadedDir)}</p>
          {(!data.signals || data.signals.total_ms <= 0) && <p role="status">{t("尚无时间轴分析数据，请先运行离线处理；已有视频仍可预览。")}</p>}
          {data.signals && data.signals.total_ms > 0 && <>
          <p className="login-note">
            {t("红=弹幕密度 蓝=音频能量 橙色块=检出高能片段 绿线=手动打点 橙线=自动打点 黄线=SC 紫线=舰长。点击查看时间点，拖选后可导出切片。")}{" "}</p>
          <canvas
            ref={canvasRef}
            aria-label={t("弹幕密度与音频能量时间轴")}
            data-testid="review-canvas"
            width={880}
            height={140}
            style={{ width: "100%", border: "1px solid #8884", borderRadius: 6, cursor: "crosshair" }}
            onMouseDown={(e) => {
              dragStart.current = posFromEvent(e);
            }}
            onMouseUp={(e) => {
              const end = posFromEvent(e);
              const start = dragStart.current;
              dragStart.current = null;
              if (start == null || end == null) return;
              if (Math.abs(end - start) < 500) {
                seek(end);
                setSel(null);
              } else {
                setSel({ start, end });
              }
            }}
          />
          <div className="timeline-scale"><span>0:00</span><span>{fmt(data.signals.total_ms / 2)}</span><span>{fmt(data.signals.total_ms)}</span></div>
          <p className="login-note">{t("曲线分别按各自峰值归一化，用于定位变化，不能直接比较弹幕数量和音量。")}</p>
          <label>{t("定位时间（秒）")} <input type="number" min={0} max={data.signals.total_ms / 1000} step={1} value={Math.round((cursor ?? 0) / 1000)} onChange={(e) => seek(Math.max(0, Math.min(data.signals!.total_ms, Number(e.target.value) * 1000)))} /></label>
          <div className="form-row">
            <label>{t("选区开始（秒）")} <input type="number" min={0} max={data.signals.total_ms / 1000} step={0.1} value={(sel?.start ?? 0) / 1000} onChange={(e) => setSel({ start: Math.max(0, Math.min(data.signals!.total_ms, Number(e.target.value) * 1000)), end: sel?.end ?? data.signals!.total_ms })} /></label>
            <label>{t("选区结束（秒）")} <input type="number" min={0} max={data.signals.total_ms / 1000} step={0.1} value={(sel?.end ?? data.signals.total_ms) / 1000} onChange={(e) => setSel({ start: sel?.start ?? 0, end: Math.max(0, Math.min(data.signals!.total_ms, Number(e.target.value) * 1000)) })} /></label>
          </div>
          <div className="form-row" data-testid="review-readout">
            {cursor != null && <span>{t("时间点:")}{" "}{fmt(cursor)}</span>}
            {sel && (
              <>
                <span data-testid="review-selection">
                  {t("选区:")}{" "}{fmt(Math.min(sel.start, sel.end))} - {fmt(Math.max(sel.start, sel.end))}
                </span>
                <button data-testid="review-export" disabled={exporting || !data.video || sel.start === sel.end} onClick={exportSel}>
                  {exporting ? t("正在导出切片…") : t("导出选区切片")}{" "}</button>
              </>
            )}
          </div>
          <label><input type="checkbox" checked={accurateCut} onChange={(e) => setAccurateCut(e.target.checked)} />{t("精确切片（重编码，较慢）")}</label>
          {!accurateCut && <p className="hint">{t("无损模式按关键帧切分，实际起点和时长可能与选区不同。")}</p>}
          </>}
          {exportMsg && <div data-testid="review-export-msg">{tm(exportMsg)}</div>}
          {data.video && (
            <div className="form-row">
              <button
                data-testid="review-preview-video"
                onClick={() => openPreview(data.video!)}
              >
                {preview === convertFileSrc(data.video)
                  ? t("关闭预览")
                  : t("预览录播")}
              </button>
              <button
                data-testid="review-proxy"
                onClick={async () => {
                  setExportMsg(sourceText("代理副本生成中（重编码，需要一些时间）…"));
                  try {
                    const out = await invoke<string>("proxy_generate", {
                      input: data.video,
                    });
                    setExportMsg(sourceText("代理副本已生成: {0}", out));
                  } catch (e) {
                    setExportMsg(sourceText("代理生成失败: {0}", e));
                  }
                }}
              >
                {t("生成 720p 代理副本")}{" "}</button>
            </div>
          )}
          {preview && (
            <video
              ref={videoRef}
              data-testid="review-player"
              src={preview}
              controls
              onError={() => setPreviewError(true)}
              onLoadedMetadata={() => {
                if (cursor != null && data.video && preview === convertFileSrc(data.video) && videoRef.current) videoRef.current.currentTime = cursor / 1000;
              }}
              style={{ width: "100%", borderRadius: 6, background: "#000" }}
            />
          )}
          {previewError && <p role="alert" className="error">{t("无法预览此视频。可尝试生成 720p 代理副本，或使用外部播放器检查文件。")}</p>}
          <h3>{t("高能片段（{0}）", data.highlights.length)}</h3>
          {(data.highlights.length > 0 ||
            (timeline?.markers.length ?? 0) > 0) && (
            <div className="form-row">
              {data.highlights.length > 0 && (
                <button
                  data-testid="review-edl-export"
                  onClick={async () => {
                    try {
                      const out = await invoke<string>("edl_export", { dir: loadedDir });
                      setExportMsg(sourceText("EDL 已导出: {0}", out));
                    } catch (e) {
                      setExportMsg(sourceText("EDL 导出失败: {0}", e));
                    }
                  }}
                >
                  {t("导出剪辑工程 (EDL)")}{" "}</button>
              )}
              <button
                data-testid="review-ts-export"
                onClick={async () => {
                  try {
                    const out = await invoke<string>("timestamps_export", { dir: loadedDir });
                    setExportMsg(sourceText("时间戳清单已导出: {0}", out));
                  } catch (e) {
                    setExportMsg(sourceText("时间戳导出失败: {0}", e));
                  }
                }}
              >
                {t("导出时间戳清单")}{" "}</button>
              {(data.highlights.length > 0 || (timeline?.markers.length ?? 0) > 0) && (
                <>
                  <button
                    data-testid="review-fcpxml-export"
                    onClick={async () => {
                      try {
                        const out = await invoke<string>("fcpxml_export", { dir: loadedDir });
                        setExportMsg(sourceText("FCPXML 已导出: {0}", out));
                      } catch (e) {
                        setExportMsg(sourceText("FCPXML 导出失败: {0}", e));
                      }
                    }}
                  >
                    {t("导出 FCPXML (达芬奇/FCP)")}{" "}</button>
                  <button
                    data-testid="review-jianying-export"
                    disabled={data.highlights.length === 0}
                    onClick={async () => {
                      try {
                        const out = await invoke<string>("jianying_export", { dir: loadedDir });
                        setExportMsg(sourceText("剪映草稿已导出: {0}（复制到剪映草稿目录）", out));
                      } catch (e) {
                        setExportMsg(sourceText("剪映导出失败: {0}", e));
                      }
                    }}
                  >
                    {t("导出剪映草稿")}{" "}</button>
                  <button
                    data-testid="review-bundle-export"
                    onClick={async () => {
                      try {
                        const r = await invoke<{ dir: string; files: string[] }>(
                          "asset_bundle_export",
                          { dir: loadedDir },
                        );
                        setExportMsg(sourceText("素材包已导出 ({0} 个文件): {1}", r.files.length, r.dir));
                      } catch (e) {
                        setExportMsg(sourceText("素材包导出失败: {0}", e));
                      }
                    }}
                  >
                    {t("导出素材包")}{" "}</button>
                </>
              )}
            </div>
          )}
          <ul data-testid="review-highlights">
            {data.highlights.map((h, i) => (
              <li key={i}>
                <button className="timeline-link" onClick={() => seek(h.start_ms)}>[{fmt(h.start_ms)}-{fmt(h.end_ms)}{t("] 分数")}{" "}{h.score.toFixed(2)} — {h.title ?? h.reason}</button>
              </li>
            ))}
          </ul>
          {timeline &&
            (timeline.markers.length > 0 || timeline.events.length > 0) && (
              <>
                <h3>
                  {t("打点与事件（{0}）", timeline.markers.length + timeline.events.length)}{" "}</h3>
                <ul data-testid="review-markers">
                  {[
                    ...timeline.markers.map((m) => ({
                      at_ms: m.at_ms,
                      label: `${m.kind === "manual" ? t("⏱ 打点") : t("⚡ 自动")}${m.note ? ` ${m.kind === "auto" ? tm(m.note) : m.note}` : ""}`,
                    })),
                    ...timeline.events.map((ev) => ({
                      at_ms: ev.at_ms,
                      label:
                        ev.kind === "super_chat"
                          ? `💰 ${ev.label}`
                          : ev.kind === "guard_buy"
                            ? `⚓ ${ev.label}`
                            : `● ${tm(ev.label)}`,
                    })),
                  ]
                    .sort((a, b) => a.at_ms - b.at_ms)
                    .map((item, i) => (
                      <li key={i}>
                        <button className="timeline-link" onClick={() => seek(item.at_ms)}>[{fmt(item.at_ms)}] {item.label}</button>
                      </li>
                    ))}
                </ul>
              </>
            )}
          {report != null && (
            <div data-testid="review-report">
              <h3>{t("场次报告")}</h3>
              <p>
                {t("弹幕 {0} 条 / 独立发言 {1} 人 / ", number(Number(report.danmaku_count)), number(Number(report.unique_chatters)))}{report.revenue_by_currency ? Object.entries(report.revenue_by_currency as Record<string, number>).map(([currency, amount]) => `${currency} ${number(amount, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`).join(" / ") || t("暂无公开金额") : `CNY ${Number(report.revenue_total ?? 0).toFixed(2)}`}
                {Number(report.unpriced_paid_events) > 0 && t(" / 另有 {0} 条付费或会员事件的币种/金额未公开", report.unpriced_paid_events)}
              </p>
              <button data-testid="review-report-export" onClick={exportReport}>
                {t("导出报告 (Markdown + SC CSV)")}{" "}</button>
              {reportMsg && <p style={{ fontSize: 12 }}>{tm(reportMsg)}</p>}
              {Array.isArray(report.word_freq) &&
                (report.word_freq as [string, number][]).length > 0 && (
                  <>
                    <h4>{t("弹幕热词")}</h4>
                    <WordCloud words={report.word_freq as [string, number][]} />
                  </>
                )}
              {Array.isArray(report.top_chatters) &&
                (report.top_chatters as [string, number][]).length > 0 && (
                  <>
                    <h4>{t("发言榜")}</h4>
                    <ol data-testid="review-top-chatters" className="top-chatters">
                      {(report.top_chatters as [string, number][])
                        .slice(0, 10)
                        .map(([name, n], index) => (
                          <li key={`${name}-${index}`}>
                            {name} <span className="hint">{n}</span>
                          </li>
                        ))}
                    </ol>
                  </>
                )}
            </div>
          )}
          {youtubeFile && <><YoutubeUpload key={youtubeFile} file={youtubeFile} /><button onClick={() => setYoutubeFile(null)}>{t("关闭投稿表单")}</button></>}
          {uploadMsg && <div data-testid="upload-msg">{tm(uploadMsg)}</div>}
          <CoverPanel key={loadedDir} dir={loadedDir} />
          <h3>{t("已有切片（{0}）", data.clips.length)}</h3>
          <ul>
            {data.clips.map((c) => (
              <li key={c} style={{ fontSize: 12 }}>
                {c}{" "}
                <button
                  data-testid="clip-preview"
                  style={{ fontSize: 11, padding: "1px 6px" }}
                  onClick={() => openPreview(c)}
                >
                  {t("预览")}{" "}</button>{" "}
                <button
                  data-testid={`clip-upload`}
                  style={{ fontSize: 11, padding: "1px 6px" }}
                  onClick={() => uploadClip(c)}
                >
                  {t("投稿 Bilibili")}{" "}</button>
                <button onClick={() => setYoutubeFile(c)}>{t("投稿 YouTube")}</button>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
