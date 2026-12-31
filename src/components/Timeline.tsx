import { CaretLeft, CaretRight, ClockCounterClockwise, Minus, Plus } from "@phosphor-icons/react";
import { useMemo, useState } from "react";
import type { CSSProperties, KeyboardEvent, PointerEvent, WheelEvent } from "react";
import { favoriteTimelineRanges, timelineDragTime, timelinePointTime, type Favorite } from "../lib/interaction.js";
import { useLanguage } from "../lib/i18n";
import type { Event, Segment } from "../lib/types";

type Props = { day: string; segments: Segment[]; events: Event[]; favorites: Favorite[]; selectedCameraIds: string[]; master: number; onSeek: (seconds: number) => void; onDay: (day: string) => void };
const spans = [86400, 43200, 21600, 3600, 900];
const dayStart = (day: string) => Date.parse(`${day}T00:00:00+09:00`) / 1000;
const clock = (seconds: number) => new Date(seconds * 1000).toLocaleTimeString("en-GB", { timeZone: "Asia/Seoul", hour12: false });
const kstDay = (seconds: number) => new Date(seconds * 1000).toLocaleDateString("en-CA", { timeZone: "Asia/Seoul" });

type TimelineRange = { id: string; start: string; end: string; point?: string };
type Lane = readonly [kind: string, label: string, items: readonly TimelineRange[]];

