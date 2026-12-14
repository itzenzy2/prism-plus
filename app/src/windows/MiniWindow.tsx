import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { IconButton } from "../components/IconButton";
import { FileTile, ProgressBar } from "../components/Visuals";
import { WindowFrame } from "../components/WindowFrame";
import { Icon } from "../design/icons";
import { actions } from "../lib/actions";
import { api, inTauri } from "../lib/api";
import { handleDrop } from "../lib/drop";
import { formatDuration, formatSpeed } from "../lib/format";
import { t } from "../lib/i18n";
import { bytesLine, canPause, canResume, formatPct, progressOf, statusView } from "../lib/present";
import { isActive, useApp } from "../lib/store";
import { attempt } from "../lib/ui";
import { win } from "../lib/win";
import { uiZoom } from "../lib/zoom";

const COMPACT_KEY = "prism.mini.compact";
const MAX_AUTO_HEIGHT = 400;
const MIN_WIDTH = 240;

function readCompact(): boolean {
  try {
    return localStorage.getItem(COMPACT_KEY) === "1";
  } catch {
    return false;
  }
}

function hasDroppable(dt: DataTransfer | null): boolean {
  if (!dt) return false;
  return Array.from(dt.types).some((x) => x === "text/uri-list" || x === "text/plain" || x === "Files");
}

/** Always-on-top resizable mini monitor for active downloads, with compact 1-line HUD mode,
 *  inline pause/resume controls, always-on-top pin, and direct drag-and-drop URL capture. */
