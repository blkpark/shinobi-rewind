import { ArrowsIn, ArrowsOut, Camera as CameraIcon, PictureInPicture, SpeakerHigh, SpeakerSlash, Star, VideoCameraSlash } from "@phosphor-icons/react";
import type React from "react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { cameraLabel, cameraLimit } from "../lib/camera.js";
import { useLanguage } from "../lib/i18n";
import { pipMode, reportDisplayRequest } from "../lib/interaction.js";
import { compactPrimaryLayout, driftTolerance, focusLayout, recordingPreloadPlan, segmentAt, supportsRecordingPreload, videoOffset } from "../lib/playback.js";
import type { Camera, Capability, Segment } from "../lib/types";

type Props = {
  layout: RecordingLayout; cameras: Camera[]; segments: Segment[]; timelinePending: string[]; timelineFailed: string[]; master: number; capability: Capability; focused: string[]; pulses: Record<string, number>;
  primaryCamera: string; onPrimary: (camera: string) => void; seekRevision: number; playing: boolean; rate: number;
  primaryRatio: number; onPrimaryRatio: (ratio: number) => void; onPrimarySyncing: (syncing: boolean) => void; layoutSyncing: boolean; onLayoutSynced: () => void;
  onGroupSyncing?: (syncing: boolean) => void;
  onVisibleCameras?: (ids: string[]) => void;
  videos: React.MutableRefObject<Record<string, HTMLVideoElement>>; onReady: (camera: Camera, video: HTMLVideoElement) => void; onMediaMissing: () => void;
  audibleCamera: string | null; onAudible: (camera: string, hasAudio: boolean | null) => void;
  onFavorite: (camera: string) => void; isFavorite: (camera: string) => boolean; onPiPStatus: (message: string) => void;
  fullscreenCamera: string | null; onFullscreen: (camera: string) => void;
};

export type RecordingLayout = "grid" | "primary" | "quad" | "single";