// The colored lanes show coverage, not individual clip boundaries. Merge only
// overlapping/touching intervals within a lane; the exact media segments, motion
// points, favorite ranges, and their seek behavior remain unchanged.
function coverageRanges(items: readonly TimelineRange[]): TimelineRange[] {
  const points: TimelineRange[] = [];
  const ranges = items.flatMap((item) => {
    const start = Date.parse(item.start), end = Date.parse(item.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return [];
    if (end === start) { points.push(item); return []; }
    return [{ start, end }];
  }).sort((a, b) => a.start - b.start || a.end - b.end);
  const union: typeof ranges = [];
  for (const next of ranges) {
    const last = union[union.length - 1];
    if (last && next.start <= last.end) last.end = Math.max(last.end, next.end);
    else union.push(next);
  }
  return [...union.map(({ start, end }) => ({ id: `${start}:${end}`, start: new Date(start).toISOString(), end: new Date(end).toISOString() })), ...points];
}

function position(stamp: string, visibleStart: number, span: number) { return ((Date.parse(stamp) / 1000 - visibleStart) / span) * 100; }
function Ranges({ items, kind, visibleStart, span }: { items: readonly TimelineRange[]; kind: string; visibleStart: number; span: number }) {
  return <div className="timeline-ranges">{items.map((item) => {
    const left = position(item.start, visibleStart, span), right = position(item.end, visibleStart, span);
    if (right < 0 || left > 100) return null;
    const clippedLeft = Math.max(0, left), clippedRight = Math.min(100, right), width = Math.max(.25, clippedRight - clippedLeft);
    const point = item.point ? position(item.point, visibleStart, span) : null;
    return <span className={`timeline-range ${kind} ${left === right ? "point-only" : ""}`} key={item.id} style={{ left: `${clippedLeft}%`, width: `${width}%` }} title={item.point ? `${clock(Date.parse(item.start) / 1000)}–${clock(Date.parse(item.end) / 1000)} · ${clock(Date.parse(item.point) / 1000)}` : undefined}>{point !== null && point >= 0 && point <= 100 ? <i className="timeline-favorite-point" data-favorite-at={item.point} style={{ left: `${((point - clippedLeft) / width) * 100}%` }} /> : null}</span>;
  })}</div>;
}

export function Timeline({ day, segments, events, favorites, selectedCameraIds, master, onSeek, onDay }: Props) {
  const { text } = useLanguage();
  const start = dayStart(day), end = start + 86400;
  const [zoom, setZoom] = useState(0), [preview, setPreview] = useState<number | null>(null), [drag, setDrag] = useState<{ pointer: number; x: number; anchor: number; width: number } | null>(null);
  const span = spans[zoom], shown = Math.max(start, Math.min(end, preview ?? master)), visibleStart = shown - span / 2;
  const ticks = Array.from({ length: 7 }, (_, index) => visibleStart + span * index / 6);
  const seekMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!drag || drag.pointer !== event.pointerId) return;
    setPreview(Math.max(start, Math.min(end, timelineDragTime(drag.anchor, event.clientX - drag.x, drag.width, span))));
  };
  const seekEnd = (event: PointerEvent<HTMLDivElement>) => {
    if (!drag || drag.pointer !== event.pointerId) return;
    const target = preview ?? drag.anchor;
    setDrag(null); setPreview(null);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    onSeek(target);
  };
  const seekKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.key === "Home" ? start : event.key === "End" ? end : event.key === "ArrowLeft" ? master - 5 : event.key === "ArrowRight" ? master + 5 : null;
    if (target !== null) { event.preventDefault(); event.stopPropagation(); onSeek(Math.max(start, Math.min(end, target))); }
  };
  const zoomBy = (amount: number) => setZoom((value) => Math.max(0, Math.min(spans.length - 1, value + amount)));
  const wheel = (event: WheelEvent<HTMLDivElement>) => { event.preventDefault(); zoomBy(event.deltaY > 0 ? -1 : 1); };
  const coverage = useMemo(() => ({
    original: coverageRanges(segments.filter((item) => item.state === "recorded" && !item.compactArchive)),
    compact: coverageRanges(segments.filter((item) => item.state === "recorded" && item.compactArchive)),
    gap: coverageRanges(segments.filter((item) => item.state === "gap")),
    corrupt: coverageRanges(segments.filter((item) => item.state === "corrupt")),
  }), [segments]);
  const motion = useMemo(() => events.map((item) => ({ id: `${item.cameraId}:${item.id}`, start: item.at, end: item.end || item.at })), [events]);
  const cameraScopeKey = JSON.stringify(selectedCameraIds);
  const favoriteRanges = useMemo(() => favoriteTimelineRanges(favorites, selectedCameraIds, segments, day), [cameraScopeKey, day, favorites, segments]);
  const rows = useMemo<Lane[]>(() => {
    const raw: Lane[] = [
      ["recorded", text("원본", "Original"), coverage.original],
      ["compact", text("저용량", "Low bitrate"), coverage.compact],
      ["motion", text("모션", "Motion"), motion],
      ["favorite", text("즐겨찾기", "Favorites"), favoriteRanges],
      ["gap", text("공백", "Gaps"), coverage.gap],
      ["corrupt", text("손상", "Corrupt"), coverage.corrupt],
    ];
    return raw.filter(([kind, , items]) => kind === "recorded" || items.length > 0);
  }, [coverage, favoriteRanges, motion, text]);
  const labels = [text("24시간", "24 hours"), text("12시간", "12 hours"), text("6시간", "6 hours"), text("1시간", "1 hour"), text("15분", "15 minutes")];
  const changeDay = (amount: number) => onDay(new Date((start + amount * 86400) * 1000).toLocaleDateString("en-CA", { timeZone: "Asia/Seoul" }));
  return <section className="timeline playback-timeline" aria-label={text("고정 재생헤드 타임라인", "Fixed-playhead timeline")}>
    <header className="timeline-toolbar">
      <div className="timeline-identity"><ClockCounterClockwise aria-hidden="true" size={17} /><b>{text("타임라인", "Timeline")}</b></div>
      <div className="timeline-day-switch">
        <button type="button" onClick={() => changeDay(-1)} aria-label={text("전날", "Previous day")} title={text("전날", "Previous day")}><CaretLeft size={16} aria-hidden="true" /></button>
        <b><time dateTime={day}>{day}</time><small>KST</small></b>
        <button type="button" onClick={() => changeDay(1)} aria-label={text("다음날", "Next day")} title={text("다음날", "Next day")}><CaretRight size={16} aria-hidden="true" /></button>
      </div>
      <div className="timeline-zoom">
        <small>{text("범위", "Window")}</small>
        <button type="button" onClick={() => zoomBy(-1)} disabled={zoom === 0} aria-label={text("타임라인 축소", "Zoom timeline out")}><Minus size={15} aria-hidden="true" /></button>
        <select value={zoom} onChange={(event) => setZoom(Number(event.target.value))} aria-label={text("타임라인 범위", "Timeline range")}>{labels.map((label, index) => <option value={index} key={label}>{label}</option>)}</select>
        <button type="button" onClick={() => zoomBy(1)} disabled={zoom === spans.length - 1} aria-label={text("타임라인 확대", "Zoom timeline in")}><Plus size={15} aria-hidden="true" /></button>
      </div>
    </header>
    <div className={`timeline-seek fixed ${drag ? "dragging" : ""}`} role="slider" tabIndex={0} aria-label={text("영상 시간", "Video time")} aria-valuemin={start} aria-valuemax={end} aria-valuenow={shown} aria-valuetext={`${kstDay(shown)} ${clock(shown)} KST`} onWheel={wheel} onPointerDown={(event) => { if (event.button !== 0) return; const favoriteAt = (event.target as HTMLElement).closest<HTMLElement>("[data-favorite-at]")?.dataset.favoriteAt; if (favoriteAt) { const target = Date.parse(favoriteAt) / 1000; if (Number.isFinite(target)) onSeek(target); return; } const bounds = event.currentTarget.querySelector<HTMLElement>(".timeline-ranges")?.getBoundingClientRect(); if (!bounds) return; const anchor = Math.max(start, Math.min(end, timelinePointTime(visibleStart, event.clientX, bounds.left, bounds.width, span))); event.currentTarget.setPointerCapture(event.pointerId); setDrag({ pointer: event.pointerId, x: event.clientX, anchor, width: bounds.width }); setPreview(anchor); }} onPointerMove={seekMove} onPointerUp={seekEnd} onPointerCancel={() => { setDrag(null); setPreview(null); }} onKeyDown={seekKey}>
      <div className="timeline-axis">{ticks.map((tick) => <span className={kstDay(tick) !== day ? "boundary" : ""} key={tick}>{kstDay(tick) !== day ? `${kstDay(tick).slice(5)} ` : ""}{clock(tick).slice(0, 5)}</span>)}</div>
      {rows.map(([kind, label, items]) => <div className={`timeline-row timeline-row-${kind}`} key={kind}><span className="timeline-lane-label"><i aria-hidden="true" />{label}</span><Ranges items={items} kind={kind} visibleStart={visibleStart} span={span} /></div>)}
      <span className="playhead fixed-playhead" style={{ "--playhead": .5 } as CSSProperties}><time>{kstDay(shown)} {clock(shown)}</time></span>
    </div>
  </section>;
}
