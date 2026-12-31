import { Broadcast, House, Info, MagnifyingGlass, Pause, Play, SkipBack, SkipForward, Star } from "@phosphor-icons/react";
import { useEffect, useMemo, useRef, useState } from "react";
import type React from "react";
import { CameraGrid } from "./components/CameraGrid";
import { RecordingHistory } from "./components/RecordingHistory";
import { RecordedCameraPicker } from "./components/RecordedCameraPicker";
import { Timeline } from "./components/Timeline";
import { SearchView } from "./components/SearchView";
import { LiveView } from "./components/LiveView";
import { HomeDashboard } from "./components/HomeDashboard";
import { FavoritesView } from "./components/FavoritesView";
import { rewindAPI } from "./lib/api";
import { cameraLimit, cameraTitle, resolveCameraSelection, resolveFullCameraSelection } from "./lib/camera.js";
import { localizeMessage, useLanguage } from "./lib/i18n";
import { clampRate, formatKSTRange, includeCameraScope, kstDateAt, maxRate, parseFavorites, parseKSTSecond, parseRateDraft, rebaseKSTDate, safeStorageGet, safeStorageSet, serializeFavorites, setSupportedPlaybackRate, toggleAudible, transportJump, type Favorite } from "./lib/interaction.js";
import { applyFocus, canCorrectMedia, driftCorrection, driftTolerance, expireFocus, mediaSyncStep, nextPlaybackClip, recordingLayoutExpands, segmentAt, simultaneousFocus, videoOffset, type FocusState, type MediaSyncState } from "./lib/playback.js";
import type { Camera, Capability, Event, Segment, View } from "./lib/types";
import { advanceRecordingClock, recordingTransitions } from "./lib/recordingClock.js";
import { canOpenVideoFullscreen, openVideoFullscreen, useImmersive } from "./lib/immersive";
import type { RecordingLayout } from "./components/CameraGrid";
const rewindLogo = new URL("./assets/rewind-logo.svg", import.meta.url).href;

const speeds = [.25, .5, 1, 2, 5, 10, 20];
const layoutKey = "shinobi-rewind:layout:v1";
const favoritesKey = "shinobi-rewind:favorites:v1";
const defaultPrimaryRatio = 40;
const kstDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" }).format(new Date());
const parseList = (raw: string | null) => raw?.split(",").filter(Boolean) || [];
const kstSecond = (date: string, clock: string) => parseKSTSecond(date, clock) ?? parseKSTSecond(kstDate, "14:31:03")!;
const formatTime = (seconds: number) => new Date(seconds * 1000).toLocaleTimeString("en-GB", { timeZone: "Asia/Seoul", hour12: false });
const isoAt = (seconds: number) => new Date(seconds * 1000).toISOString();
const browserStorage = () => { try { return window.localStorage; } catch { return null; } };

function savedLayout() {
  try {
    const value = JSON.parse(safeStorageGet(browserStorage(), layoutKey) || "null");
    return value?.version === 1 && typeof value.primaryCamera === "string" && Number.isFinite(value.primaryRatio) && value.primaryRatio >= 25 && value.primaryRatio <= 60 && (value.recordingLayout === undefined || ["grid", "primary", "quad", "single"].includes(value.recordingLayout))
      ? value as { version: 1; primaryCamera: string; primaryRatio: number; recordingLayout?: RecordingLayout }
      : null;
  } catch { return null; }
}

function initialState() {
  const query = new URLSearchParams(location.search);
  const requestedDate = query.get("date") || kstDate;
  const date = parseKSTSecond(requestedDate, "00:00:00") === null ? kstDate : requestedDate;
  const clock = query.get("time") || "14:31:03";
  const layout = savedLayout();
  const storedView = query.get("view") || (query.has("date") || query.has("time") || query.has("cameras") ? "control" : safeStorageGet(browserStorage(), "shinobi-rewind:view"));
  const view: View = storedView === "live" || storedView === "search" || storedView === "control" || storedView === "favorites" || storedView === "home" ? storedView : "home";
  return {
    view,
    date, master: parseKSTSecond(date, clock) ?? kstSecond(date, "14:31:03"), selected: parseList(query.get("cameras")),
    rate: clampRate(query.get("rate") || 1), autoFocus: query.get("motion") !== "off", layout,
  };
}

