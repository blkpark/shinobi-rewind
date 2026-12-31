import { CaretLeft, CaretRight, MagnifyingGlass, VideoCamera, X } from "@phosphor-icons/react";
import { useId, useRef, useState } from "react";
import { cameraLabel, cameraLimit } from "../lib/camera.js";
import { filterRecordedCameras, recordedCameraGroup } from "../lib/recordedCameraPicker.js";
import { useLanguage } from "../lib/i18n";
import type { Camera } from "../lib/types";
import "./RecordedCameraPicker.css";

export type RecordedCameraPickerProps = {
  cameras: readonly Camera[];
  selectedIds: readonly string[];
  primaryId?: string | null;
  onChooseCamera: (cameraId: string) => void;
  onApplyGroup: (cameraIds: string[]) => void;
  limit?: number;
};

const pageSize = 8;

export function RecordedCameraPicker({ cameras, selectedIds, primaryId, onChooseCamera, onApplyGroup, limit = cameraLimit }: RecordedCameraPickerProps) {
  const { text } = useLanguage();
  const id = useId();
  const dialog = useRef<HTMLDialogElement | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const search = useRef<HTMLInputElement | null>(null);
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  const [draft, setDraft] = useState<string[]>([]);
  const group = recordedCameraGroup(cameras, draft, limit);
  const activeCount = recordedCameraGroup(cameras, selectedIds, limit).length;
  const results = filterRecordedCameras(cameras, query);
  const pageCount = Math.max(1, Math.ceil(results.length / pageSize));
  const currentPage = Math.min(page, pageCount - 1);
  const shown = results.slice(currentPage * pageSize, (currentPage + 1) * pageSize);

  const open = () => {
    setQuery("");
    setPage(0);
    setDraft(recordedCameraGroup(cameras, selectedIds, limit));
    if (dialog.current && !dialog.current.open) dialog.current.showModal();
    search.current?.focus();
  };
  const close = () => dialog.current?.close();
  const changeCamera = (cameraId: string, checked: boolean) => {
    setDraft((previous) => recordedCameraGroup(cameras, checked ? [...previous, cameraId] : previous.filter((item) => item !== cameraId), limit));
  };
  const viewOne = (cameraId: string) => {
    close();
    onChooseCamera(cameraId);
  };
  const apply = () => {
    if (!group.length) return;
    close();
    onApplyGroup(group);
  };

  return <div className="recorded-camera-picker">
    <button ref={trigger} type="button" className="recorded-camera-trigger" aria-haspopup="dialog" aria-controls={id} onClick={open}>
      <VideoCamera size={18} aria-hidden="true" />
      <span>{text("카메라 선택", "Choose cameras")}</span><span className="recorded-camera-count" aria-label={text(`전체 ${cameras.length}대 중 ${activeCount}대 선택`, `${activeCount} selected of ${cameras.length}`)}>{activeCount}/{cameras.length}</span>
    </button>

    <dialog ref={dialog} id={id} className="recorded-camera-dialog" aria-labelledby={`${id}-title`} aria-describedby={`${id}-help`} onClose={() => trigger.current?.focus()}>
      <div className="recorded-camera-header">
        <div><h2 id={`${id}-title`}>{text("녹화 카메라 선택", "Choose playback cameras")}</h2>
          <p id={`${id}-help`}>{text(`한 카메라를 바로 열거나 최대 ${limit}대를 골라 함께 볼 수 있어요.`, `Open one camera now, or select up to ${limit} to view together.`)}</p></div>
        <button className="recorded-camera-icon" type="button" aria-label={text("닫기", "Close")} onClick={close}><X size={20} aria-hidden="true" /></button>
      </div>

      <label className="recorded-camera-search">
        <MagnifyingGlass size={18} aria-hidden="true" />
        <input ref={search} type="search" value={query} placeholder={text("카메라 이름 또는 번호 검색", "Search by camera name or number")} aria-label={text("카메라 검색", "Search cameras")} onChange={(event) => { setQuery(event.currentTarget.value); setPage(0); }} />
      </label>
      <p className="recorded-camera-meta" aria-live="polite">{text(`카메라 ${results.length}대 · ${group.length}/${limit}대 선택`, `${results.length} cameras · ${group.length}/${limit} selected`)}</p>
      {group.length >= limit && <p className="recorded-camera-limit">{text("선택 한도에 도달했어요. 카메라를 하나 해제하면 더 고를 수 있어요.", "Selection limit reached. Remove one camera to choose another.")}</p>}
      {group.length > 0 && <div className="recorded-camera-chips" aria-label={text("선택한 카메라", "Selected cameras")}>{group.map((cameraId) => {
        const item = cameras.find((camera) => camera.id === cameraId);
        if (!item) return null;
        const title = cameraLabel(item).title;
        return <button type="button" key={cameraId} onClick={() => changeCamera(cameraId, false)} aria-label={text(`${title} 선택 해제`, `Remove ${title} from selection`)}><span>{title}</span><X size={12} aria-hidden="true" /></button>;
      })}</div>}

      {shown.length ? <ul className="recorded-camera-results" aria-label={text("검색 결과", "Search results")}>
        {shown.map((camera) => {
          const { title, subtitle } = cameraLabel(camera);
          const checked = group.includes(camera.id);
          const isPrimary = primaryId === camera.id;
          return <li key={camera.id}>
            <label className="recorded-camera-option">
              <input type="checkbox" checked={checked} disabled={!checked && group.length >= limit} onChange={(event) => changeCamera(camera.id, event.currentTarget.checked)} />
              <span><strong>{title}</strong>{subtitle && <small>{subtitle}</small>}</span>
              {isPrimary && <small className="recorded-camera-primary">{text("주 카메라", "Primary")}</small>}
            </label>
            <button type="button" className="recorded-camera-single" aria-label={text(`${title}만 보기`, `View only ${title}`)} onClick={() => viewOne(camera.id)}>{text("1대 보기", "View one")}</button>
          </li>;
        })}
      </ul> : <p className="recorded-camera-empty">{cameras.length ? text("일치하는 카메라가 없어요.", "No cameras match your search.") : text("등록된 카메라가 없어요.", "No cameras are configured.")}</p>}
      {pageCount > 1 && <nav className="recorded-camera-pages" aria-label={text("검색 결과 페이지", "Search result pages")}>
        <button className="recorded-camera-icon" type="button" aria-label={text("이전 페이지", "Previous page")} disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}><CaretLeft aria-hidden="true" size={17} /></button>
        <span aria-live="polite">{currentPage + 1} / {pageCount}</span>
        <button className="recorded-camera-icon" type="button" aria-label={text("다음 페이지", "Next page")} disabled={currentPage + 1 >= pageCount} onClick={() => setPage(currentPage + 1)}><CaretRight aria-hidden="true" size={17} /></button>
      </nav>}
      <div className="recorded-camera-actions">
        <button type="button" className="recorded-camera-single" disabled={!group.length} onClick={() => setDraft([])}>{text("선택 비우기", "Clear selection")}</button>
        <button type="button" className="recorded-camera-apply" disabled={!group.length} onClick={apply}>{text(`${group.length}대 함께 보기`, `View ${group.length} together`)}</button>
      </div>
    </dialog>
  </div>;
}