export default function MiniWindow() {
  const ids = useApp(
    useShallow((s) =>
      Object.values(s.items)
        .filter((i) => !i.trashed && (isActive(s.progress[i.id]?.status ?? i.status) || i.status === "queued"))
        .sort((a, b) => a.position - b.position)
        .map((i) => i.id),
    ),
  );
  const hasPaused = useApp((s) =>
    Object.values(s.items).some((i) => !i.trashed && (s.progress[i.id]?.status ?? i.status) === "paused"),
  );
  const { speed, aggregatePct, aggregateFraction, anyActive } = useApp(
    useShallow((s) => {
      let spd = 0;
      let done = 0;
      let total = 0;
      let active = 0;
      for (const id of ids) {
        const item = s.items[id];
        if (!item) continue;
        const p = s.progress[id];
        const st = p?.status ?? item.status;
        if (isActive(st)) active++;
        spd += p?.speed || 0;
        const m = progressOf(item, p);
        if (m.total && m.total > 0) {
          done += Math.min(m.done, m.total);
          total += m.total;
        }
      }
      const frac = total > 0 ? Math.min(1, Math.max(0, done / total)) : null;
      return {
        speed: spd,
        aggregatePct: frac == null ? null : frac * 100,
        aggregateFraction: frac,
        anyActive: active > 0,
      };
    }),
  );

  const [compact, setCompact] = useState(readCompact);
  const [pinned, setPinned] = useState(true);
  const [dragOver, setDragOver] = useState(false);

  const showMain = () => void attempt(api.showMain());
  const toggleCompact = () => {
    setCompact((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(COMPACT_KEY, next ? "1" : "0");
      } catch {
        /* ignore storage failures */
      }
      return next;
    });
  };
  const togglePin = () => {
    const next = !pinned;
    setPinned(next);
    void win.setAlwaysOnTop(next);
  };

  useFitHeight(ids.length, compact, anyActive);

  useEffect(() => {
    let depth = 0;
    const onDragEnter = (e: DragEvent) => {
      if (!hasDroppable(e.dataTransfer)) return;
      depth++;
      setDragOver(true);
    };
    const onDragOver = (e: DragEvent) => {
      if (!hasDroppable(e.dataTransfer)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    };
    const onDragLeave = () => {
      depth = Math.max(0, depth - 1);
      if (depth === 0) setDragOver(false);
    };
    const onDrop = (e: DragEvent) => {
      depth = 0;
      setDragOver(false);
      if (!e.dataTransfer || !hasDroppable(e.dataTransfer)) return;
      e.preventDefault();
      void handleDrop(e.dataTransfer);
    };
    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragenter", onDragEnter);
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
    };
  }, []);

  const speedText = formatSpeed(speed) === "—" ? "0 B/s" : formatSpeed(speed);

  return (
    <WindowFrame
      kind="mini"
      className={`mini blur-xl${compact ? " mini--compact" : ""}${compact && !anyActive ? " mini--idle" : ""}${dragOver ? " is-over" : ""}`}
      title={
        <span className="mini__title">
          <Icon
            name={anyActive ? "arrow-down" : "status-completed"}
            size={12}
            strokeWidth={2.4}
            className={anyActive ? "text-accent" : "text-success"}
          />
          <b className="tnum">{speedText}</b>
          {compact && aggregatePct != null ? (
            <span className="mini__pct tnum">· {formatPct(aggregatePct)}</span>
          ) : null}
          <span className="text-tertiary ellipsis">
            · {t("{count} in progress", { count: ids.length })}
          </span>
        </span>
      }
      actions={
        <div className="mini__acts">
          {anyActive ? (
            <IconButton icon="stop-all" size={14} label={t("Stop all")} onClick={() => actions.pauseAll()} />
          ) : hasPaused ? (
            <IconButton icon="start-all" size={14} label={t("Start all")} onClick={() => actions.resumeAll()} />
          ) : null}
          <IconButton
            icon="pin"
            size={14}
            label={pinned ? t("Unpin from top") : t("Keep on top")}
            pressed={pinned}
            onClick={togglePin}
          />
          <IconButton
            icon={compact ? "chevron-down" : "chevron-up"}
            size={14}
            label={compact ? t("Expand") : t("Collapse")}
            onClick={toggleCompact}
          />
          <IconButton icon="external" size={14} label={t("Open")} onClick={showMain} />
        </div>
      }
      onClose={() => void attempt(api.toggleMini())}
    >
      <div className="mini__body">
        {compact ? (
          anyActive ? (
            <div className="mini__pillbar">
              <ProgressBar
                value={aggregateFraction}
                state="active"
                size="thin"
                label={t("{count} in progress", { count: ids.length })}
              />
            </div>
          ) : null
        ) : (
          <div className="mini__list">
            {ids.length ? (
              ids.map((id) => <MiniRow key={id} id={id} />)
            ) : (
              <button type="button" className="mini__idle" onClick={showMain}>
                <Icon name="status-completed" size={15} className="text-success" />
                <span className="ellipsis">{t("Nothing downloading — open Prism")}</span>
              </button>
            )}
          </div>
        )}
        {dragOver && (
          <div className="mini__drop" aria-hidden="true">
            <Icon name="download" size={16} />
            <span>{t("Drop to download")}</span>
          </div>
        )}
      </div>
    </WindowFrame>
  );
}

function MiniRow({ id }: { id: string }) {
  const item = useApp((s) => s.items[id]);
  const progress = useApp((s) => s.progress[id]);
  if (!item) return null;
  const status = progress?.status ?? item.status;
  const p = progressOf(item, progress);
  const sv = statusView(item, progress);
  const barValue = status === "processing" ? (progress?.fraction ?? null) : p.fraction;
  const bytes = bytesLine(item, progress);
  const rightMeta =
    status === "processing"
      ? sv.detail
      : progress?.speed
        ? `${formatSpeed(progress.speed)} · ${t("{time} left", { time: formatDuration(progress.etaSecs) })}`
        : sv.label;
  const pausable = canPause(status);
  const resumable = canResume(status);

  return (
    <div className="mini__row">
      <button
        type="button"
        className="mini__row-hit"
        aria-label={item.fileName}
        onClick={() => actions.details(id)}
      />
      <span className="mini__r1">
        <FileTile item={item} size={20} thumbWidth={28} />
        <span className="ellipsis">{item.fileName}</span>
        <b className="tnum">{formatPct(p.pct)}</b>
        {(pausable || resumable) && (
          <button
            type="button"
            className="mini__row-act"
            aria-label={pausable ? t("Pause") : t("Resume")}
            data-tip={pausable ? t("Pause") : t("Resume")}
            onClick={(e) => {
              e.stopPropagation();
              if (pausable) actions.pause([id]);
              else actions.resume([id]);
            }}
          >
            <Icon name={pausable ? "pause" : "resume"} size={12} />
          </button>
        )}
      </span>
      <ProgressBar value={barValue} state={sv.bar} size="thin" label={t("{name} progress", { name: item.fileName })} />
      <span className="mini__r2 tnum">
        {bytes ? <span className="mini__bytes">{bytes}</span> : null}
        <span className="ellipsis">{rightMeta}</span>
      </span>
    </div>
  );
}

