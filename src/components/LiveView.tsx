import { ArrowsIn, ArrowsOut, Camera as CameraIcon, PictureInPicture, SpeakerHigh, SpeakerSlash, VideoCameraSlash } from "@phosphor-icons/react";
import type HlsInstance from "hls.js";
import { useEffect, useMemo, useRef, useState } from "react";
import type React from "react";
import { rewindAPI } from "../lib/api";
import { cameraLabel, cameraLimit, resolveCameraSelection, resolveFullCameraSelection } from "../lib/camera.js";
import { localizeMessage, useLanguage } from "../lib/i18n";
import { pipMode, reportDisplayRequest, safeStorageGet, safeStorageSet, toggleAudible } from "../lib/interaction.js";
import { canOpenVideoFullscreen, openVideoFullscreen, useImmersive } from "../lib/immersive";
import type { LiveCamera, LiveCapability } from "../lib/types";

type Layout = "grid" | "wide" | "primary" | "quad" | "single";
type Quality = "low" | "high";
type LiveState = "connecting" | "live" | "degraded" | "reconnecting" | "offline" | "stale" | "unsupported" | "forbidden" | "unavailable";
type SavedLayout = { version: 1; layout: Layout; primary: string; order: string[] };

const storageKey = "shinobi-rewind:live-layout:v1";
const layoutPresets = [
  ["grid", "3×2", "3×2", 6],
  ["wide", "4×2", "4×2", cameraLimit],
  ["primary", "주+5", "Primary + 5", cameraLimit],
  ["quad", "2×2", "2×2", 4],
  ["single", "1대", "Single", 1],
] as const;
const emptyCapability: LiveCapability = { available: false, transport: null, lowQuality: false, message: "실시간 스트림 확인 중" };
const stateLabelKO: Record<LiveState, string> = {
  connecting: "연결 중", live: "LIVE", degraded: "저대역폭/지연", reconnecting: "재연결 중",
  offline: "오프라인", stale: "화면 정지", unsupported: "재생 형식 미지원", forbidden: "스트림 권한 없음", unavailable: "스트림 미구성",
};
const stateLabelEN: Record<LiveState, string> = {
  connecting: "Connecting", live: "LIVE", degraded: "Low bandwidth / delayed", reconnecting: "Reconnecting",
  offline: "Offline", stale: "Frozen", unsupported: "Unsupported format", forbidden: "Stream access denied", unavailable: "Stream unavailable",
};
const browserStorage = () => { try { return window.localStorage; } catch { return null; } };

function loadLayout(): SavedLayout | null {
  try {
    const value = JSON.parse(safeStorageGet(browserStorage(), storageKey) || "null") as SavedLayout | null;
    return value?.version === 1 && typeof value.primary === "string" && layoutPresets.some(([layout]) => layout === value.layout) && Array.isArray(value.order) && value.order.every((id) => typeof id === "string") ? value : null;
  } catch { return null; }
}

