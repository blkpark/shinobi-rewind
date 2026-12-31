import { CaretLeft, CaretRight, Crosshair, Play } from "@phosphor-icons/react";
import { useId, useMemo, useState } from "react";
import { cameraLabel } from "../lib/camera.js";
import { useLanguage } from "../lib/i18n";
import { parseKSTSecond } from "../lib/interaction.js";
import { nearestRecordingIndex, recordingHistoryAt, recordingHistoryEntries } from "../lib/recordingHistory.js";
import type { Camera, Segment } from "../lib/types";
import "./RecordingHistory.css";

export type RecordingHistoryProps = {
  date: string;
  cameras: readonly Camera[];
  selectedIds: readonly string[];
  primaryId: string;
  segments: readonly Segment[];
  pendingIds: readonly string[];
  failedIds: readonly string[];
  master: number;
  onDate: (day: string) => void;
  onChooseCamera: (cameraId: string) => void;
  onPlay: (cameraId: string, at: number) => void;
};

const selectedScope = "selected";
const pageSize = 16;
const clock = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Seoul", hourCycle: "h23", hour: "2-digit", minute: "2-digit", second: "2-digit" });
const cameraOption = (id: string) => `camera:${id}`;

export function RecordingHistory({ date, cameras, selectedIds, primaryId, segments, pendingIds, failedIds, master, onDate, onChooseCamera, onPlay }: RecordingHistoryProps) {
  const { text } = useLanguage();
  const labelId = useId();
  const [filter, setFilter] = useState(selectedScope);
  const [pageState, setPageState] = useState({ scope: "", number: 0 });
  const filteredId = filter.startsWith("camera:") && selectedIds.includes(filter.slice(7)) ? filter.slice(7) : "";
  const cameraScope = useMemo(() => filteredId ? [filteredId] : [...selectedIds], [filteredId, selectedIds]);
  const entries = useMemo(() => recordingHistoryEntries(segments, date, cameraScope), [segments, date, cameraScope]);
  const markerCamera = filteredId || (cameraScope.includes(primaryId) ? primaryId : cameraScope[0]);
  const current = recordingHistoryAt(entries, master, markerCamera);
  const pendingCount = cameraScope.filter((id) => pendingIds.includes(id)).length;
  const failedCount = cameraScope.filter((id) => failedIds.includes(id) && !pendingIds.includes(id)).length;
  const scopeKey = JSON.stringify([date, cameraScope]);
  const totalPages = Math.max(1, Math.ceil(entries.length / pageSize));
  const page = Math.min(pageState.scope === scopeKey ? pageState.number : 0, totalPages - 1);
  const setPage = (number: number) => setPageState({ scope: scopeKey, number });
  const dayStart = parseKSTSecond(date, "00:00:00");
  const endLabel = (seconds: number) => dayStart !== null && seconds === dayStart + 86400 ? "24:00:00" : clock.format(new Date(seconds * 1000));
  const visible = entries.slice(page * pageSize, (page + 1) * pageSize);
  const cameraMap = useMemo(() => new Map(cameras.map((camera) => [camera.id, cameraLabel(camera)])), [cameras]);
  const titleOf = (id: string) => cameraMap.get(id)?.title ?? text("카메라", "Camera");
  const moveToCurrent = () => {
    const index = nearestRecordingIndex(entries, master, markerCamera);
    if (index >= 0) setPage(Math.floor(index / pageSize));
  };

  return <div className="recording-history">
    <div className="recording-history-filters">
      <label>{text("날짜 (KST)", "Date (KST)")}<input type="date" value={date} onChange={(event) => {
        const next = event.currentTarget.value;
        if (parseKSTSecond(next, "00:00:00") !== null) onDate(next);
      }} /></label>
      <label>{text("카메라", "Camera")}<select value={filteredId ? cameraOption(filteredId) : selectedScope} onChange={(event) => {
        const value = event.currentTarget.value;
        setFilter(value);
        if (value.startsWith("camera:")) {
          const id = value.slice(7);
          if (!selectedIds.includes(id)) onChooseCamera(id);
        }
      }}>
        <option value={selectedScope}>{text(`선택 카메라 전체 (${selectedIds.length})`, `All selected (${selectedIds.length})`)}</option>
        {cameras.map((camera) => { const label = cameraMap.get(camera.id); return <option key={camera.id} value={cameraOption(camera.id)}>{label?.title}{label?.subtitle ? ` · ${label.subtitle}` : ""}</option>; })}
      </select></label>
    </div>
    <div className="recording-history-heading">
      <p id={labelId} role="status">{entries.length
        ? text(`재생 가능한 구간 ${entries.length}개`, `${entries.length} playable clips`)
        : pendingCount ? text("녹화 목록 불러오는 중", "Loading recordings")
        : failedCount ? text("녹화 목록을 확인하지 못했어요.", "Could not check recordings.")
        : !cameraScope.length ? text("카메라를 선택하세요.", "Choose a camera.")
        : text("이 날짜에 재생 가능한 녹화가 없어요.", "No playable recordings for this date.")}</p>
      {entries.length > pageSize && <button className="recording-history-action" type="button" onClick={moveToCurrent}><Crosshair size={15} aria-hidden="true" />{text("현재 시각 근처", "Near current time")}</button>}
    </div>
    {(pendingCount > 0 || failedCount > 0) && (entries.length > 0 || pendingCount > 0 && failedCount > 0) && <p className="recording-history-state" role="status">
      {pendingCount > 0 && <span>{text(`${pendingCount}대 불러오는 중`, `${pendingCount} loading`)}</span>}
      {failedCount > 0 && <span>{text(`${failedCount}대 확인 불가`, `${failedCount} unavailable`)}</span>}
    </p>}
    {visible.length > 0 && <ul className="recording-history-list" aria-labelledby={labelId}>{visible.map((entry) => {
      const active = current?.id === entry.id;
      const title = titleOf(entry.cameraId);
      const rangeStart = clock.format(new Date(entry.start * 1000));
      const rangeEnd = endLabel(entry.end);
      const source = entry.compact ? text("저용량", "Low bitrate") : text("원본", "Original");
      return <li key={entry.id}>
        <button type="button" className="recording-history-row" aria-current={active ? "time" : undefined} onClick={() => onPlay(entry.cameraId, entry.start)}>
          <span className="recording-history-row-content">
            <span className="recording-history-range"><time dateTime={new Date(entry.start * 1000).toISOString()}>{rangeStart}</time><span aria-hidden="true"> – </span><time dateTime={new Date(entry.end * 1000).toISOString()}>{rangeEnd}</time></span>
            <span className="recording-history-caption"><strong>{title}</strong><span className={`recording-history-source ${entry.compact ? "is-compact" : ""}`}>{source}</span>{active && <span className="recording-history-current">{text("현재 위치", "Current position")}</span>}</span>
          </span>
          <span className="recording-history-play"><Play weight="fill" size={14} aria-hidden="true" /><span>{text("재생", "Play")}</span></span>
        </button>
      </li>;
    })}</ul>}
    {totalPages > 1 && <nav className="recording-history-pages" aria-label={text("녹화 목록 페이지", "Recording history pages")}>
      <button className="recording-history-action" type="button" aria-label={text("이전 페이지", "Previous page")} disabled={page === 0} onClick={() => setPage(page - 1)}><CaretLeft size={16} aria-hidden="true" /></button>
      <span aria-live="polite">{page + 1} / {totalPages}</span>
      <button className="recording-history-action" type="button" aria-label={text("다음 페이지", "Next page")} disabled={page >= totalPages - 1} onClick={() => setPage(page + 1)}><CaretRight size={16} aria-hidden="true" /></button>
    </nav>}
  </div>;
}
