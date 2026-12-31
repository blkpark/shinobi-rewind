import { ArrowClockwise, ArrowRight, Broadcast, ClockCounterClockwise, MagnifyingGlass, Star, VideoCamera } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import { rewindAPI } from "../lib/api";
import { cameraLabel, cameraLimit } from "../lib/camera.js";
import { useLanguage } from "../lib/i18n";
import { kstDateAt, type Favorite } from "../lib/interaction.js";
import type { Camera, LiveCapability, RecordingSummary } from "../lib/types";
import "./HomeDashboard.css";

type Reading<T> = { state: "loading" | "error" } | { state: "ready"; value: T };
type Coverage = { date: string; summary: RecordingSummary | null; totalCameras: number };

export type HomeDashboardProps = {
  favorites: readonly Favorite[];
  onLive: () => void;
  onControl: () => void;
  onSearch: () => void;
  onFavorites: () => void;
  onFavorite: (favorite: Favorite) => void;
};

const timeFormatter = (language: "ko" | "en") => new Intl.DateTimeFormat(language === "ko" ? "ko-KR" : "en-GB", {
  dateStyle: "medium", timeStyle: "medium", timeZone: "Asia/Seoul", hour12: false,
});

export function HomeDashboard({ favorites, onLive, onControl, onSearch, onFavorites, onFavorite }: HomeDashboardProps) {
  const { language, text } = useLanguage();
  const [cameras, setCameras] = useState<Reading<Camera[]>>({ state: "loading" });
  const [live, setLive] = useState<Reading<LiveCapability>>({ state: "loading" });
  const [coverage, setCoverage] = useState<Reading<Coverage>>({ state: "loading" });
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let current = true;
    const abort = new AbortController();
    const date = kstDateAt(Date.now() / 1000);
    setCameras({ state: "loading" });
    setLive({ state: "loading" });
    setCoverage({ state: "loading" });

    void rewindAPI.liveCapabilities(abort.signal).then(
      (value) => { if (current) setLive({ state: "ready", value }); },
      () => { if (current) setLive({ state: "error" }); },
    );
    void rewindAPI.cameras().then(
      async (value) => {
        if (!current) return;
        setCameras({ state: "ready", value });
        const ids = value.slice(0, cameraLimit).map(({ id }) => id);
        try {
          const summary = ids.length ? await rewindAPI.recordingSummary(date, date, ids) : null;
          if (current) setCoverage({ state: "ready", value: { date, summary, totalCameras: value.length } });
        } catch {
          if (current) setCoverage({ state: "error" });
        }
      },
      () => {
        if (current) { setCameras({ state: "error" }); setCoverage({ state: "error" }); }
      },
    );
    return () => { current = false; abort.abort(); };
  }, [revision]);

  const cameraItems = cameras.state === "ready" ? cameras.value : [];
  const cameraTitle = (id: string) => {
    const camera = cameraItems.find((item) => item.id === id);
    return camera ? cameraLabel(camera).title : text("카메라", "Camera");
  };
  const recentFavorites = [...favorites].filter(({ at }) => Number.isFinite(Date.parse(at))).sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, 5);
  const formatTime = timeFormatter(language);
  const today = coverage.state === "ready" ? coverage.value : null;
  const summary = today?.summary;
  const hours = summary?.days.find((day) => day.date === today?.date)?.hours;
  const responding = summary ? summary.cameraCount - summary.failedCameras.length : 0;
  const partial = Boolean(summary && today && (summary.failedCameras.length > 0 || summary.cameraCount < today.totalCameras));
  const knownCoverage = Boolean(hours && responding > 0);
  const recordedHours = hours?.filter((hour) => hour.recorded > 0 || (hour.compact ?? 0) > 0).length ?? 0;

  return <main className="rewind-home" aria-labelledby="rewind-home-title">
    <section className="rewind-home-hero">
      <div>
        <span className="rewind-home-kicker">{text("영상 관제", "VIDEO MONITORING")}</span>
        <h1 id="rewind-home-title">{text("홈 대시보드", "Home dashboard")}</h1>
        <p>{text("카메라와 오늘 녹화 상태를 확인하고 최근 즐겨찾기로 바로 이동하세요.", "Check cameras and today’s recordings, or jump back to a recent favorite.")}</p>
      </div>
      <div className="rewind-home-hero-actions">
        <button type="button" className="rewind-home-button rewind-home-primary" onClick={onControl}><ClockCounterClockwise aria-hidden="true" size={18} />{text("녹화 재생", "Open playback")}</button>
        <button type="button" className="rewind-home-button" onClick={onLive}><Broadcast aria-hidden="true" size={18} />{text("실시간 보기", "Live view")}</button>
      </div>
    </section>

    <section className="rewind-home-section" aria-labelledby="rewind-home-status">
      <div className="rewind-home-heading">
        <h2 id="rewind-home-status">{text("영상 상태", "Video status")}</h2>
        <button type="button" className="rewind-home-button rewind-home-quiet" onClick={() => setRevision((value) => value + 1)}><ArrowClockwise aria-hidden="true" size={16} />{text("새로고침", "Refresh")}</button>
      </div>
      <div className="rewind-home-status-grid">
        <article className="rewind-home-status" aria-busy={cameras.state === "loading"}>
          <h3><VideoCamera aria-hidden="true" size={19} />{text("등록 카메라", "Configured cameras")}</h3>
          <strong>{cameras.state === "ready" ? text(`${cameraItems.length}대`, String(cameraItems.length)) : cameras.state === "error" ? text("확인 불가", "Unavailable") : text("확인 중", "Checking")}</strong>
          <p>{text("등록 대수이며 실시간 연결 대수는 아니에요.", "Configured count, not the number currently streaming.")}</p>
        </article>
        <article className="rewind-home-status" aria-busy={live.state === "loading"}>
          <h3><Broadcast aria-hidden="true" size={19} />{text("실시간 스트림", "Live streaming")}</h3>
          <strong>{live.state === "ready" ? live.value.available ? text("구성됨", "Configured") : text("미구성", "Not configured") : live.state === "error" ? text("확인 불가", "Unavailable") : text("확인 중", "Checking")}</strong>
          <p>{text("개별 카메라의 연결 상태는 실시간 보기에서 확인할 수 있어요.", "Open Live view to check connections for individual cameras.")}</p>
        </article>
        <article className="rewind-home-status" aria-busy={coverage.state === "loading"}>
          <h3><ClockCounterClockwise aria-hidden="true" size={19} />{text("오늘의 녹화", "Today’s recordings")}</h3>
          <strong>{knownCoverage ? text(`${recordedHours}개 시간대`, `${recordedHours} hourly slots`) : coverage.state === "loading" ? text("확인 중", "Checking") : today?.totalCameras === 0 ? text("카메라 없음", "No cameras") : text("확인 불가", "Unavailable")}</strong>
          <p>{knownCoverage ? text(`${today?.date} KST · 영상이 있는 시간대${partial ? ` · 일부 확인 (${responding}/${today?.totalCameras}대)` : ""}`, `${today?.date} KST · slots containing footage${partial ? ` · partial (${responding}/${today?.totalCameras} cameras)` : ""}`) : text("녹화 유무를 확인하지 못한 구간은 빈 영상으로 판단하지 않아요.", "Unverified coverage is not treated as missing footage.")}</p>
        </article>
      </div>
    </section>

    <section className="rewind-home-section" aria-labelledby="rewind-home-recent">
      <div className="rewind-home-heading">
        <h2 id="rewind-home-recent"><Star aria-hidden="true" size={19} />{text("최근 즐겨찾기", "Recent favorites")}</h2>
        <button type="button" className="rewind-home-button rewind-home-quiet" onClick={onFavorites}>{text("즐겨찾기 목록", "All favorites")}<ArrowRight aria-hidden="true" size={16} /></button>
      </div>
      {recentFavorites.length ? <ul className="rewind-home-favorites">
        {recentFavorites.map((favorite) => <li key={favorite.id}><button type="button" onClick={() => onFavorite(favorite)}>
          <span><b>{favorite.label || (favorite.cameraId ? cameraTitle(favorite.cameraId) : text("전체 카메라", "All cameras"))}</b><time dateTime={favorite.at}>{formatTime.format(new Date(favorite.at))} KST</time></span><ArrowRight aria-hidden="true" size={17} />
        </button></li>)}
      </ul> : <p className="rewind-home-empty">{text("이 브라우저에 저장된 즐겨찾기가 아직 없어요.", "No favorites are saved in this browser yet.")}</p>}
    </section>

    <section className="rewind-home-search" aria-labelledby="rewind-home-search">
      <div><h2 id="rewind-home-search">{text("날짜와 시간으로 찾기", "Find by date and time")}</h2><p>{text("녹화 타임라인에서 원본과 저용량 영상을 찾을 수 있어요.", "Find originals and low-bitrate copies on the recording timeline.")}</p></div>
      <button type="button" className="rewind-home-button" onClick={onSearch}><MagnifyingGlass aria-hidden="true" size={17} />{text("영상 검색", "Search recordings")}</button>
    </section>
  </main>;
}
