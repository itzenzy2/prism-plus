import { useEffect, useRef, useState } from "react";
import { api, type TorrentMeta, type TorrentOptions } from "../lib/api";
import { formatBytes } from "../lib/format";
import { t } from "../lib/i18n";
import { Checkbox, NumberField, RateField, Switch } from "./Controls";
import { Modal } from "./Modal";

export function TorrentOptionsDialog({ id, onClose }: { id: string; onClose: () => void }) {
  const [meta, setMeta] = useState<TorrentMeta>();
  const [opts, setOpts] = useState<TorrentOptions>();
  const [selected, setSelected] = useState(new Set<number>());
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const activeIdRef = useRef(id);
  activeIdRef.current = id;
  const mountedRef = useRef(true);
  useEffect(() => () => { mountedRef.current = false; }, []);

  useEffect(() => {
    let live = true;
    setMeta(undefined);
    setOpts(undefined);
    setSelected(new Set());
    setError("");
    setSaving(false);
    void api.torrentOptions(id).then(
      (data) => {
        if (!live) return;
        setMeta(data.meta);
        setOpts(data.options);
        setSelected(new Set(data.selected ?? data.meta.files.map((f) => f.index)));
      },
      (e) => {
        if (live) setError(String(e));
      },
    );
    return () => {
      live = false;
    };
  }, [id]);

  const save = async () => {
    if (!opts || !selected.size || saving) return;
    const targetId = id;
    setSaving(true);
    setError("");
    try {
      await api.saveTorrentOptions(targetId, opts, [...selected]);
      if (mountedRef.current && activeIdRef.current === targetId) {
        onClose();
      }
    } catch (e) {
      if (mountedRef.current && activeIdRef.current === targetId) {
        setSaving(false);
        setError(String(e));
      }
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={t("Torrent files and limits")}
      width={530}
      footer={
        <>
          <span className="text-tertiary">{meta ? t("{count} of {total} selected", { count: selected.size, total: meta.files.length }) : ""}</span>
          <span className="spacer" />
          <button type="button" className="btn" disabled={saving} onClick={onClose}>
            {t("Cancel")}
          </button>
          <button type="button" className="btn btn--primary" disabled={!selected.size || saving} onClick={save}>
            {t("Apply")}
          </button>
        </>
      }
    >
      {error && (
        <div className="banner banner--danger" role="alert">
          {error}
        </div>
      )}
      {meta && opts ? (
        <>
          <div style={{ display: "grid", gridTemplateColumns: "1fr auto", gap: 8, alignItems: "center" }}>
            {t("Upload limit")}
            <RateField value={opts.uploadBps} onCommit={(uploadBps) => setOpts((prev) => (prev ? { ...prev, uploadBps } : prev))} label={t("Upload limit")} />
            {t("Seed ratio (0 stops at completion)")}
            <NumberField
              min={0}
              max={10000}
              suffix="%"
              label={t("Seed ratio")}
              value={opts.seedPercent}
              onCommit={(seedPercent) => setOpts((prev) => (prev ? { ...prev, seedPercent } : prev))}
            />
            {opts.sequential ? t("Sequential order") : t("First and last pieces first")}
            <Switch
              checked={opts.sequential}
              onChange={(sequential) => setOpts((prev) => (prev ? { ...prev, sequential } : prev))}
              label={t("Sequential order")}
            />
          </div>
          <div style={{ overflow: "auto", maxHeight: "32vh", marginTop: 12 }}>
            {meta.files.map((f) => (
              <div className="trow trow--simple" key={f.index}>
                <Checkbox
                  label={f.path}
                  checked={selected.has(f.index)}
                  onChange={() => {
                    setSelected((prev) => {
                      const next = new Set(prev);
                      if (next.has(f.index)) next.delete(f.index);
                      else next.add(f.index);
                      return next;
                    });
                  }}
                />
                <span className="grow ellipsis" title={f.path}>
                  {f.path}
                </span>
                <span className="tnum">{formatBytes(f.size)}</span>
              </div>
            ))}
          </div>
        </>
      ) : (
        !error && <p>{t("Reading metadata…")}</p>
      )}
    </Modal>
  );
}