export function LiveView({ selected, onSelect, onRecorded, onNotice }: { selected: string[]; onSelect: (ids: string[]) => void; onRecorded: (camera: string, at: string) => void; onNotice: (message: string) => void }) {
  const { language, text } = useLanguage();
  const saved = useMemo(loadLayout, []);
  const [capability, setCapability] = useState(emptyCapability);
  const [cameras, setCameras] = useState<LiveCamera[]>([]);
  const [failed, setFailed] = useState(false);
  const [listReady, setListReady] = useState(false);
  const [phone, setPhone] = useState(() => window.matchMedia("(max-width: 640px)").matches);
  const [layoutChoice, setLayout] = useState<Layout | null>(null);
  const [primary, setPrimary] = useState(saved?.primary || "");
  const [order, setOrder] = useState<string[]>(saved?.order || []);
  const [audible, setAudible] = useState<string | null>(null);
  const [statuses, setStatuses] = useState<Record<string, LiveState>>({});
  const [retryAll, setRetryAll] = useState(0);
  const [quality, setQuality] = useState<Quality>("low");
  const [pageVisible, setPageVisible] = useState(() => document.visibilityState !== "hidden");
  const gridRef = useRef<HTMLDivElement | null>(null);
  const refreshController = useRef<AbortController | null>(null);

  const refresh = () => {
    refreshController.current?.abort();
    const controller = new AbortController();
    refreshController.current = controller;
    setFailed(false);
    void rewindAPI.liveCapabilities(controller.signal).then(setCapability).catch(() => {
      if (controller.signal.aborted) return;
      setFailed(true);
      setCapability({ available: false, transport: null, lowQuality: false, message: "실시간 스트림 정보를 불러오지 못했습니다." });
    });
    void rewindAPI.liveCameras(controller.signal).then((next) => { setCameras(next); setListReady(true); }).catch(() => {
      if (controller.signal.aborted) return;
      setFailed(true); setCameras([]); setListReady(true);
    });
  };

  useEffect(() => { refresh(); return () => refreshController.current?.abort(); }, []);
  useEffect(() => {
    const update = () => setPageVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);

  useEffect(() => {
    const query = window.matchMedia("(max-width: 640px)");
    const update = () => setPhone(query.matches);
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);

  const scoped = useMemo(() => {
    const ids = resolveFullCameraSelection(cameras, selected);
    const byID = new Map(cameras.map((camera) => [camera.id, camera]));
    const allowed = new Set(ids);
    return [...new Set([...order, ...ids])].flatMap((id) => {
      const camera = allowed.has(id) ? byID.get(id) : undefined;
      return camera ? [camera] : [];
    });
  }, [cameras, order, selected]);
  const wideScope = scoped.length === cameraLimit;
  const preferredLayout = layoutChoice ?? (phone ? "single" : wideScope ? "wide" : saved?.layout ?? "grid");
  const layout = preferredLayout === "wide" && !wideScope ? "grid" : preferredLayout;

  const changeLayout = (next: Layout) => {
    if (next === "wide" && !wideScope) {
      onSelect(resolveCameraSelection(cameras, [...selected, ...cameras.map((camera) => camera.id)], cameraLimit));
    }
    setLayout(next);
  };

  useEffect(() => {
    if (!scoped.length) { setPrimary(""); return; }
    if (!scoped.some((camera) => camera.id === primary)) setPrimary(scoped[0].id);
  }, [primary, scoped]);

  useEffect(() => {
    if (!primary) return;
    const nextOrder = [primary, ...scoped.filter((camera) => camera.id !== primary).map((camera) => camera.id)];
    if (!safeStorageSet(browserStorage(), storageKey, JSON.stringify({ version: 1, layout, primary, order: nextOrder } satisfies SavedLayout))) onNotice(text("실시간 레이아웃을 저장할 수 없습니다.", "Could not save the live layout."));
  }, [layout, onNotice, primary, scoped]);

  const ordered = useMemo(() => {
    const main = scoped.find((camera) => camera.id === primary) || scoped[0];
    return main ? [main, ...scoped.filter((camera) => camera.id !== main.id)] : [];
  }, [primary, scoped]);
  const visible = ordered.slice(0, layoutPresets.find(([value]) => value === layout)?.[3]);
  const liveCount = visible.filter((camera) => statuses[camera.id] === "live").length;
  const promote = (camera: string) => { if (!scoped.some((item) => item.id === camera)) onSelect(resolveCameraSelection(cameras, [camera, ...scoped.map((item) => item.id)])); setPrimary(camera); setOrder((current) => [camera, ...current.filter((id) => id !== camera)]); };
  const moveFocus = (event: React.KeyboardEvent<HTMLElement>, index: number) => {
    if (event.target !== event.currentTarget) return;
    const columns = gridRef.current ? getComputedStyle(gridRef.current).gridTemplateColumns.split(" ").length : 1;
    const delta = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : event.key === "ArrowUp" ? -columns : event.key === "ArrowDown" ? columns : 0;
    const next = event.key === "Home" ? 0 : event.key === "End" ? visible.length - 1 : Math.max(0, Math.min(visible.length - 1, index + delta));
    if (delta || event.key === "Home" || event.key === "End") { event.preventDefault(); gridRef.current?.querySelectorAll<HTMLElement>("[data-live-card]")[next]?.focus(); }
  };
  const playAll = () => {
    const videos = [...(gridRef.current?.querySelectorAll("video") || [])];
    if (!videos.length) return;
    const starts = videos.map((video) => video.play());
    void Promise.allSettled(starts).then((results) => {
      if (results.some((result) => result.status === "rejected")) {
        setRetryAll((value) => value + 1);
        onNotice(text("일부 카메라를 다시 연결합니다.", "Reconnecting some cameras."));
      }
    });
  };

  const active = ordered[0];
  return <section className="live-view" aria-label={text("실시간 관제", "Live monitoring")}>
    <div className="live-toolbar">
      <div className="live-heading"><h1>{text("실시간 관제", "Live monitoring")}</h1><p><b>{liveCount}/{visible.length}</b> {text("표시 중인 카메라 연결됨", "visible cameras live")}{active ? ` · ${text("선택", "Selected")} ${cameraLabel(active).title}` : ""}</p>{!capability.available && listReady && <small className="live-list-description">{localizeMessage(capability.message, language)}</small>}</div>
      <div className="live-phone-layout layout-presets" role="group" aria-label={text("보기 방식", "View mode")}>
        <button type="button" className={layout === "single" ? "active" : ""} aria-pressed={layout === "single"} onClick={() => changeLayout("single")}>{text("한 대", "One camera")}</button>
        <button type="button" className={layout !== "single" ? "active" : ""} aria-pressed={layout !== "single"} onClick={() => changeLayout(wideScope ? "wide" : "grid")}>{text("여러 대", "Multi-camera")}</button>
      </div>
      <details className="live-preferences"><summary>{text("보기 설정", "View settings")}</summary><div className="live-preference-panel">
      <div className="layout-presets live-desktop-layout" aria-label={text("실시간 레이아웃", "Live layout")}>
        {layoutPresets.filter(([value]) => (value !== "wide" || cameras.length >= cameraLimit) && (value !== "grid" || !wideScope)).map(([value, ko, en]) => <button type="button" className={layout === value ? "active" : ""} aria-pressed={layout === value} onClick={() => changeLayout(value)} key={value}>{value === "primary" && wideScope ? text("주+6", "Primary + 6") : text(ko, en)}</button>)}
      </div>
      <div className="layout-presets" aria-label={text("실시간 화질", "Live quality")}>
        {([['low', '저화질', 'Low'], ['high', '고화질', 'High']] as const).map(([value, ko, en]) => <button type="button" className={quality === value ? "active" : ""} aria-pressed={quality === value} onClick={() => setQuality(value)} key={value}>{text(ko, en)}</button>)}
      </div>
      {!capability.lowQuality && capability.available && <small>{text("저대역폭 스트림 미구성 · 고화질 fallback", "Low-bandwidth stream unavailable · using high quality")}</small>}
      {capability.available && <button type="button" className="ghost" onClick={playAll}>{text("전체 재생", "Play all")}</button>}
      </div></details>
      {failed && <button type="button" className="ghost" onClick={refresh}>{text("목록 다시 확인", "Reload list")}</button>}
      {cameras.length > 1 && <div className="live-camera-picker" role="group" aria-label={text("카메라 바로 선택", "Select camera")}>
        {cameras.map((camera) => {
          const shown = visible.some((item) => item.id === camera.id);
          const status = shown ? statuses[camera.id] ?? "connecting" : undefined;
          const label = cameraLabel(camera);
          return <button key={camera.id} type="button" className={camera.id === active?.id ? "active" : ""} aria-pressed={camera.id === active?.id} onClick={() => promote(camera.id)}>
            {status && <span className={`live-dot state-${status}`} aria-hidden="true" />}<span>{label.title}</span>{status && <small>{(language === "ko" ? stateLabelKO : stateLabelEN)[status]}</small>}
          </button>;
        })}
      </div>}
    </div>
    <div ref={gridRef} className={`live-grid live-${layout}${wideScope ? " seven-cameras" : ""}`} aria-label={text("실시간 카메라 그리드", "Live camera grid")}>
      {visible.map((camera, index) => <LiveTile key={camera.id} camera={camera} primary={camera.id === primary} preferHlsJS={visible.length === cameraLimit} quality={capability.lowQuality ? quality : "high"} retryAll={retryAll} enabled={pageVisible && capability.available && capability.transport === "hls"} disabledState={capability.available ? "connecting" : "unavailable"} audible={audible === camera.id} onAudible={() => setAudible((current) => toggleAudible(current, camera.id, camera.hasAudio))} onPrimary={() => promote(camera.id)} onRecorded={onRecorded} onState={(state) => setStatuses((current) => current[camera.id] === state ? current : { ...current, [camera.id]: state })} onNotice={onNotice} onKeyDown={(event) => moveFocus(event, index)} />)}
      {!visible.length && <div className="empty-cameras"><CameraIcon size={32} aria-hidden="true" /><b>{failed ? text("실시간 카메라 목록 확인 불가", "Live camera list unavailable") : listReady ? text("표시할 카메라가 없습니다.", "No cameras to display.") : text("실시간 카메라를 불러오는 중", "Loading live cameras")}</b><small>{localizeMessage(capability.message, language)}</small></div>}
    </div>
  </section>;
}

function LiveTile({ camera, primary, preferHlsJS, quality, retryAll, enabled, disabledState, audible, onAudible, onPrimary, onRecorded, onState, onNotice, onKeyDown }: {
  camera: LiveCamera; primary: boolean; preferHlsJS: boolean; quality: Quality; retryAll: number; enabled: boolean; disabledState: "connecting" | "unavailable"; audible: boolean;
  onAudible: () => void; onPrimary: () => void; onRecorded: (camera: string, at: string) => void;
  onState: (state: LiveState) => void; onNotice: (message: string) => void; onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => void;
}) {
  const { language, text } = useLanguage();
  const [state, setState] = useState<LiveState>(enabled ? "connecting" : disabledState);
  const [retry, setRetry] = useState(0);
  const [lastFrameAt, setLastFrameAt] = useState<number | null>(null);
  const [pipActive, setPipActive] = useState(false);
  const cardRef = useRef<HTMLElement | null>(null);
  const immersive = useImmersive(cardRef);
  const fullscreenActive = Boolean(immersive.mode);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const stateRef = useRef<LiveState>(state);
  const lastProgressRef = useRef<number | null>(null);
  const lastCurrentTimeRef = useRef(-1);
  const releaseTimerRef = useRef<number | null>(null);
  const label = cameraLabel(camera);
  const streamQuality: Quality = quality;

  const updateState = (next: LiveState) => { stateRef.current = next; setState(next); onState(next); };

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    if (!enabled) { updateState(disabledState); return; }
    if (releaseTimerRef.current !== null) { window.clearTimeout(releaseTimerRef.current); releaseTimerRef.current = null; }
    let hls: HlsInstance | null = null;
    let cancelled = false;
    let retries = 0;
    const timers: number[] = [];
    const source = rewindAPI.livePlaylist(camera.id, streamQuality);
    lastProgressRef.current = null;
    lastCurrentTimeRef.current = 0;
    const markLive = () => {
      if (video.currentTime <= lastCurrentTimeRef.current + .01) return;
      lastCurrentTimeRef.current = video.currentTime;
      lastProgressRef.current = Date.now();
      retries = 0;
      if (stateRef.current !== "live") { setLastFrameAt(lastProgressRef.current); updateState("live"); }
    };
    updateState("connecting");
    const nativeHls = video.canPlayType("application/vnd.apple.mpegurl");
    const startNative = () => {
      video.src = source;
      void video.play().catch(() => { if (!cancelled) updateState("offline"); });
    };
    if (nativeHls && !preferHlsJS) {
      startNative();
    } else {
      void import("hls.js").then(({ default: Hls, ErrorTypes }) => {
        if (cancelled) return;
        if (!Hls.isSupported()) { if (nativeHls) startNative(); else updateState("unsupported"); return; }
        hls = new Hls({ backBufferLength: 30, liveSyncDurationCount: 2 });
        hls.loadSource(source);
        hls.attachMedia(video);
        hls.on(Hls.Events.MANIFEST_PARSED, () => { void video.play().catch(() => updateState("offline")); });
        hls.on(Hls.Events.ERROR, (_event, data) => {
          if (cancelled || !data.fatal) return;
          const code = data.response?.code;
          if (code === 401 || code === 403) { updateState("forbidden"); return; }
          if (data.type === ErrorTypes.MEDIA_ERROR && retries < 2) { retries += 1; updateState("reconnecting"); hls?.recoverMediaError(); return; }
          if (data.type === ErrorTypes.NETWORK_ERROR && retries < 2) {
            retries += 1; updateState("reconnecting");
            timers.push(window.setTimeout(() => hls?.startLoad(), retries * 1200));
            return;
          }
          updateState(data.type === ErrorTypes.MEDIA_ERROR ? "unsupported" : "offline");
        });
      }).catch(() => { if (!cancelled) { if (nativeHls) startNative(); else updateState("unsupported"); } });
    }
    video.addEventListener("timeupdate", markLive);
    const waiting = () => { if (stateRef.current === "live") updateState("degraded"); };
    const mediaError = () => { if (!hls) updateState("offline"); };
    video.addEventListener("waiting", waiting);
    video.addEventListener("stalled", waiting);
    video.addEventListener("error", mediaError);
    const staleTimer = window.setInterval(() => {
      markLive();
      const last = lastProgressRef.current;
      if (last) setLastFrameAt(last);
      if (last && Date.now() - last > 8000) updateState("stale");
      else if (last && Date.now() - last > 4000) updateState("degraded");
    }, 2000);
    return () => {
      cancelled = true;
      timers.forEach(window.clearTimeout);
      window.clearInterval(staleTimer);
      video.removeEventListener("timeupdate", markLive);
      video.removeEventListener("waiting", waiting);
      video.removeEventListener("stalled", waiting);
      video.removeEventListener("error", mediaError);
      hls?.destroy();
      video.pause(); video.removeAttribute("src");
      releaseTimerRef.current = window.setTimeout(() => { video.load(); releaseTimerRef.current = null; }, 0);
    };
  }, [camera.id, disabledState, enabled, preferHlsJS, retry, retryAll, streamQuality]);

  useEffect(() => { const video = videoRef.current; if (video) video.muted = !audible; }, [audible]);
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const enterPiP = () => setPipActive(true);
    const leavePiP = () => setPipActive(false);
    video.addEventListener("enterpictureinpicture", enterPiP);
    video.addEventListener("leavepictureinpicture", leavePiP);
    return () => { video.removeEventListener("enterpictureinpicture", enterPiP); video.removeEventListener("leavepictureinpicture", leavePiP); };
  }, []);

  const fullscreen = async (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    await (fullscreenActive ? immersive.close() : immersive.open());
  };
  const pictureInPicture = async (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    const video = videoRef.current;
    const mode = pipMode(Boolean(video && state === "live"), Boolean(document.pictureInPictureEnabled && typeof video?.requestPictureInPicture === "function"));
    if (!video || mode === "unavailable") { onNotice(text("재생 중인 실시간 영상이 없어 PiP를 열 수 없습니다.", "PiP requires a playing live stream.")); return; }
    if (mode === "fullscreen") { await immersive.open(); return; }
    await reportDisplayRequest(async () => { if (document.pictureInPictureElement && document.pictureInPictureElement !== video) await document.exitPictureInPicture(); await video.requestPictureInPicture(); }, language === "ko" ? `${label.title}을 브라우저 밖 PiP로 열었습니다.` : `${label.title} opened in Picture-in-Picture.`, text("PiP 요청이 차단되었습니다.", "Picture-in-Picture was blocked."), onNotice);
  };
  const retryStream = (event: React.MouseEvent) => { event.stopPropagation(); setRetry((value) => value + 1); };
  const dimmed = state === "stale" || state === "reconnecting" || state === "offline";

  const stateLabel = language === "ko" ? stateLabelKO : stateLabelEN;
  return <article ref={cardRef} role={immersive.mode === "viewport" ? "dialog" : undefined} aria-modal={immersive.mode === "viewport" ? true : undefined} className={`live-card ${immersive.mode === "viewport" ? "viewport-immersive" : ""} ${primary ? "live-primary" : ""} ${dimmed ? "dimmed" : ""}`} data-live-card={camera.id} tabIndex={0} aria-label={`${label.title} ${stateLabel[state]}${primary ? text(" 주 화면", " primary") : ""}`} onClick={() => { if (!primary) onPrimary(); }} onKeyDown={(event) => { onKeyDown(event); if (event.target === event.currentTarget && !primary && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); onPrimary(); } }}>
    <header><span className={`live-dot state-${state}`} aria-hidden="true" /><b>{label.title}</b>{label.subtitle && <small>{label.subtitle}</small>}<span className={`live-state state-${state}`}>{stateLabel[state]}</span><span className="camera-actions">
      <button className={`camera-action ${audible ? "audible" : ""}`} type="button" disabled={camera.hasAudio !== true} aria-pressed={audible} aria-label={camera.hasAudio === true ? `${label.title} ${audible ? text("소리 끄기", "mute") : text("소리 듣기", "listen")}` : camera.hasAudio === false ? `${label.title} ${text("음성 없음", "no audio")}` : `${label.title} ${text("음성 정보 확인 불가", "audio status unknown")}`} title={camera.hasAudio === true ? text("이 카메라 소리 듣기", "Listen to this camera") : camera.hasAudio === false ? text("음성 없음", "No audio") : text("음성 정보 확인 불가", "Audio status unknown")} onClick={(event) => { event.stopPropagation(); onAudible(); }}>{camera.hasAudio === true ? <SpeakerHigh aria-hidden="true" /> : <SpeakerSlash aria-hidden="true" />}</button>
      <button className="camera-action" type="button" onClick={pictureInPicture} aria-label={`${label.title} PiP`} aria-pressed={pipActive}><PictureInPicture aria-hidden="true" /></button>
      <button className="camera-action live-fullscreen-button" type="button" data-immersive-trigger onClick={fullscreen} aria-label={`${label.title} ${fullscreenActive ? text("전체화면 닫기", "Exit fullscreen") : text("전체화면", "Fullscreen")}`} aria-pressed={fullscreenActive}>{fullscreenActive ? <ArrowsIn aria-hidden="true" /> : <ArrowsOut aria-hidden="true" />}<span>{fullscreenActive ? text("닫기", "Close") : text("확대", "Expand")}</span></button>
    </span></header>
    <div className="live-frame"><video ref={videoRef} muted={!audible} autoPlay playsInline />{state !== "live" && <div className="live-overlay" role="status"><VideoCameraSlash size={primary ? 34 : 24} aria-hidden="true" /><b>{stateLabel[state]}</b>{lastFrameAt && dimmed && <small>{text("마지막 화면", "Last frame")} {new Date(lastFrameAt).toLocaleTimeString("en-GB", { timeZone: "Asia/Seoul", hour12: false })}</small>}{["offline", "stale", "reconnecting"].includes(state) && <button type="button" onClick={retryStream}>{text("다시 연결", "Reconnect")}</button>}</div>}</div>
    <footer>{fullscreenActive && canOpenVideoFullscreen(videoRef.current) && <button type="button" onClick={(event) => { event.stopPropagation(); if (!openVideoFullscreen(videoRef.current)) onNotice(text("영상 전체화면을 열 수 없습니다.", "Could not open video fullscreen.")); }}>{text("영상만 전체화면", "Fullscreen video only")}</button>}<span>{!enabled ? text("스트림 대기", "Stream inactive") : streamQuality === "low" ? text("저화질", "Low quality") : text("고화질", "High quality")}</span><button type="button" disabled={!camera.latestRecordedAt} title={camera.latestRecordedAt ? text("서버가 확인한 최근 녹화로 이동", "Open the latest server-confirmed recording") : text("최근 녹화 시각 확인 불가", "Latest recording time unavailable")} onClick={(event) => { event.stopPropagation(); if (camera.latestRecordedAt) onRecorded(camera.id, camera.latestRecordedAt); }}>{text("최근 녹화", "Latest recording")}</button></footer>
  </article>;
}