export function App() {
  const { language, setLanguage, text } = useLanguage();
  const initial = useMemo(initialState, []);
  const [view, setView] = useState<View>(initial.view);
  const [searchMode, setSearchMode] = useState<"recordings" | "archives">(() => new URLSearchParams(location.search).get("section") === "archives" ? "archives" : "recordings");
  const [date, setDate] = useState(initial.date);
  const [master, setMaster] = useState(initial.master);
  const [cameras, setCameras] = useState<Camera[]>([]);
  const [selected, setSelected] = useState<string[]>(initial.selected);
  const [liveSelected, setLiveSelected] = useState<string[] | null>(initial.view === "live" ? initial.selected : null);
  const urlView = useRef<View>(initial.view);
  const lastUrlWrite = useRef({ context: "", time: -Infinity });
  const [segments, setSegments] = useState<Segment[]>([]);
  const [timelinePending, setTimelinePending] = useState<string[]>([]);
  const [timelineFailed, setTimelineFailed] = useState<string[]>([]);
  const [events, setEvents] = useState<Event[]>([]);
  const [capability, setCapability] = useState<Capability>({ demo: true, motion: "unavailable", message: "카메라 상태 확인 중" });
  const [eventState, setEventState] = useState<"idle" | "loading" | "ready" | "partial" | "error">("idle");
  const [rate, setRate] = useState(initial.rate);
  const [browserRate, setBrowserRate] = useState<{ requested: number; actual: number } | null>(null);
  const effectiveRate = browserRate?.requested === rate ? browserRate.actual : rate;
  const [playing, setPlaying] = useState(false);
  const [autoFocus, setAutoFocus] = useState(initial.autoFocus);
  const [focus, setFocus] = useState<FocusState>({ until: {}, pulseUntil: {} });
  const [pinned, setPinned] = useState<string[] | null>(null);
  const [primaryCamera, setPrimaryCamera] = useState(initial.layout?.primaryCamera || "");
  const [primaryRatio, setPrimaryRatio] = useState(initial.layout?.primaryRatio || defaultPrimaryRatio);
  const phoneLayout = () => window.matchMedia("(max-width: 640px)").matches;
  const [recordingLayout, setRecordingLayout] = useState<RecordingLayout>(() => {
    if (!phoneLayout()) return initial.layout?.recordingLayout || "primary";
    const saved = safeStorageGet(browserStorage(), "shinobi-rewind:mobile-recording-layout");
    return saved === "primary" || saved === "grid" || saved === "quad" ? saved : "single";
  });
  const [primarySyncing, setPrimarySyncing] = useState(false);
  const [layoutSyncing, setLayoutSyncing] = useState(false);
  const [groupSyncing, setGroupSyncing] = useState(false);
  const [visiblePlaybackIds, setVisiblePlaybackIds] = useState<string[]>([]);
  const [syncSnapshot, setSyncSnapshot] = useState({ aligned: 0, playable: 0, pending: 0, gaps: 0 });
  const nudges = useRef(new WeakMap<HTMLVideoElement, { key: string; state: MediaSyncState }>());
  const ownerSeeks = useRef(new WeakMap<HTMLVideoElement, number>());
  const [seekRevision, setSeekRevision] = useState(0);
  const [timelineRevision, setTimelineRevision] = useState(0);
  const [favorites, setFavorites] = useState<Favorite[]>(() => parseFavorites(safeStorageGet(browserStorage(), favoritesKey)));
  const [audibleCamera, setAudibleCamera] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [liveNow, setLiveNow] = useState(() => Date.now() / 1000);
  const videos = useRef<Record<string, HTMLVideoElement>>({});
	const mediaRecovery = useRef(false);
	const masterRef = useRef(initial.master);
	const focusMasterRef = useRef(initial.master);
	const clockRef = useRef({ master: initial.master, wall: performance.now() });
  const recordedView = view === "control" || view === "search";
  const effectivePlaying = view === "control" && playing && !primarySyncing && !layoutSyncing && !groupSyncing;
  const timelineLoading = timelinePending.length > 0;

  const segmentsByCamera = useMemo(() => {
    const byCamera = new Map<string, Segment[]>();
    for (const segment of segments) {
      const bucket = byCamera.get(segment.cameraId);
      if (bucket) bucket.push(segment); else byCamera.set(segment.cameraId, [segment]);
    }
    return byCamera;
  }, [segments]);
  const transitionsByCamera = useMemo(() => new Map([...segmentsByCamera].map(([id, list]) => [id, recordingTransitions(list)])), [segmentsByCamera]);

  const orderedIds = useMemo(() => cameras.map((camera) => camera.id), [cameras]);
  const shownCameras = useMemo(() => selected.flatMap((id) => cameras.find((camera) => camera.id === id) ?? []), [cameras, selected]);
  const focused = useMemo(() => pinned && capability.motion === "available" ? pinned : (autoFocus && capability.motion === "available" ? Object.keys(focus.until).filter((id) => focus.until[id] > Date.now()) : []), [pinned, capability.motion, autoFocus, focus.until]);
  const effectivePrimaryCamera = focused.length === 1 ? focused[0] : primaryCamera;
  const actualClockCamera = visiblePlaybackIds[0] || effectivePrimaryCamera;

  useEffect(() => {
    if (!audibleCamera) return;
    const target = segmentAt(segmentsByCamera.get(audibleCamera) ?? [], master);
    if (target?.hasAudio !== true) setAudibleCamera(null);
  }, [audibleCamera, master, segments]);

	useEffect(() => {
		void rewindAPI.cameras().then((data) => {
			setCameras(data);
			setSelected((old) => resolveFullCameraSelection(data, old));
			const known = new Set(data.map((camera) => camera.id));
			void Promise.allSettled(favorites.filter((favorite) => favorite.cameraId && known.has(favorite.cameraId)).map((favorite) => rewindAPI.createArchive({ at: favorite.at, cameraIds: [favorite.cameraId!], label: favorite.label })));
		}).catch(() => setCapability({ demo: false, motion: "unavailable", message: "카메라 상태 확인 불가" }));
	}, []); // Existing single-camera favorites are registered idempotently once cameras are known.

  useEffect(() => {
    if (view !== "live" && view !== "home" && view !== "favorites") return;
    setLiveNow(Date.now() / 1000);
    const timer = window.setInterval(() => setLiveNow(Date.now() / 1000), 1000);
    return () => window.clearInterval(timer);
  }, [view]);

  useEffect(() => {
    if (!shownCameras.length) { setPrimaryCamera(""); return; }
    if (!shownCameras.some((camera) => camera.id === primaryCamera)) setPrimaryCamera(shownCameras[0].id);
  }, [shownCameras, primaryCamera]);

  useEffect(() => {
    if (!primaryCamera) return;
    if (phoneLayout()) { safeStorageSet(browserStorage(), "shinobi-rewind:mobile-recording-layout", recordingLayout); return; }
    if (!safeStorageSet(browserStorage(), layoutKey, JSON.stringify({ version: 1, primaryCamera, primaryRatio, recordingLayout }))) setNotice(text("레이아웃을 브라우저에 저장할 수 없습니다.", "Could not save the layout in this browser."));
  }, [primaryCamera, primaryRatio, recordingLayout]);

  useEffect(() => {
    setPinned((old) => {
      if (!old || capability.motion !== "available") return null;
      const next = old.filter((id) => selected.includes(id));
      return next.length ? next : null;
    });
  }, [capability.motion, selected]);

	useEffect(() => {
		if (!recordedView) return;
		if (!cameras.length || !selected.length) return;
		let current = true;
		void rewindAPI.capabilities(selected, date).then((value) => { if (current) setCapability(value); }).catch(() => { if (current) setCapability({ demo: false, motion: "unavailable", message: "모션 데이터 확인 불가" }); });
		return () => { current = false; };
	}, [cameras, selected, recordedView, date]);

  useEffect(() => {
    setMaster((current) => rebaseKSTDate(current, date));
  }, [date]);

  const urlSecond = Math.floor(master);
  useEffect(() => {
    const cameraScope = view === "live" ? liveSelected ?? [] : selected;
    const params = new URLSearchParams({ view, date, time: formatTime(urlSecond), cameras: cameraScope.join(","), rate: String(rate), motion: autoFocus ? "on" : "off" });
    if (view === "search" && searchMode === "archives") params.set("section", "archives");
    const url = `${location.pathname}?${params}${location.hash}`;
    const fingerprint = [view, date, cameraScope.join(","), rate, autoFocus, searchMode].join("|");
    const at = performance.now();
    if (urlView.current !== view) { urlView.current = view; history.pushState(null, "", url); }
    else if (url !== `${location.pathname}${location.search}${location.hash}`) {
      if (effectivePlaying && lastUrlWrite.current.context === fingerprint && at - lastUrlWrite.current.time < 850) return;
      history.replaceState(null, "", url);
    }
    lastUrlWrite.current = { context: fingerprint, time: at };
  }, [view, date, urlSecond, selected, liveSelected, rate, autoFocus, searchMode, effectivePlaying]);
  useEffect(() => {
    if (!safeStorageSet(browserStorage(), "shinobi-rewind:view", view)) setNotice(text("마지막 화면을 브라우저에 저장할 수 없습니다.", "Could not save the last view in this browser."));
  }, [view]);

  useEffect(() => {
    if (!recordedView) { setSegments([]); setTimelineFailed([]); setTimelinePending([]); return; }
    if (!selected.length) { setSegments([]); setTimelineFailed([]); setTimelinePending([]); return; }
    let current = true;
    let remaining = selected.length;
    const controller = new AbortController();
    setSegments([]);
    setTimelineFailed([]);
    setTimelinePending([...selected]);
    selected.forEach((camera) => {
      void rewindAPI.timeline(date, camera, controller.signal).then((result) => {
        if (current) setSegments((items) => [...items.filter((item) => item.cameraId !== camera), ...result.segments]);
      }).catch(() => {
        if (current) setTimelineFailed((items) => items.includes(camera) ? items : [...items, camera]);
      }).finally(() => {
        if (!current) return;
        setTimelinePending((items) => items.filter((item) => item !== camera));
        remaining -= 1;
        if (remaining === 0 && mediaRecovery.current) {
          mediaRecovery.current = false;
          setSeekRevision((value) => value + 1);
        }
      });
    });
    return () => { current = false; controller.abort(); };
  }, [date, selected, timelineRevision, view]);

  useEffect(() => {
    if (!recordedView) { setEvents([]); setEventState("idle"); return; }
    if (capability.motion !== "available" || !selected.length) { setEvents([]); setEventState("idle"); return; }
    let current = true;
    let remaining = selected.length, failed = 0;
    const controller = new AbortController();
    const from = isoAt(kstSecond(date, "00:00:00"));
    const to = isoAt(kstSecond(date, "23:59:59"));
    setEvents([]);
    setEventState("loading");
    selected.forEach((camera) => {
      void rewindAPI.events(from, to, camera, controller.signal).then((items) => {
        if (!current) return;
        setEvents((currentItems) => [...currentItems.filter((item) => item.cameraId !== camera), ...items].sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.cameraId.localeCompare(b.cameraId) || a.id.localeCompare(b.id)));
      }).catch(() => {
        if (current) failed += 1;
      }).finally(() => {
        if (!current) return;
        remaining -= 1;
        setEventState(remaining ? "loading" : failed === selected.length ? "error" : failed ? "partial" : "ready");
      });
    });
		return () => { current = false; controller.abort(); };
  }, [capability.motion, date, selected, view]);

  useEffect(() => {
    if (!effectivePlaying) return;
    const end = kstSecond(date, "00:00:00") + 86400;
    clockRef.current = { master: masterRef.current, wall: performance.now() };
    const timer = window.setInterval(() => {
      const now = performance.now();
      const previous = clockRef.current.master;
      const authority = Object.entries(videos.current).find(([, video]) => video.dataset.clockOwner === "true");
      const id = authority?.[0] || visiblePlaybackIds[0] || effectivePrimaryCamera;
      const primary = authority?.[1];
      const target = segmentAt(segmentsByCamera.get(id) ?? [], previous);
      const decodedAt = target && primary && !primary.paused && !primary.ended && !primary.seeking && primary.readyState >= 2 && primary.dataset.segmentId === target.id
        ? Date.parse(target.start) / 1000 + primary.currentTime : undefined;
      const value = advanceRecordingClock({previous, elapsedMs: now - clockRef.current.wall, rate: effectiveRate, decodedAt,
        boundaries: transitionsByCamera.get(id), dayEnd: end});
      clockRef.current = { master: value, wall: now };
      masterRef.current = value;
      setMaster(value);
    }, 100);
    return () => window.clearInterval(timer);
  }, [date, effectivePlaying, effectiveRate, effectivePrimaryCamera, segmentsByCamera, transitionsByCamera, visiblePlaybackIds]);

  useEffect(() => {
    if (!layoutSyncing) return;
    const timer = window.setTimeout(() => {
      setLayoutSyncing(false);
      setNotice(text("일부 카메라 동기화가 지연되어 준비된 영상부터 재생합니다.", "Some cameras are delayed. Resuming cameras that are ready."));
    }, 2400);
    return () => window.clearTimeout(timer);
  }, [layoutSyncing, text]);

	useEffect(() => { masterRef.current = master; }, [master]);

  useEffect(() => {
    if (view !== "control") return;
    const currentDate = kstDateAt(master);
    if (currentDate === date) return;
    setPrimarySyncing(true);
    setDate(currentDate);
  }, [date, master, view]);

  useEffect(() => {
    if (autoFocus && capability.motion === "available" && events.length) {
      const liveFocus = simultaneousFocus(events, master, orderedIds, focusMasterRef.current);
      if (liveFocus.length) setFocus((old) => applyFocus(old, liveFocus, Date.now()));
    }
    focusMasterRef.current = master;
  }, [autoFocus, capability.motion, events, master, orderedIds]);
  useEffect(() => {
    if (view !== "control") return;
    const timer = window.setInterval(() => setFocus((old) => {
      const next = expireFocus(old, Date.now());
      return Object.keys(next.until).length === Object.keys(old.until).length && Object.keys(next.pulseUntil).length === Object.keys(old.pulseUntil).length ? old : next;
    }), 250);
    return () => window.clearInterval(timer);
  }, [view]);

	useEffect(() => {
		Object.entries(videos.current).forEach(([camera, video]) => { applyVideoRate(video); video.muted = rate > 4 || audibleCamera !== camera; if (effectivePlaying) void video.play().catch(() => undefined); else video.pause(); });
	}, [audibleCamera, effectivePlaying, rate, effectiveRate]);

	useEffect(() => {
		shownCameras.forEach((camera) => { const video = videos.current[camera.id]; if (video) syncVideo(camera, video, masterRef.current); });
	}, [seekRevision, segments, shownCameras]);

	useEffect(() => {
		if (!effectivePlaying) return;
		const timer = window.setInterval(() => shownCameras.forEach((camera) => { const video = videos.current[camera.id]; if (video) syncVideo(camera, video, masterRef.current); }), 750);
		return () => window.clearInterval(timer);
	}, [effectivePlaying, rate, effectiveRate, segments, shownCameras]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const jump = transportJump(event);
      if (jump !== null) { event.preventDefault(); seekTo((value) => value + jump); return; }
      if ((event.target as HTMLElement)?.closest("input,select,textarea,button,[contenteditable='true']")) return;
      if (event.code === "Space") {
        event.preventDefault();
        if (playing) setPlaying(false);
        else if (!capability.demo && (primarySyncing || timelinePending.includes(effectivePrimaryCamera) || segmentAt(segmentsByCamera.get(effectivePrimaryCamera) ?? [], masterRef.current))) setPlaying(true);
      }
      if (event.key.toLowerCase() === "j") seekTo((value) => value - 10);
      if (event.key.toLowerCase() === "l") seekTo((value) => value + 10);
    };
    window.addEventListener("keydown", onKey); return () => window.removeEventListener("keydown", onKey);
  });

  function applyVideoRate(video: HTMLVideoElement) {
    const authority = video.dataset.clockOwner === "true";
    setSupportedPlaybackRate(video, authority ? rate : effectiveRate);
    const actual = video.playbackRate;
    if (authority && Number.isFinite(actual) && actual > 0) {
      setBrowserRate((previous) => previous?.requested === rate && previous.actual === actual ? previous : { requested: rate, actual });
    }
  }

  function syncVideo(camera: Camera, video: HTMLVideoElement, masterSeconds = master) {
    const target = segmentAt(segmentsByCamera.get(camera.id) ?? [], masterSeconds);
    if (!target || video.dataset.segmentId !== target.id) return;
    const owner = video.dataset.clockOwner === "true";
    if (owner || !effectivePlaying) applyVideoRate(video);
    if (effectivePlaying && video.paused) void video.play().catch(() => undefined);
    else if (!effectivePlaying && !video.paused) video.pause();
    if (!canCorrectMedia(target.id, video.dataset.segmentId, video.seeking, video.readyState)) return;
    const expected = videoOffset(target, masterSeconds);
    if (!effectivePlaying) {
      const correction = driftCorrection(video.currentTime, expected, .15);
      if (correction !== null) video.currentTime = correction;
      return;
    }
    const now = performance.now();
    if (owner) {
      // The clock already follows small decoder drift. Only recover a large,
      // persistent-scale offset here; repeated primary seeks stall all cameras.
      const correction = driftCorrection(video.currentTime, expected, Math.max(1.25, driftTolerance(effectiveRate) * 1.75));
      if (correction !== null && now - (ownerSeeks.current.get(video) ?? -Infinity) >= 3000) {
        ownerSeeks.current.set(video, now);
        video.currentTime = correction;
      }
      return;
    }
    if (video.readyState < 3 || video.paused) return;
    const key = `${seekRevision}:${target.id}:${effectiveRate}`;
    const old = nudges.current.get(video);
    const action = mediaSyncStep({current: video.currentTime, expected, rate: effectiveRate, now, previous: old?.key === key ? old.state : undefined});
    nudges.current.set(video, {key,state:action.state});
    if (action.kind === "seek") video.currentTime = action.at;
    if (action.kind === "rate" && Math.abs(video.playbackRate - action.rate) > .008) setSupportedPlaybackRate(video, action.rate);
  }

  useEffect(() => {
    if (view !== "control") { setGroupSyncing(false); return; }
    const inspect = () => {
      const result = { aligned: 0, playable: 0, pending: 0, gaps: 0 };
      for (const id of visiblePlaybackIds) {
        const target = segmentAt(segmentsByCamera.get(id) ?? [], masterRef.current);
        if (timelinePending.includes(id)) { result.pending++; continue; }
        if (!target || timelineFailed.includes(id)) { result.gaps++; continue; }
        result.playable++;
        const video = videos.current[id];
        if (video && canCorrectMedia(target.id, video.dataset.segmentId, video.seeking, video.readyState)
          && Math.abs(video.currentTime - videoOffset(target, masterRef.current)) <= Math.max(.35, effectiveRate * .12)) result.aligned++;
      }
      setSyncSnapshot((old) => old.aligned === result.aligned && old.playable === result.playable && old.pending === result.pending && old.gaps === result.gaps ? old : result);
    };
    inspect();
    const timer = window.setInterval(inspect, 400);
    return () => window.clearInterval(timer);
  }, [view, visiblePlaybackIds, segmentsByCamera, timelinePending, timelineFailed, effectiveRate]);

  const seekTo = (next: number | ((value: number) => number)) => {
    setFocus({ until: {}, pulseUntil: {} });
    setPrimarySyncing(true);
    setMaster((current) => {
      const value = typeof next === "function" ? next(current) : next;
      masterRef.current = value;
      focusMasterRef.current = value - .001;
      clockRef.current = { master: value, wall: performance.now() };
      return value;
    });
    setSeekRevision((value) => value + 1);
  };
  useEffect(() => {
    const restoreHistory = () => {
      const next = initialState();
      urlView.current = next.view;
      setPlaying(false);
      setView(next.view);
      setDate(next.date);
      setRate(next.rate);
      setAutoFocus(next.autoFocus);
      setSearchMode(new URLSearchParams(location.search).get("section") === "archives" ? "archives" : "recordings");
      if (next.view === "live") setLiveSelected(next.selected);
      else setSelected((old) => cameras.length ? resolveCameraSelection(cameras, next.selected.length ? next.selected : old) : next.selected);
      seekTo(next.master);
    };
    window.addEventListener("popstate", restoreHistory);
    return () => window.removeEventListener("popstate", restoreHistory);
  }, [cameras]);
  useEffect(() => {
    if (window.matchMedia("(max-width: 740px)").matches) window.scrollTo({top: 0, behavior: "instant"});
  }, [view]);
  const navigateEvent = (direction: 1 | -1) => {
    const target = direction === 1 ? events.find((event) => Date.parse(event.at) / 1000 > master) : [...events].reverse().find((event) => Date.parse(event.at) / 1000 < master);
    if (target) { seekTo(Date.parse(target.at) / 1000); setSelected((old) => includeCameraScope(old, target.cameraId, orderedIds)); setView("control"); }
  };
  const recoverMediaIndex = () => {
    if (mediaRecovery.current) return;
    mediaRecovery.current = true;
    setTimelineRevision((value) => value + 1);
  };
  const changeDate = (next: string) => { if (parseKSTSecond(next, "00:00:00") === null) return; setDate(next); seekTo(kstSecond(next, formatTime(master))); };
  const changeClock = (next: string) => { const value = parseKSTSecond(date, next); if (value !== null) seekTo(value); };
  const openSearch = () => { setSearchMode("recordings"); if (view !== "search") setDate(kstDateAt(Date.now() / 1000)); setView("search"); };
  const setCamera = (next: string) => setSelected(next === "all" ? cameras.slice(0, cameraLimit).map((camera) => camera.id) : [next]);
  const chooseRecordedCamera = (camera: string) => {
    if (!orderedIds.includes(camera)) return;
    setSelected([camera]); setPrimaryCamera(camera); setRecordingLayout("single");
    setPinned(null); setFocus({ until: {}, pulseUntil: {} }); setLayoutSyncing(false);
    seekTo(masterRef.current);
  };
  const applyRecordedGroup = (requested: string[]) => {
    const ids = resolveCameraSelection(cameras, requested);
    if (!ids.length) return;
    setSelected(ids);
    if (!ids.includes(primaryCamera)) setPrimaryCamera(ids[0]);
    setPinned(null); setFocus({ until: {}, pulseUntil: {} });
    if (ids.length > 1 && recordingLayout === "single") {
      setLayoutSyncing(playing); setRecordingLayout("primary");
    } else setLayoutSyncing(false);
    seekTo(masterRef.current);
  };
  const playRecordedClip = (camera: string, at: number) => {
    if (!orderedIds.includes(camera) || !Number.isFinite(at)) return;
    const day = kstDateAt(at);
    if (day !== date) setDate(day);
    if (!selected.includes(camera)) setSelected([camera]);
    setPrimaryCamera(camera);
    setPinned(null);
    seekTo(at);
    setPlaying(true);
  };
  const favoriteRangeLabel = (cameraId: string | null, atSecond = master) => {
    const ids = cameraId ? [cameraId] : shownCameras.map((camera) => camera.id);
    const ranges = ids.map((id) => {
      const segment = segmentAt(segments.filter((item) => item.cameraId === id && !item.compactArchive), atSecond);
      if (!segment) return null;
      return { id, start: Date.parse(segment.start) / 1000, end: Date.parse(segment.end) / 1000 };
    }).filter((range): range is { id: string; start: number; end: number } => Boolean(range));
    if (!ranges.length) return timelineLoading ? text("백업 범위 확인 중", "Archive range checking") : text("백업할 녹화 구간 없음", "No recording range to archive");
    const first = ranges[0];
    const sameRange = ranges.every((range) => range.start === first.start && range.end === first.end);
    const range = formatKSTRange(first.start, first.end, language);
    if (sameRange) return `${text("백업 범위", "Archive range")}: ${range}${ranges.length > 1 ? ` · ${ranges.length}${text("대", " cameras")}` : ""}`;
    return `${text("백업 범위", "Archive ranges")}: ${ranges.map((item) => `${cameraTitle(cameras, item.id)} ${formatKSTRange(item.start, item.end, language)}`).join(" · ")}`;
  };
  const pinFocus = () => setPinned((old) => old ? null : focused);
  const removeFavorite = (favorite: Favorite) => {
    const next = favorites.filter((item) => item.id !== favorite.id);
    if (next.length === favorites.length) return;
    if (!safeStorageSet(browserStorage(), favoritesKey, serializeFavorites(next))) { setNotice(text("즐겨찾기를 해제할 수 없습니다. 브라우저 저장소 권한과 용량을 확인해 주세요.", "Could not remove the favorite. Check browser storage permissions and capacity.")); return; }
    setFavorites(next);
    setNotice(text("즐겨찾기를 해제했습니다. 진행 중이거나 검증된 백업은 유지됩니다.", "Favorite removed. Pending and verified archive copies are retained."));
  };
  const toggleFavorite = (cameraId: string | null) => {
    const atSecond = Math.floor(masterRef.current);
    const at = isoAt(atSecond);
    const archiveRange = favoriteRangeLabel(cameraId, atSecond);
    const existing = favorites.find((item) => item.cameraId === cameraId && item.at === at);
    if (existing) { removeFavorite(existing); return; }
    const next = [...favorites, { id: `${cameraId || "all"}:${at}`, cameraId, at }];
    if (!safeStorageSet(browserStorage(), favoritesKey, serializeFavorites(next))) { setNotice(text("즐겨찾기를 저장할 수 없습니다. 브라우저 저장소 권한과 용량을 확인해 주세요.", "Could not save the favorite. Check browser storage permissions and capacity.")); return; }
    setFavorites(next);
    const scopes = cameraId ? [cameraId] : selected;
    const cameraIds = scopes.filter((id) => {
      const target = segmentAt(segments.filter((item) => item.cameraId === id), atSecond);
      return !target?.compactArchive;
    });
    if (!cameraIds.length) { setNotice(text("즐겨찾기를 저장했습니다. 압축본은 별도 보존되지 않아요.", "Favorite saved. Compact archive copies are not separately preserved.")); return; }
    setNotice(text(`즐겨찾기를 저장했습니다 · ${archiveRange} · 백업 요청`, `Favorite saved · ${archiveRange} · archive requested`));
    void rewindAPI.createArchive({ at, cameraIds }).then((archive) => {
      setNotice(archive.status === "verified" ? text(`즐겨찾기 백업 검증 완료 · ${archiveRange}`, `Favorite archive verified · ${archiveRange}`) : text(`즐겨찾기 백업 요청 접수 · ${archiveRange}`, `Favorite archive request accepted · ${archiveRange}`));
    }).catch(() => setNotice(text("즐겨찾기는 저장했지만 백업을 요청하지 못했습니다. 보조 드라이브 상태를 확인해 주세요.", "Favorite saved, but the archive request failed. Check the secondary drive.")));
  };
  const jumpFavorite = (favorite: Favorite) => {
    const target = Date.parse(favorite.at) / 1000;
    if (!Number.isFinite(target)) return;
    if (favorite.cameraId) {
      setSelected((old) => includeCameraScope(old, favorite.cameraId, cameras.map((camera) => camera.id)));
      if (cameras.some((camera) => camera.id === favorite.cameraId)) setPrimaryCamera(favorite.cameraId);
    }
    setDate(kstDateAt(target)); seekTo(target); setView("control");
  };
  const setAudio = (cameraId: string, hasAudio: boolean | null) => setAudibleCamera((current) => toggleAudible(current, cameraId, hasAudio));
  const openRecorded = (cameraId: string, at: string) => {
    const target = Date.parse(at) / 1000;
    if (!Number.isFinite(target)) { setNotice(text("최근 녹화 시각을 확인할 수 없습니다.", "The latest recording time is unavailable.")); return; }
    setSelected((current) => includeCameraScope(current, cameraId, cameras.map((camera) => camera.id)));
    setPrimaryCamera(cameraId); setDate(kstDateAt(target)); seekTo(target); setView("control");
  };
  const headerSecond = recordedView ? master : liveNow;
  const modeLabel = view === "control" ? text("녹화 재생", "Playback") : view === "live" ? text("실시간 관제", "Live") : view === "search" ? text("검색", "Search") : view === "favorites" ? text("즐겨찾기", "Favorites") : text("홈", "Home");

  return <main className="console" data-view={view}>
    <header className="topbar">
      <div className="brand"><img className="brand-logo" src={rewindLogo} width="30" height="30" alt="" /><span>Shinobi Rewind</span></div>
      <nav className="primary-navigation" aria-label={text("주요 보기", "Primary views")}>
        <button className={view === "home" ? "active" : ""} aria-current={view === "home" ? "page" : undefined} onClick={() => setView("home")}><House aria-hidden="true" /><span>{text("홈", "Home")}</span></button>
        <button className={view === "live" ? "active" : ""} aria-current={view === "live" ? "page" : undefined} onClick={() => setView("live")}><Broadcast aria-hidden="true" /><span>{text("실시간", "Live")}</span></button>
        <button className={view === "control" ? "active" : ""} aria-current={view === "control" ? "page" : undefined} onClick={() => setView("control")}><Play aria-hidden="true" /><span>{text("녹화", "Playback")}</span></button>
        <button className={view === "search" ? "active" : ""} aria-current={view === "search" ? "page" : undefined} onClick={openSearch}><MagnifyingGlass aria-hidden="true" /><span>{text("검색", "Search")}</span></button>
        <button className={view === "favorites" ? "active" : ""} aria-current={view === "favorites" ? "page" : undefined} onClick={() => setView("favorites")}><Star aria-hidden="true" /><span>{text("즐겨찾기", "Favorites")}</span></button>
      </nav>
		<div className="view-context"><span>{modeLabel}</span><time className="clock" dateTime={isoAt(headerSecond)}><span>{kstDateAt(headerSecond)} · </span><strong>{formatTime(headerSecond)}</strong> KST</time></div>
		<div className="language-switch" role="group" aria-label={text("언어", "Language")}><button className={language === "ko" ? "active" : ""} aria-pressed={language === "ko"} onClick={() => setLanguage("ko")}>한국어</button><button className={language === "en" ? "active" : ""} aria-pressed={language === "en"} onClick={() => setLanguage("en")}>English</button></div>

    </header>
    {view === "home" ? <HomeDashboard favorites={favorites} onLive={() => setView("live")} onControl={() => setView("control")} onSearch={openSearch} onFavorites={() => setView("favorites")} onFavorite={jumpFavorite} /> : view === "favorites" ? <FavoritesView favorites={favorites} cameras={cameras} onOpen={jumpFavorite} onRemove={removeFavorite} onBack={() => setView("home")} onArchives={() => { setSearchMode("archives"); setView("search"); }} /> : view === "live" ? <LiveView selected={liveSelected ?? []} onSelect={setLiveSelected} onRecorded={openRecorded} onNotice={setNotice} /> : view === "search" ? <SearchView key={searchMode} initialMode={searchMode} date={date} cameras={cameras} selected={selected} segments={segments} events={events} favorites={favorites} capability={capability} eventState={eventState} timelineLoading={timelineLoading} timelineFailed={timelineFailed} onDate={changeDate} onTime={changeClock} onCamera={setCamera} onOpen={() => setView("control")} /> : <ControlView {...{ date, cameras: shownCameras, allCameras: cameras, selectedIds: selected, chooseRecordedCamera, applyRecordedGroup, playRecordedClip, segments, timelineLoading, timelinePending, timelineFailed, events, capability, eventState, master, seekTo, seekRevision, primaryCamera: effectivePrimaryCamera, actualClockCamera, setPrimaryCamera, primaryRatio, setPrimaryRatio, setPrimarySyncing, primarySyncing, groupSyncing, setGroupSyncing, setVisiblePlaybackIds, syncSnapshot, layoutSyncing, setLayoutSyncing, recordingLayout, setRecordingLayout, rate, effectiveRate, setRate, playing, setPlaying, autoFocus, setAutoFocus, focused, focus, pinned, pinFocus, videos, syncVideo, navigateEvent, recoverMediaIndex, favorites, toggleFavorite, favoriteRange: favoriteRangeLabel(effectivePrimaryCamera || null), audibleCamera: rate > 4 ? null : audibleCamera, setAudio, setNotice, changeDate, changeClock }} />}
    {notice && <div className="notice" role="status" onAnimationEnd={() => setNotice("")}>{notice}</div>}
  </main>;
}