/** Auto-fit height to content (respecting user-resized width, anchoring bottom when in the lower
 *  half of the monitor and top when in the upper half, clamped inside the work area). */
function useFitHeight(rows: number, compact: boolean, anyActive: boolean) {
  const zoom = useApp((s) => uiZoom(s.settings));
  const prevZoom = useRef(zoom);

  useLayoutEffect(() => {
    if (!inTauri) return;
    const title = document.querySelector<HTMLElement>(".mini .wtitle");
    if (!title) return;

    let rawHeight: number;
    if (compact) {
      const pill = document.querySelector<HTMLElement>(".mini__pillbar");
      rawHeight = title.offsetHeight + (pill ? pill.offsetHeight + 2 : 0);
    } else {
      const list = document.querySelector<HTMLElement>(".mini__list");
      if (!list) return;
      const listStyle = getComputedStyle(list);
      const contentH =
        title.offsetHeight +
        list.scrollHeight +
        parseFloat(listStyle.marginTop) +
        parseFloat(listStyle.marginBottom) +
        2;
      rawHeight = Math.min(contentH, MAX_AUTO_HEIGHT);
    }

    const height = Math.max(44, Math.ceil(rawHeight * zoom));
    const zoomRatio = prevZoom.current > 0 ? zoom / prevZoom.current : 1;
    prevZoom.current = zoom;

    void (async () => {
      const { currentMonitor, getCurrentWindow, LogicalSize, PhysicalPosition } = await import(
        "@tauri-apps/api/window"
      );
      const winHandle = getCurrentWindow();
      const [scale, pos, size, inner, monitor] = await Promise.all([
        winHandle.scaleFactor(),
        winHandle.outerPosition(),
        winHandle.outerSize(),
        winHandle.innerSize(),
        currentMonitor(),
      ]);

      // Preserve the user's chosen width; only scale proportionally if UI zoom changed.
      const currentLogicalW = inner.width / scale;
      const nextLogicalW = Math.max(MIN_WIDTH * zoom, Math.round(currentLogicalW * zoomRatio));
      const targetW = Math.round(nextLogicalW * scale);
      const targetH = Math.round(height * scale);
      const deltaW = targetW - inner.width;
      const deltaH = targetH - size.height;
      if (Math.abs(deltaH) < 2 && Math.abs(deltaW) < 2) return;

      let nextX = Math.abs(deltaW) < 2 ? pos.x : pos.x - deltaW;
      let nextY: number;
      if (monitor) {
        const wa = monitor.workArea;
        const midY = pos.y + size.height / 2;
        const workMidY = wa.position.y + wa.size.height / 2;
        // Anchor bottom edge when in the lower half of the screen, top edge when in the upper half.
        nextY = midY >= workMidY ? pos.y + size.height - targetH : pos.y;
        const minX = wa.position.x;
        const maxX = wa.position.x + Math.max(0, wa.size.width - targetW);
        const minY = wa.position.y;
        const maxY = wa.position.y + Math.max(0, wa.size.height - targetH);
        nextX = Math.min(maxX, Math.max(minX, nextX));
        nextY = Math.min(maxY, Math.max(minY, nextY));
      } else {
        nextY = pos.y + size.height - targetH;
      }

      await winHandle.setSize(new LogicalSize(nextLogicalW, height));
      if (nextX !== pos.x || nextY !== pos.y) {
        await winHandle.setPosition(new PhysicalPosition(nextX, nextY));
      }
    })().catch(() => undefined);
  }, [rows, compact, anyActive, zoom]);
}