export function CameraGrid({ layout: recordingLayout, cameras, segments, timelinePending, timelineFailed, master, capability, focused, pulses, primaryCamera, onPrimary, primaryRatio, onPrimaryRatio, onPrimarySyncing, layoutSyncing, onLayoutSynced, onGroupSyncing, onVisibleCameras, seekRevision, playing, rate, videos, onReady, onMediaMissing, audibleCamera, onAudible, onFavorite, isFavorite, onPiPStatus, fullscreenCamera, onFullscreen }: Props) {
  const { text } = useLanguage();
  const [canPreload] = useState(() => {
    const navigation = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
    return supportsRecordingPreload(navigation?.nextHopProtocol);
  });
  const grid = useRef<HTMLDivElement | null>(null);
  const [resizing, setResizing] = useState(false);
  const [compact, setCompact] = useState(false);
  const [readySegments, setReadySegments] = useState<Record<string, string>>({});
  const [mediaFaults, setMediaFaults] = useState<Record<string, string>>({});
  const mediaSettle = useRef<{ generation: string; at: number; closed: boolean } | null>(null);
  const segmentsByCamera = useMemo(() => {
    const grouped = new Map<string, Segment[]>();
    for (const segment of segments) {
      const bucket = grouped.get(segment.cameraId);
      if (bucket) bucket.push(segment);
      else grouped.set(segment.cameraId, [segment]);
    }
    return grouped;
  }, [segments]);
  const ordered = useMemo(() => {
    const primary = cameras.find((camera) => camera.id === primaryCamera) || cameras[0];
    if (!primary) return [];
    if (focused.length > 1) return [...cameras.filter((camera) => focused.includes(camera.id)), ...cameras.filter((camera) => !focused.includes(camera.id))];
    return [primary, ...cameras.filter((camera) => camera.id !== primary.id)];
  }, [cameras, focused, primaryCamera]);

  const resize = (clientX: number) => {
    const bounds = grid.current?.getBoundingClientRect();
    if (bounds) onPrimaryRatio(Math.max(25, Math.min(60, ((clientX - bounds.left) / bounds.width) * 100)));
  };

  useEffect(() => {
    const element = grid.current;
    if (!element) return;
    const update = () => {
      const bounds = element.getBoundingClientRect();
      setCompact(compactPrimaryLayout(bounds.width, bounds.height));
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const visible = fullscreenCamera ? ordered.filter((camera) => camera.id === fullscreenCamera) : focused.length > 1 ? ordered : recordingLayout === "single" ? ordered.slice(0, 1) : recordingLayout === "quad" ? ordered.slice(0, 4) : ordered;
  const visibleOrder = JSON.stringify(visible.map((camera) => camera.id));
  useEffect(() => { if (onVisibleCameras) onVisibleCameras(JSON.parse(visibleOrder) as string[]); }, [onVisibleCameras, visibleOrder]);
  const clockCamera = visible[0]?.id;
  const clockSegment = clockCamera ? segmentAt(segmentsByCamera.get(clockCamera) ?? [], master)?.id : undefined;
  // A clock-camera handoff is a new group boundary too. Peers that have
  // footage at this exact point get the same short settle window as a seek.
  const generation = JSON.stringify([seekRevision, playing, clockCamera, clockSegment, visible.map((camera) => camera.id).sort()]);
  const settleKey = (segmentId: string) => JSON.stringify([seekRevision, segmentId]);
  const mediaIsReady = (cameraId: string, segmentId: string) => {
    const video = videos.current[cameraId];
    return readySegments[cameraId] === settleKey(segmentId) && video?.dataset.segmentId === segmentId &&
      video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && !video.seeking;
  };
  useLayoutEffect(() => {
    if (!onGroupSyncing) return;
    if (mediaSettle.current?.generation !== generation) mediaSettle.current = { generation, at: master, closed: false };
    if (mediaSettle.current.closed) return;
    if (Math.abs(master - mediaSettle.current.at) > .05) {
      // An unresolved index joining after the clock has already resumed must
      // not reach backward and stop the cameras that are playing now.
      mediaSettle.current.closed = true;
      onGroupSyncing(false);
      return;
    }
    const pending = !capability.demo && visible.some((camera) => {
      // A pending/failed timeline or a real gap does not prove there is
      // playable footage; it must not block this short peer barrier.
      if (timelinePending.includes(camera.id) || timelineFailed.includes(camera.id)) return false;
      const target = segmentAt(segmentsByCamera.get(camera.id) ?? [], mediaSettle.current!.at);
      return Boolean(target && !mediaIsReady(camera.id, target.id) && mediaFaults[camera.id] !== settleKey(target.id));
    });
    if (!pending && !visible.some(camera => timelinePending.includes(camera.id))) mediaSettle.current.closed = true;
    onGroupSyncing(pending);
  }, [capability.demo, generation, master, mediaFaults, onGroupSyncing, readySegments, segmentsByCamera, timelineFailed, timelinePending, visible]);
  useEffect(() => {
    if (!onGroupSyncing) return;
    const timer = window.setTimeout(() => {
      const group = mediaSettle.current;
      if (group?.generation !== generation || group.closed) return;
      group.closed = true;
      onGroupSyncing(false);
    }, 2000);
    return () => window.clearTimeout(timer);
  }, [generation, onGroupSyncing]);
  useEffect(() => () => onGroupSyncing?.(false), [onGroupSyncing]);
  const seven = visible.length === cameraLimit;
  const layout = fullscreenCamera ? "recording-single fullscreen-recording" : focused.length > 1 ? focusLayout(focused.length) : recordingLayout === "primary" ? compact && !seven ? "compact-primary" : "primary-layout" : `recording-${recordingLayout}`;
  useEffect(() => {
    if (!layoutSyncing) return;
    if (capability.demo) { onLayoutSynced(); return; }
    const pending = visible.some((camera) => {
      if (timelineFailed.includes(camera.id)) return false;
      if (timelinePending.includes(camera.id)) return true;
      const target = segmentAt(segmentsByCamera.get(camera.id) ?? [], master);
      return Boolean(target && !mediaIsReady(camera.id, target.id));
    });
    if (!pending) onLayoutSynced();
  }, [capability.demo, layoutSyncing, master, onLayoutSynced, readySegments, segmentsByCamera, seekRevision, timelineFailed, timelinePending, visible]);
  const handleReady = (camera: Camera, video: HTMLVideoElement) => {
    if (video.dataset.segmentId) {
      const key = settleKey(video.dataset.segmentId);
      setReadySegments((current) => current[camera.id] === key ? current : ({ ...current, [camera.id]: key }));
    }
    onReady(camera, video);
  };
  return <div ref={grid} className={`camera-grid ${layout}${seven ? " seven-cameras" : ""}${focused.length === 3 ? " focus-three" : ""}`} style={{ "--primary-width": `${primaryRatio}%` } as React.CSSProperties}>
    {visible.map((camera, index) => <CameraTile key={camera.id} {...{
      camera, multiCameraPlayback: visible.length === cameraLimit, cameraSegments: segmentsByCamera.get(camera.id) ?? [], master, capability,
      timelineLoading: timelinePending.includes(camera.id), timelineFailed: timelineFailed.includes(camera.id),
      focused: focused.includes(camera.id), pulse: pulses[camera.id] > Date.now(), primary: fullscreenCamera ? index === 0 : focused.length > 1 || recordingLayout === "primary" || recordingLayout === "single" ? index === 0 : false,
      clockOwner: index === 0, seekRevision, playing, rate, canPreload, videos, onReady: handleReady, onPrimary, onPrimarySyncing, onMediaMissing,
      onMediaFault: (segmentId: string) => {
        const key = settleKey(segmentId);
        setMediaFaults((current) => current[camera.id] === key ? current : ({ ...current, [camera.id]: key }));
      },
      audibleCamera, onAudible, onFavorite, isFavorite, onPiPStatus, fullscreenActive: fullscreenCamera === camera.id, onFullscreen,
    }} />)}
    {layout === "primary-layout" && visible.length > 1 && <div className={`layout-resizer ${resizing ? "resizing" : ""}`} role="separator" aria-label={text("주 화면 크기 조절", "Resize primary view")} aria-orientation="vertical" aria-valuemin={25} aria-valuemax={60} aria-valuenow={Math.round(primaryRatio)} tabIndex={0} title={text("드래그하여 주 화면 크기 조절 · 자동 저장", "Drag to resize primary view · saved automatically")} onPointerDown={(event) => { event.currentTarget.setPointerCapture(event.pointerId); setResizing(true); resize(event.clientX); }} onPointerMove={(event) => { if (resizing) resize(event.clientX); }} onPointerUp={(event) => { resize(event.clientX); setResizing(false); }} onPointerCancel={() => setResizing(false)} onKeyDown={(event) => { if (event.key === "ArrowLeft" || event.key === "ArrowRight") { event.preventDefault(); onPrimaryRatio(Math.max(25, Math.min(60, primaryRatio + (event.key === "ArrowLeft" ? -2 : 2)))); } }}><span /></div>}
    {ordered.length === 0 && <div className="empty-cameras"><CameraIcon size={32} aria-hidden="true" />{text("카메라를 선택하세요.", "Select a camera.")}</div>}
  </div>;
}

function CameraTile({ camera, multiCameraPlayback, cameraSegments, timelineLoading, timelineFailed, master, capability, focused, pulse, primary, clockOwner, seekRevision, playing, rate, canPreload, videos, onReady, onPrimary, onPrimarySyncing, onMediaMissing, onMediaFault, audibleCamera, onAudible, onFavorite, isFavorite, onPiPStatus, fullscreenActive, onFullscreen }: {
  camera: Camera; multiCameraPlayback: boolean; cameraSegments: Segment[]; timelineLoading: boolean; timelineFailed: boolean; master: number; capability: Capability; focused: boolean; pulse: boolean; primary: boolean; clockOwner: boolean; seekRevision: number; playing: boolean; rate: number; canPreload: boolean;
  videos: React.MutableRefObject<Record<string, HTMLVideoElement>>; onReady: (camera: Camera, video: HTMLVideoElement) => void; onPrimary: (camera: string) => void;
  onPrimarySyncing: (syncing: boolean) => void; onMediaMissing: () => void; onMediaFault: (segmentId: string) => void;
  audibleCamera: string | null; onAudible: (camera: string, hasAudio: boolean | null) => void;
  onFavorite: (camera: string) => void; isFavorite: (camera: string) => boolean; onPiPStatus: (message: string) => void;
  fullscreenActive: boolean; onFullscreen: (camera: string) => void;
}) {
  const { language, text } = useLanguage();
  const target = segmentAt(cameraSegments, master) as Segment | undefined;
  const [ready, setReady] = useState<{ id: string; seek: number } | null>(null);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState<{ id: string; count: number } | null>(null);
  const [delayed, setDelayed] = useState(false);
  const [pip, setPiP] = useState<{ key: string; segmentId: string; open: boolean } | null>(null);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const [buffering, setBuffering] = useState(false);
  const bufferingTimer = useRef<number | undefined>(undefined);
  const activationSeek = useRef<string | null>(null);
  const label = cameraLabel(camera);
  const waiting = Boolean(target && (ready?.id !== target.id || ready.seek !== seekRevision));
  const hasAudio = target?.hasAudio ?? null;
  const activeKey = pip && (pip.open || pip.segmentId === target?.id) ? pip.key : target?.id;
  const upcoming = target && canPreload && clockOwner && playing && !waiting && !buffering && !failed && !pip?.open
    ? recordingPreloadPlan(cameraSegments, target, master, rate)
    : undefined;
  const activeVideo = () => frameRef.current?.querySelector<HTMLVideoElement>("video.active");

  useLayoutEffect(() => {
    if (clockOwner) onPrimarySyncing(!capability.demo && !timelineFailed && !failed &&
      (timelineLoading || ((waiting || buffering) && !delayed)));
  }, [buffering, capability.demo, clockOwner, delayed, failed, onPrimarySyncing, timelineFailed, timelineLoading, waiting]);

  useLayoutEffect(() => {
    if (clockOwner) return () => onPrimarySyncing(false);
  }, [clockOwner, onPrimarySyncing]);

  const clearBuffering = () => {
    window.clearTimeout(bufferingTimer.current);
    bufferingTimer.current = undefined;
    setBuffering(false);
  };
  const markBuffering = (video: HTMLVideoElement) => {
    if (!target || !playing || video.seeking || video.ended || activeVideo() !== video ||
      video.dataset.segmentId !== target.id || bufferingTimer.current !== undefined || buffering) return;
    // Brief underflows do not need a group-clock hold. A sustained primary
    // underflow does, or 20× playback can skip many seconds of footage.
    bufferingTimer.current = window.setTimeout(() => {
      bufferingTimer.current = undefined;
      if (activeVideo() === video && !video.ended && video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) setBuffering(true);
    }, 180);
  };
  const activate = (video: HTMLVideoElement) => {
    if (!target || activeVideo() !== video || video.dataset.segmentId !== target.id || video.seeking ||
      video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
    const expected = videoOffset(target, master);
    const alignmentKey = `${target.id}:${seekRevision}:${retry?.count ?? 0}`;
    if (Math.abs(video.currentTime - expected) > .25 &&
      (clockOwner ? !delayed : activationSeek.current !== alignmentKey && Math.abs(video.currentTime - expected) > driftTolerance(rate))) {
      activationSeek.current = alignmentKey;
      video.currentTime = expected;
      return;
    }
    if (video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) clearBuffering();
    setFailed(false);
    setDelayed(false);
    setReady((current) => current?.id === target.id && current.seek === seekRevision ? current : { id: target.id, seek: seekRevision });
    videos.current[camera.id] = video;
    onReady(camera, video);
  };

  useLayoutEffect(() => {
    setReady(null);
    setFailed(false);
    setDelayed(false);
    clearBuffering();
    activationSeek.current = null;
    const video = activeVideo();
    if (!video) {
      setPiP(null);
      return;
    }
    if (video.error) {
      video.load();
    } else if (video.readyState >= HTMLMediaElement.HAVE_METADATA) {
      const expected = videoOffset(target, master);
      if (Math.abs(video.currentTime - expected) > .25) video.currentTime = expected;
      else activate(video);
    }
    const enterPiP = () => { if (target && activeKey) setPiP({ key: activeKey, segmentId: target.id, open: true }); };
    const leavePiP = () => { if (target && activeKey) setPiP({ key: activeKey, segmentId: target.id, open: false }); };
    video.addEventListener("enterpictureinpicture", enterPiP);
    video.addEventListener("leavepictureinpicture", leavePiP);
    return () => {
      window.clearTimeout(bufferingTimer.current);
      bufferingTimer.current = undefined;
      video.removeEventListener("enterpictureinpicture", enterPiP);
      video.removeEventListener("leavepictureinpicture", leavePiP);
      if (videos.current[camera.id] === video) delete videos.current[camera.id];
    };
  }, [activeKey, camera.id, target?.id, retry, seekRevision, timelineLoading, timelineFailed, videos]);

  useEffect(() => {
    if (!target || (!waiting && !buffering) || failed) return;
    const timer = window.setTimeout(() => setDelayed(true), 8000);
    return () => window.clearTimeout(timer);
  }, [buffering, failed, target?.id, waiting]);

  const retryVideo = () => {
    delete videos.current[camera.id];
    clearBuffering();
    setFailed(false);
    setDelayed(false);
    setReady(null);
    if (target) setRetry((value) => ({ id: target.id, count: value?.id === target.id ? value.count + 1 : 1 }));
  };
  const mediaError = (video: HTMLVideoElement) => {
    if (!target || activeVideo() !== video || video.dataset.segmentId !== target.id) return;
    delete videos.current[camera.id];
    clearBuffering();
    setReady(null);
    setFailed(true);
    onMediaFault(target.id);
    void fetch(`/api/v1/videos/${target.id}`, { method: "HEAD", cache: "no-store" })
      .then((response) => { if (response.status === 404) onMediaMissing(); })
      .catch(() => undefined);
  };
  const fullscreen = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    onFullscreen(camera.id);
  };
  const pictureInPicture = async (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    const video = activeVideo();
    const mode = pipMode(Boolean(video && target), Boolean(document.pictureInPictureEnabled && typeof video?.requestPictureInPicture === "function"));
    if (mode === "unavailable" || !video || !target) { onPiPStatus(text("재생 가능한 녹화가 없어 PiP를 열 수 없습니다.", "PiP requires a playable recording.")); return; }
    if (mode === "fullscreen") {
      onFullscreen(camera.id);
      return;
    }
    await reportDisplayRequest(async () => {
      if (document.pictureInPictureElement && document.pictureInPictureElement !== video) await document.exitPictureInPicture();
      await video.requestPictureInPicture();
    }, language === "ko" ? `${label.title}을 브라우저 밖 PiP로 열었습니다.` : `${label.title} opened in Picture-in-Picture.`, text("PiP 요청이 차단되었습니다. 전체화면을 이용해 주세요.", "Picture-in-Picture was blocked. Use fullscreen instead."), onPiPStatus);
  };

  const unavailable = capability.demo || timelineLoading || timelineFailed || !target;
  return <article data-recording-camera-id={camera.id} className={`camera-card ${primary ? "primary-camera" : "supporting-camera"} ${focused ? "focused" : ""} ${pulse ? "pulse" : ""}`}>
    <header><span className="camera-identity"><span className={`camera-state ${focused ? "motion" : "recorded"}`} /><b>{label.title}</b>{target && <small className={target.compactArchive ? "compact-source-label" : "original-source-label"}>{target.compactArchive ? text("저용량", "Low bitrate") : text("원본", "Original")}</small>}{(focused || label.subtitle) && <small>{focused ? text("모션 감지", "Motion detected") : label.subtitle}</small>}</span><time>{new Date(master * 1000).toLocaleTimeString("en-GB", { timeZone: "Asia/Seoul", hour12: false })}</time><span className="camera-actions">
      <button className={`camera-action ${isFavorite(camera.id) ? "saved" : ""}`} type="button" onClick={(event) => { event.stopPropagation(); onFavorite(camera.id); }} aria-label={`${label.title} ${text("현재 시각 즐겨찾기", "favorite current time")}`} aria-pressed={isFavorite(camera.id)} title={text("현재 시각 즐겨찾기", "Favorite current time")}><Star weight={isFavorite(camera.id) ? "fill" : "regular"} aria-hidden="true" /></button>
      <button className={`camera-action ${audibleCamera === camera.id ? "audible" : ""}`} type="button" disabled={hasAudio !== true} onClick={(event) => { event.stopPropagation(); onAudible(camera.id, hasAudio); }} aria-label={hasAudio === true ? `${label.title} ${audibleCamera === camera.id ? text("소리 끄기", "mute") : text("소리 듣기", "listen")}` : hasAudio === false ? `${label.title} ${text("음성 없음", "no audio")}` : `${label.title} ${text("음성 정보 확인 불가", "audio status unknown")}`} title={hasAudio === true ? text("이 카메라 소리 듣기", "Listen to this camera") : hasAudio === false ? text("음성 없음", "No audio") : text("음성 정보 확인 불가", "Audio status unknown")}>{hasAudio === true ? <SpeakerHigh aria-hidden="true" /> : <SpeakerSlash aria-hidden="true" />}</button>
      <button className="camera-action" type="button" onClick={pictureInPicture} aria-label={`${label.title} PiP`} title={text("브라우저 밖 PiP", "Picture-in-Picture")}><PictureInPicture aria-hidden="true" /></button>
      <button className="fullscreen-button" type="button" onClick={fullscreen} aria-label={`${label.title} ${fullscreenActive ? text("전체화면 축소", "exit fullscreen") : text("전체화면", "fullscreen")}`} aria-pressed={fullscreenActive} title={fullscreenActive ? text("전체화면 축소", "Exit fullscreen") : text("전체화면", "Fullscreen")}>{fullscreenActive ? <ArrowsIn aria-hidden="true" /> : <ArrowsOut aria-hidden="true" />}</button></span></header>
    {unavailable ? <div className="preview-unavailable" role={primary ? "status" : "button"} aria-label={primary ? undefined : `${label.title} ${text("주 화면으로 전환", "make primary")}`} tabIndex={primary ? undefined : 0} onClick={() => { if (!primary) onPrimary(camera.id); }} onKeyDown={(event) => { if (!primary && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); onPrimary(camera.id); } }}><VideoCameraSlash size={31} aria-hidden="true" /><b>{capability.demo ? text("녹화 미리보기 없음", "Recording preview unavailable") : timelineLoading ? text("녹화 목록 불러오는 중", "Loading recordings") : timelineFailed ? text("녹화 목록 확인 불가", "Recording list unavailable") : text("현재 시각 녹화 없음", "No recording at this time")}</b><small>{capability.demo ? text("공개 데모에는 CCTV 영상이 포함되지 않습니다.", "The public demo does not include CCTV footage.") : timelineLoading ? text("카메라 녹화 구간을 확인하고 있습니다.", "Checking camera recording ranges.") : timelineFailed ? text("연결 상태를 확인한 뒤 다시 시도하세요.", "Check the connection and try again.") : text("다른 시각을 선택해 보세요.", "Choose another time.")}</small></div> : <div className="video-frame" ref={frameRef} role={primary ? undefined : "button"} tabIndex={primary ? undefined : 0} aria-label={primary ? undefined : `${label.title} ${text("주 화면으로 전환", "make primary")}`} onClick={() => { if (!primary) onPrimary(camera.id); }} onKeyDown={(event) => { if (!primary && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); onPrimary(camera.id); } }}>
      {[target, upcoming?.segment].map((segment) => {
        if (!segment) return null;
        const active = segment.id === target.id;
        const key = active ? activeKey! : segment.id;
        return <video
          key={`${key}:${retry?.id === segment.id ? retry.count : 0}`} ref={releaseVideo}
          className={active ? "active" : "standby"} data-segment-id={segment.id} data-clock-owner={active && clockOwner ? "true" : undefined}
          aria-hidden={!active} disablePictureInPicture={!active}
          muted={!active || audibleCamera !== camera.id} playsInline
          preload={!active || (multiCameraPlayback && !clockOwner) ? "metadata" : "auto"} src={`/api/v1/videos/${segment.id}`}
          onLoadedMetadata={({ currentTarget }) => {
            if (!active) {
              // Prepare the first frame without requesting a full-file preload.
              const offset = Math.max(.01, upcoming?.offset ?? 0);
              if (offset < currentTarget.duration) currentTarget.currentTime = offset;
              return;
            }
            if (activeVideo() !== currentTarget) return;
            const expected = videoOffset(segment, master);
            if (currentTarget.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || Math.abs(currentTarget.currentTime - expected) > .25) currentTarget.currentTime = expected;
            else activate(currentTarget);
          }}
          onSeeked={({ currentTarget }) => { if (active) activate(currentTarget); }}
          onCanPlay={({ currentTarget }) => { if (active) activate(currentTarget); }}
          onPlaying={({ currentTarget }) => { if (active && activeVideo() === currentTarget) clearBuffering(); }}
          onWaiting={({ currentTarget }) => { if (active) markBuffering(currentTarget); }}
          onError={({ currentTarget }) => { if (active) mediaError(currentTarget); }}
        />;
      })}
      {(waiting || buffering || failed) && <div className={`video-loading ${failed ? "failed" : delayed ? "delayed" : ""}`} role="status"><b>{failed ? text("녹화를 재생할 수 없음", "Recording cannot be played") : delayed ? text("동기화 지연", "Synchronization delayed") : text("동기화 중", "Synchronizing")}</b>{(failed || delayed) && <button type="button" onClick={(event) => { event.stopPropagation(); retryVideo(); }}>{failed ? text("다시 시도", "Retry") : text("다시 요청", "Request again")}</button>}</div>}
    </div>}
    <footer>{timelineLoading ? text("녹화 목록 확인 중", "Checking recordings") : timelineFailed ? text("연결 상태 확인 필요", "Check connection") : target ? `${new Date(videoOffset(target, master) * 1000).toISOString().slice(14, 19)} · ${capability.demo ? text("미리보기 없음", "No preview") : focused ? text("모션", "Motion") : delayed ? text("동기화 지연", "Sync delayed") : (waiting || buffering) ? text("동기화 중", "Synchronizing") : text("녹화", "Recording")} · ${hasAudio === true ? audibleCamera === camera.id ? text("소리 재생", "Audio playing") : text("음성 있음", "Audio available") : hasAudio === false ? text("음성 없음", "No audio") : text("음성 정보 미확인", "Audio unknown")}` : text("녹화 상태 확인 필요", "Recording status unavailable")}</footer>
  </article>;
}

function releaseVideo(video: HTMLVideoElement | null) {
  if (!video) return;
  const segmentId = video.dataset.segmentId;
  // Development StrictMode may replay the ref while keeping the same element.
  if (segmentId && !video.hasAttribute("src")) video.src = `/api/v1/videos/${segmentId}`;
  return () => {
    video.pause();
    video.removeAttribute("src");
    video.load();
  };
}