function RateControl({ rate, setRate }: { rate: number; setRate: (value: number) => void }) {
  const { text } = useLanguage();
  const [draft, setDraft] = useState(rate.toFixed(2));
  useEffect(() => setDraft(rate.toFixed(2)), [rate]);
  const commit = () => {
    const value = parseRateDraft(draft);
    if (value === null) { setDraft(rate.toFixed(2)); return; }
    setRate(value); setDraft(value.toFixed(2));
  };
  return <label className="custom-rate">{text("배속", "Speed")}<input type="range" min="0.25" max={maxRate} step="0.05" value={rate} onChange={(event) => setRate(clampRate(event.target.value))} /><input type="number" min="0.25" max={maxRate} step="0.05" value={draft} onChange={(event) => setDraft(event.target.value)} onBlur={commit} onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); if (event.key === "Escape") { setDraft(rate.toFixed(2)); event.currentTarget.blur(); } }} aria-label={text("사용자 지정 재생 속도", "Custom playback speed")} /><output>{rate.toFixed(2)}x</output></label>;
}

function TimeJumpControl({ master, onChange }: { master: number; onChange: (value: string) => void }) {
  const { text } = useLanguage();
  const [draft, setDraft] = useState(formatTime(master));
  const editing = useRef(false);
  const cancel = useRef(false);
  const value = formatTime(master);
  useEffect(() => { if (!editing.current) setDraft(value); }, [value]);
  const commit = () => {
    editing.current = false;
    if (!cancel.current && (/^\d{2}:\d{2}:\d{2}$/.test(draft) || /^\d{2}:\d{2}$/.test(draft))) onChange(draft); else setDraft(value);
    cancel.current = false;
  };
  return <label className="time-jump">{text("시간 이동", "Jump time")}<input type="time" step="1" value={draft} onFocus={() => { editing.current = true; }} onChange={(event) => setDraft(event.target.value)} onBlur={commit} onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); if (event.key === "Escape") { cancel.current = true; event.currentTarget.blur(); } }} aria-label={text("재생 시간 이동", "Jump to playback time")} /></label>;
}

