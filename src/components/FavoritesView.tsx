import { Archive, ArrowLeft, Play, Star, Trash } from "@phosphor-icons/react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { cameraLabel } from "../lib/camera.js";
import { useLanguage } from "../lib/i18n";
import type { Favorite } from "../lib/interaction.js";
import type { Camera } from "../lib/types";
import "./FavoritesView.css";

export type FavoritesViewProps = {
  favorites: readonly Favorite[];
  cameras: readonly Camera[];
  onOpen: (favorite: Favorite) => void;
  onRemove: (favorite: Favorite) => void;
  onBack?: () => void;
  onArchives?: () => void;
};

function prettyDate(at: string, language: "ko" | "en") {
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return language === "ko" ? "시간 확인 불가" : "Time unavailable";
  return `${new Intl.DateTimeFormat(language === "ko" ? "ko-KR" : "en-GB", {
    dateStyle: "medium", timeStyle: "medium", timeZone: "Asia/Seoul", hour12: false,
  }).format(date)} KST`;
}

export function FavoritesView({ favorites, cameras, onOpen, onRemove, onBack, onArchives }: FavoritesViewProps) {
  const { language, text } = useLanguage();
  const heading = useId();
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const panelHeading = useRef<HTMLHeadingElement>(null);
  const removeButtons = useRef(new Map<string, HTMLButtonElement>());
  const restoreFocus = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (confirmId !== null || restoreFocus.current === null) return;
    (removeButtons.current.get(restoreFocus.current) ?? panelHeading.current)?.focus();
    restoreFocus.current = null;
  }, [confirmId]);
  const ordered = [...favorites].sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0));
  const names = new Map(cameras.map((camera) => [camera.id, cameraLabel(camera).title]));
  const retention = text("이 목록에서만 삭제합니다. 원본 영상과 서버 보존본은 그대로 유지됩니다.", "Removes this item from the list only. Original recordings and server archives are kept.");

  return (
    <section className="favorites-view" aria-labelledby={heading}>
      <header className="favorites-view__header">
        <div>
          <p className="favorites-view__eyebrow"><Star size={16} weight="fill" aria-hidden="true" />{text("저장한 시각", "Saved times")}</p>
          <h1 id={heading}>{text("즐겨찾기 영상", "Favorite recordings")}</h1>
          <p>{text("이 브라우저에서 즐겨찾기한 시각으로 이동해 녹화 영상을 볼 수 있습니다.", "Jump to a bookmarked time saved in this browser to view its recording.")}</p>
        </div>
        {(onBack || onArchives) && <div className="favorites-view__actions">
          {onArchives && <button type="button" className="favorites-view__action favorites-view__action--play" onClick={onArchives}><Archive size={16} aria-hidden="true" />{text("보존 영상 보기", "View preserved video")}</button>}
          {onBack && <button type="button" className="favorites-view__action" onClick={onBack}><ArrowLeft size={16} aria-hidden="true" />{text("돌아가기", "Go back")}</button>}
        </div>}
      </header>
      <div className="favorites-view__panel">
        <div className="favorites-view__panel-heading">
          <h2 tabIndex={-1} ref={panelHeading}>{text("즐겨찾기 목록", "Favorites list")}</h2>
          <span aria-live="polite">{text(`${ordered.length}건`, `${ordered.length} saved`)}</span>
        </div>
        <p className="favorites-view__retention">{retention}</p>
        {ordered.length ? <ul className="favorites-view__list">
          {ordered.map((favorite) => {
            const title = favorite.cameraId === null ? text("전체 카메라", "All cameras") : names.get(favorite.cameraId) ?? text("카메라 확인 불가", "Camera unavailable");
            const stamp = prettyDate(favorite.at, language);
            const confirming = confirmId === favorite.id;
            const validTime = Number.isFinite(Date.parse(favorite.at));
            return <li className="favorites-view__item" key={favorite.id}>
              <div className="favorites-view__details">
                <span className="favorites-view__star" aria-hidden="true"><Star size={18} weight="fill" /></span>
                <div>
                  <strong>{favorite.label || title}</strong>
                  {favorite.label && <span>{title}</span>}
                  <time dateTime={validTime ? favorite.at : undefined}>{stamp}</time>
                </div>
              </div>
              <div className="favorites-view__actions">
                <button type="button" className="favorites-view__action favorites-view__action--play" onClick={() => onOpen(favorite)} disabled={!validTime} aria-label={text(`${title} ${stamp} 재생`, `Play ${title} at ${stamp}`)}><Play size={16} weight="fill" aria-hidden="true" />{text("재생", "Play")}</button>
                {!confirming && <button type="button" className="favorites-view__action favorites-view__action--remove" ref={(node) => { if (node) removeButtons.current.set(favorite.id, node); else removeButtons.current.delete(favorite.id); }} onClick={() => setConfirmId(favorite.id)} aria-label={text(`${title} ${stamp} 즐겨찾기 삭제`, `Remove favorite for ${title} at ${stamp}`)}><Trash size={17} aria-hidden="true" />{text("삭제", "Remove")}</button>}
              </div>
              {confirming && <fieldset className="favorites-view__confirm">
                <legend>{text("이 즐겨찾기를 삭제할까요?", "Remove this favorite?")}</legend>
                <p>{retention}</p>
                <div className="favorites-view__actions">
                  <button type="button" className="favorites-view__action" onClick={() => { restoreFocus.current = favorite.id; setConfirmId(null); }} autoFocus>{text("취소", "Cancel")}</button>
                  <button type="button" className="favorites-view__action favorites-view__action--confirm" onClick={() => { restoreFocus.current = favorite.id; setConfirmId(null); onRemove(favorite); }}>{text("목록에서 삭제", "Remove from list")}</button>
                </div>
              </fieldset>}
            </li>;
          })}
        </ul> : <div className="favorites-view__empty">
          <Star size={26} aria-hidden="true" />
          <strong>{text("아직 즐겨찾기가 없습니다", "No favorites yet")}</strong>
          <p>{text("녹화 화면에서 별을 눌러 보고 싶은 시각을 저장하세요.", "Select the star in the recording view to save a time.")}</p>
        </div>}
      </div>
    </section>
  );
}
