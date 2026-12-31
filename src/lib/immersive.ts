import { useEffect, useRef, useState, type RefObject } from "react";

type Mode = "native" | "viewport" | null;
type SafariVideo = HTMLVideoElement & { webkitSupportsFullscreen?: boolean; webkitEnterFullscreen?: () => void };

export function canOpenVideoFullscreen(video: HTMLVideoElement | null) {
  const v = video as SafariVideo | null;
  return Boolean(v && typeof v.webkitEnterFullscreen === "function" && v.webkitSupportsFullscreen !== false && v.readyState >= 1);
}

export function openVideoFullscreen(video: HTMLVideoElement | null) {
  if (!canOpenVideoFullscreen(video)) return false;
  try { (video as SafariVideo).webkitEnterFullscreen!(); return true; } catch { return false; }
}

export function useImmersive(element: RefObject<HTMLElement | null>, onExit?: () => void) {
  const [mode, setMode] = useState<Mode>(null);
  const restore = useRef<HTMLElement | null>(null);
  const active = useRef<Mode>(null);
  const callback = useRef(onExit);
  const pending = useRef(false);
  callback.current = onExit;
  const leave = () => {
    if (!active.current) return;
    active.current = null;
    setMode(null);
    callback.current?.();
    requestAnimationFrame(() => {
      const target = restore.current;
      if (target?.isConnected) target.focus({ preventScroll: true });
      else element.current?.querySelector<HTMLElement>("[data-immersive-trigger]")?.focus({ preventScroll: true });
    });
  };
  const close = async () => {
    if (active.current === "native" && document.fullscreenElement === element.current) {
      try { await document.exitFullscreen(); } catch { return; }
    }
    leave();
  };
  const open = async () => {
    const node = element.current;
    if (!node || pending.current || active.current) return;
    restore.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    pending.current = true;
    try {
      // On devices that omit element fullscreen, or when the browser blocks it,
      // keep the existing player mounted and occupy the available viewport.
      if (document.fullscreenEnabled && typeof node.requestFullscreen === "function") {
        try {
          await node.requestFullscreen();
          if (document.fullscreenElement === node && node.isConnected) {
            active.current = "native"; setMode("native"); return;
          }
        } catch { /* use the in-page fallback */ }
      }
      if (node.isConnected) { active.current = "viewport"; setMode("viewport"); }
    } finally { pending.current = false; }
  };
  useEffect(() => {
    if (!mode) return;
    const node = element.current;
    const update = () => { if (active.current === "native" && document.fullscreenElement !== node) leave(); };
    const keyboard = (event: KeyboardEvent) => {
      if (event.key === "Escape" && active.current === "viewport") {
        event.preventDefault(); void close(); return;
      }
      if (event.key !== "Tab" || active.current !== "viewport" || !node) return;
      const items = [...node.querySelectorAll<HTMLElement>("button:not([disabled]),[href],input:not([disabled]),select:not([disabled]),[tabindex='0']")].filter(x => x.getClientRects().length);
      if (!items.length) return;
      const first = items[0], last = items[items.length - 1];
      if (!node.contains(document.activeElement) || (event.shiftKey && document.activeElement === first) || (!event.shiftKey && document.activeElement === last)) {
        event.preventDefault(); (event.shiftKey ? last : first).focus();
      }
    };
    const priorOverflow = document.body.style.overflow;
    if (mode === "viewport") document.body.style.overflow = "hidden";
    if (node && !node.contains(document.activeElement)) node.querySelector<HTMLElement>("[data-immersive-trigger], button")?.focus({ preventScroll: true });
    document.addEventListener("fullscreenchange", update);
    document.addEventListener("keydown", keyboard);
    return () => {
      if (mode === "viewport") document.body.style.overflow = priorOverflow;
      document.removeEventListener("fullscreenchange", update);
      document.removeEventListener("keydown", keyboard);
    };
  }, [mode]);
  return { mode, open, close };
}