function ControlView(props: { date: string; cameras: Camera[]; allCameras: Camera[]; selectedIds: string[]; chooseRecordedCamera: (id: string) => void; applyRecordedGroup: (ids: string[]) => void; playRecordedClip: (id: string, at: number) => void; segments: Segment[]; timelineLoading: boolean; timelinePending: string[]; timelineFailed: string[]; events: Event[]; capability: Capability; eventState: string; master: number; seekTo: (value: number | ((value: number) => number)) => void; seekRevision: number; primaryCamera: string; actualClockCamera: string; setPrimaryCamera: (value: string) => void; primaryRatio: number; setPrimaryRatio: (value: number) => void; setPrimarySyncing: (value: boolean) => void; primarySyncing: boolean; groupSyncing: boolean; setGroupSyncing: (syncing: boolean) => void; setVisiblePlaybackIds: (ids: string[]) => void; syncSnapshot: {aligned:number; playable:number; pending:number; gaps:number}; layoutSyncing: boolean; setLayoutSyncing: (value: boolean) => void; recordingLayout: RecordingLayout; setRecordingLayout: (value: RecordingLayout) => void; rate: number; effectiveRate: number; setRate: (value: number) => void; playing: boolean; setPlaying: (value: boolean | ((value: boolean) => boolean)) => void; autoFocus: boolean; setAutoFocus: (value: boolean) => void; focused: string[]; focus: FocusState; pinned: string[] | null; pinFocus: () => void; videos: React.MutableRefObject<Record<string, HTMLVideoElement>>; syncVideo: (camera: Camera, video: HTMLVideoElement) => void; navigateEvent: (direction: 1 | -1) => void; recoverMediaIndex: () => void; favorites: Favorite[]; toggleFavorite: (camera: string | null) => void; favoriteRange: string; audibleCamera: string | null; setAudio: (camera: string, hasAudio: boolean | null) => void; setNotice: (message: string) => void; changeDate: (day: string) => void; changeClock: (value: string) => void }) {
  const { language, text } = useLanguage();
  const { date, cameras, allCameras, selectedIds, chooseRecordedCamera, applyRecordedGroup, playRecordedClip, segments, timelineLoading, timelinePending, timelineFailed, events, capability, eventState, master, seekTo, seekRevision, primaryCamera, actualClockCamera, setPrimaryCamera, primaryRatio, setPrimaryRatio, setPrimarySyncing, primarySyncing, groupSyncing, setGroupSyncing, setVisiblePlaybackIds, syncSnapshot, layoutSyncing, setLayoutSyncing, recordingLayout, setRecordingLayout, rate, effectiveRate, setRate, playing, setPlaying, autoFocus, setAutoFocus, focused, focus, pinned, pinFocus, videos, syncVideo, navigateEvent, recoverMediaIndex, favorites, toggleFavorite, favoriteRange, audibleCamera, setAudio, setNotice, changeDate, changeClock } = props;
  const controlRef = useRef<HTMLDivElement | null>(null);
  const [fullscreenCamera, setFullscreenCamera] = useState<string | null>(null);
  const motionEnabled = capability.motion === "available";
  const favoriteAt = (camera: string | null) => favorites.some((item) => item.cameraId === camera && Math.floor(Date.parse(item.at) / 1000) === Math.floor(master));
  const immersive = useImmersive(controlRef, () => {
    if (playing && recordingLayoutExpands("single", recordingLayout)) setLayoutSyncing(true);
    setFullscreenCamera(null);
  });
  const toggleFullscreen = async (camera: string) => {
    if (immersive.mode) { await immersive.close(); return; }
    setFullscreenCamera(camera);
    await immersive.open();
  };
  const changeLayout = (value: RecordingLayout) => {
    setLayoutSyncing(playing && recordingLayoutExpands(recordingLayout, value));
    setRecordingLayout(value);
  };
  const [historyOpen, setHistoryOpen] = useState(false);
  const historyDialog = useRef<HTMLDialogElement | null>(null);
  const historyTrigger = useRef<HTMLButtonElement | null>(null);
  const displayCamera = fullscreenCamera || actualClockCamera || primaryCamera || cameras[0]?.id || "";
  const cameraSegments = useMemo(() => segments.filter((entry) => entry.cameraId === displayCamera), [segments, displayCamera]);
  const currentClip = segmentAt(cameraSegments, master);
  const waitingForIndex = timelinePending.includes(displayCamera);
  const indexFailed = timelineFailed.includes(displayCamera);
  const dayStart = kstSecond(date, "00:00:00");
  const wholeSecond = Math.floor(master);
  const altClip = useMemo(() => nextPlaybackClip(cameraSegments, wholeSecond, dayStart, dayStart + 86400), [cameraSegments, wholeSecond, dayStart]);
  const history = () => {
    const dialog = historyDialog.current;
    if (!dialog || dialog.open) return;
    setHistoryOpen(true);
    dialog.showModal();
  };
  const playFromHistory = (camera: string, at: number) => {
    historyDialog.current?.close();
    playRecordedClip(camera, at);
  };
  const mobileOnlyOne = recordingLayout === "single" || cameras.length <= 1;
  const waiting = primarySyncing || layoutSyncing || groupSyncing || waitingForIndex;
  const status = waiting ? (playing ? text("영상 준비 중", "Buffering") : text("녹화 확인 중", "Checking footage"))
    : indexFailed ? text("녹화 조회 실패", "Recording unavailable")
      : capability.demo || !currentClip ? text("이 시각 재생할 영상 없음", "No playable recording at this time")
        : playing ? text("재생 중", "Playing") : text("일시 정지", "Paused");
  const normalSpeed = speeds.includes(rate) ? String(rate) : "custom";
  const skip = (steps: number) => seekTo((value) => value + steps);
  return <div ref={controlRef} role={immersive.mode === "viewport" ? "dialog" : undefined} aria-modal={immersive.mode === "viewport" ? true : undefined} aria-label={immersive.mode ? text("녹화 영상 전체화면", "Recording fullscreen") : undefined} className={`control-view ${immersive.mode === "viewport" ? "viewport-immersive" : ""}`}>
    {immersive.mode && <div className="immersive-toolbar"><span>{cameraTitle(allCameras, displayCamera)} · {text("녹화 재생", "Playback")}</span>{immersive.mode === "viewport" && fullscreenCamera && canOpenVideoFullscreen(videos.current[fullscreenCamera]) && <button type="button" onClick={() => { if (!openVideoFullscreen(videos.current[fullscreenCamera])) setNotice(text("영상 전체화면을 열 수 없습니다.", "Could not open video fullscreen.")); }}>{text("영상만 전체화면", "Fullscreen video only")}</button>}<button type="button" data-immersive-trigger onClick={() => void immersive.close()}>{text("전체화면 닫기", "Exit fullscreen")}</button></div>}
    <section className="controls playback-controls">
      <div className="playback-heading"><h1>{text("녹화 관제", "Recorded monitoring")}</h1><p>{cameras.length}/{allCameras.length} {text("대 선택", "cameras selected")}{displayCamera ? ` · ${cameraTitle(allCameras, displayCamera)}` : ""}</p></div>
      <RecordedCameraPicker cameras={allCameras} selectedIds={selectedIds} primaryId={primaryCamera} onChooseCamera={chooseRecordedCamera} onApplyGroup={applyRecordedGroup} />
      <details className="playback-options"><summary>{text("보기 설정", "View settings")}</summary>
        <div className="playback-options-panel">
          <div className="layout-presets" aria-label={text("녹화 레이아웃", "Recording layout")}>{([['grid', cameras.length === cameraLimit ? '4×2' : '3×2', cameras.length === cameraLimit ? '4×2' : '3×2'], ['primary', '주 화면', 'Primary'], ['quad', '2×2', '2×2'], ['single', '한 대', 'One camera']] as const).map(([value, ko, en]) => <button type="button" className={recordingLayout === value ? "active" : ""} aria-pressed={recordingLayout === value} onClick={() => changeLayout(value)} key={value}>{text(ko, en)}</button>)}</div>
          <div className="toggle-wrap"><span>{text("모션 자동 포커스", "Motion auto-focus")} <Info aria-hidden="true" /></span><button type="button" className={`toggle ${autoFocus && motionEnabled ? "on" : ""}`} role="switch" aria-checked={autoFocus && motionEnabled} aria-label={text("모션 자동 포커스", "Motion auto-focus")} disabled={!motionEnabled} onClick={() => setAutoFocus(!autoFocus)}><span /></button></div>
          <button className="ghost" onClick={pinFocus} disabled={!focused.length}>{pinned ? text("포커스 고정 해제", "Unpin focus") : text("포커스 고정", "Pin focus")}</button>
          <button className="ghost" onClick={() => setPrimaryRatio(defaultPrimaryRatio)}>{text("크기 초기화", "Reset size")}</button>
          <span className={`motion-status ${capability.motion}`}>{localizeMessage(capability.message, language)}</span>
        </div>
      </details>
      <div className="playback-overview" aria-label={text("재생 상태 요약", "Playback overview")}>
        <div className="playback-overview-item"><span className="playback-overview-label">{text("기준 카메라", "Clock camera")}</span><strong className="playback-overview-value">{displayCamera ? cameraTitle(allCameras, displayCamera) : text("미선택", "Not selected")}</strong><span className="playback-overview-pill" data-tone={currentClip?.compactArchive ? "low" : "neutral"}>{currentClip ? currentClip.compactArchive ? text("저용량", "Low bitrate") : text("원본", "Original") : text("구간 없음", "No clip")}</span></div>
        <div className="playback-overview-item"><span className="playback-overview-label">{text("카메라 동기화", "Camera sync")}</span><strong className="playback-overview-value">{syncSnapshot.playable ? `${syncSnapshot.aligned}/${syncSnapshot.playable}` : "–"}</strong><span className="playback-overview-pill" data-tone={waiting || (syncSnapshot.playable > 0 && syncSnapshot.aligned < syncSnapshot.playable) ? "warn" : syncSnapshot.playable ? "good" : "neutral"}>{waiting ? text("맞추는 중", "Aligning") : syncSnapshot.playable === 0 ? text("대기", "Standby") : syncSnapshot.aligned === syncSnapshot.playable ? text("맞음", "Aligned") : text("일부 지연", "Some delayed")}</span>{(syncSnapshot.gaps > 0 || syncSnapshot.pending > 0) && <small className="playback-overview-note">{text(`영상 미확인 ${syncSnapshot.gaps + syncSnapshot.pending}대`, `${syncSnapshot.gaps + syncSnapshot.pending} without confirmed media`)}</small>}</div>
        <div className="playback-overview-item"><span className="playback-overview-label">{text("실제 배속", "Actual speed")}</span><strong className="playback-overview-value">{effectiveRate}×</strong>{rate !== effectiveRate && <small className="playback-overview-note">{text(`요청 ${rate}×`, `Requested ${rate}×`)}</small>}</div>
      </div>
    </section>
    <section className={`workspace ${capability.motion === "available" ? "" : "events-off"}`}>
      <div className={`player-surface ${mobileOnlyOne || immersive.mode ? "player-single" : "player-group"}`}>
        <CameraGrid layout={recordingLayout} cameras={cameras} segments={segments} timelinePending={timelinePending} timelineFailed={timelineFailed} master={master} capability={capability} focused={focused} pulses={focus.pulseUntil} primaryCamera={primaryCamera} onPrimary={setPrimaryCamera} primaryRatio={primaryRatio} onPrimaryRatio={setPrimaryRatio} onPrimarySyncing={setPrimarySyncing} onGroupSyncing={setGroupSyncing} onVisibleCameras={setVisiblePlaybackIds} layoutSyncing={layoutSyncing} onLayoutSynced={() => setLayoutSyncing(false)} seekRevision={seekRevision} playing={playing} rate={effectiveRate} videos={videos} onReady={syncVideo} onMediaMissing={recoverMediaIndex} audibleCamera={audibleCamera} onAudible={setAudio} onFavorite={toggleFavorite} isFavorite={favoriteAt} onPiPStatus={setNotice} fullscreenCamera={fullscreenCamera} onFullscreen={toggleFullscreen} />
        <section className="transport simple-transport" aria-label={text("재생 컨트롤", "Playback controls")}>
          <div className="playback-now">
            <time dateTime={isoAt(master)}>{formatTime(master)} <small>KST</small></time>
            <span className={playing && currentClip && !waiting ? "is-playing" : ""} role="status">{status}</span>
            {!playing && !waiting && !currentClip && !capability.demo && altClip && <button type="button" onClick={() => playRecordedClip(displayCamera, altClip.at)}>{altClip.next ? text("다음 녹화 재생", "Play next recording") : text("이전 녹화 재생", "Play previous recording")}</button>}
          </div>
          <div className="transport-core">
            <button type="button" onClick={() => skip(-5)} aria-label={text("5초 뒤로", "Back 5 seconds")}>−5{text("초", "s")}</button>
            <button type="button" className="play" disabled={!playing && !waiting && (!currentClip || capability.demo)} onClick={() => setPlaying((value) => !value)} aria-label={playing ? text("일시 정지", "Pause") : text("재생", "Play")}>{playing ? <Pause weight="fill" aria-hidden="true" /> : <Play weight="fill" aria-hidden="true" />}{playing ? text("일시 정지", "Pause") : text("재생", "Play")}</button>
            <button type="button" onClick={() => skip(5)} aria-label={text("5초 앞으로", "Forward 5 seconds")}>+5{text("초", "s")}</button>
          </div>
          <div className="transport-extras">
            <label className="playback-rate-select">{text("속도", "Speed")}<select value={normalSpeed} aria-label={text("재생 속도", "Playback speed")} onChange={(event) => setRate(Number(event.target.value))}>{speeds.map((speed) => <option key={speed} value={speed}>{speed}×</option>)}{normalSpeed === "custom" && <option value="custom">{rate}×</option>}</select></label>
            <button type="button" className="history-trigger" ref={historyTrigger} onClick={history}>{text("녹화 내역", "Recordings")}</button>
            <details className="transport-more transport-jump"><summary>{text("시간 이동", "Jump")}</summary><div className="transport-more-panel"><TimeJumpControl master={master} onChange={changeClock} /></div></details>
            <details className="transport-more"><summary>{text("더보기", "More")}</summary>
              <div className="transport-more-panel">
                <RateControl rate={rate} setRate={setRate} />
                <div className="transport-detail-actions">
                  <button type="button" onClick={() => navigateEvent(-1)} disabled={!events.length}><SkipBack aria-hidden="true" />{text("이전 모션", "Previous motion")}</button>
                  <button type="button" onClick={() => navigateEvent(1)} disabled={!events.length}>{text("다음 모션", "Next motion")}<SkipForward aria-hidden="true" /></button>
                  <button type="button" className={favoriteAt(displayCamera) ? "favorite-on" : ""} onClick={() => toggleFavorite(displayCamera || null)} title={favoriteRange}><Star weight={favoriteAt(displayCamera) ? "fill" : "regular"} aria-hidden="true" />{text("시각 저장", "Save time")}</button>
                </div>
                <span className="favorite-range">{favoriteRange}</span>
                {rate > 4 && <span className="audio-limit">{text("4× 초과는 브라우저에서 소리가 꺼질 수 있습니다.", "The browser may mute audio above 4×.")}</span>}
              </div>
            </details>
          </div>
          {effectiveRate !== rate && <span className="rate-limit" title={text("브라우저가 지원하는 속도로 재생합니다.", "Playback uses the rate supported by this browser.")}>{text(`요청 ${rate}× · 실제 ${effectiveRate}×`, `Requested ${rate}× · actual ${effectiveRate}×`)}</span>}
        </section>
        <Timeline day={date} segments={segments} events={events} favorites={favorites} selectedCameraIds={cameras.map((camera) => camera.id)} master={master} onSeek={seekTo} onDay={changeDate} />
      </div>
      <EventRail cameras={cameras} capability={capability} events={events} eventState={eventState} onOpen={(event) => seekTo(Date.parse(event.at) / 1000)} />
    </section>
    <dialog className="recorded-history-dialog" ref={historyDialog} aria-labelledby="recorded-history-title" onClose={() => { setHistoryOpen(false); historyTrigger.current?.focus({ preventScroll: true }); }}>
      <div className="recorded-history-dialog-header"><h2 id="recorded-history-title">{text("녹화 내역", "Recordings")}</h2><button type="button" className="ghost" onClick={() => historyDialog.current?.close()}>{text("닫기", "Close")}</button></div>
      {historyOpen && <RecordingHistory date={date} cameras={allCameras} selectedIds={selectedIds} primaryId={displayCamera} segments={segments} pendingIds={timelinePending} failedIds={timelineFailed} master={master} onDate={(day) => { setPlaying(false); changeDate(day); }} onChooseCamera={(camera) => { setPlaying(false); chooseRecordedCamera(camera); }} onPlay={playFromHistory} />}
    </dialog>
  </div>;
}

function EventRail({ cameras, capability, events, eventState, onOpen }: { cameras: Camera[]; capability: Capability; events: Event[]; eventState: string; onOpen: (event: Event) => void }) {
  const { language, text } = useLanguage();
  if (capability.motion !== "available") return <aside className="events"><header>{text("이벤트", "Events")}</header><div className="unavailable"><b>{capability.motion === "detector_off" ? text("모션 데이터 사용 불가 · detector off", "Motion data unavailable · detector off") : text("모션 데이터 확인 불가", "Motion data unavailable")}</b><span>{localizeMessage(capability.message, language)}</span><small>{text("자동 포커스와 모션 필터가 비활성화되었습니다.", "Auto-focus and motion filters are disabled.")}</small></div></aside>;
  if (eventState === "error") return <aside className="events"><header>{text("이벤트", "Events")}</header><div className="unavailable"><b>{text("이벤트 요청 실패", "Event request failed")}</b><span>{text("실제 이벤트를 만들거나 추정하지 않습니다.", "No events are fabricated or inferred.")}</span></div></aside>;
  return <aside className="events"><header>{text("이벤트", "Events")} ({events.length}){eventState === "loading" ? ` · ${text("불러오는 중", "Loading")}` : ""}</header>{events.length ? events.map((event) => <button className="event-item" onClick={() => onOpen(event)} key={`${event.cameraId}-${event.id}`}><span className="event-dot" /><b>{cameraTitle(cameras, event.cameraId)}</b><small>{formatTime(Date.parse(event.at) / 1000)} · {text("모션", "Motion")}</small></button>) : <div className="unavailable"><b>{eventState === "loading" ? text("카메라별 이벤트 확인 중", "Checking camera events") : eventState === "partial" ? text("일부 이벤트만 표시", "Showing partial events") : text("이벤트 없음", "No events")}</b><span>{eventState === "loading" ? text("응답한 카메라부터 표시합니다.", "Events appear as each camera responds.") : eventState === "partial" ? text("응답한 카메라의 실제 이벤트만 표시합니다.", "Only events from responding cameras are shown.") : capability.motionSource ? text("분석 완료 구간에서 이벤트가 발견되지 않았습니다. 미분석 구간은 제외됩니다.", "No events were detected in analyzed intervals. Unanalyzed intervals are excluded.") : text("선택 기간에 저장된 이벤트가 없습니다.", "No events were saved in the selected period.")}</span></div>}</aside>;
}
