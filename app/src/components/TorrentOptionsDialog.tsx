import { useEffect, useState } from "react";
import { api, type TorrentMeta, type TorrentOptions } from "../lib/api";
import { formatBytes } from "../lib/format";
import { Checkbox, NumberField, RateField, Switch } from "./Controls";
import { Modal } from "./Modal";

export function TorrentOptionsDialog({ id, onClose }: { id: string; onClose: () => void }) {
  const [meta, setMeta] = useState<TorrentMeta>();
  const [opts, setOpts] = useState<TorrentOptions>();
  const [selected, setSelected] = useState(new Set<number>());
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let alive = true;
    void api.torrentOptions(id).then(data => {
      if (!alive) return;
      setMeta(data.meta);
      setOpts(data.options);
      setSelected(new Set(data.selected ?? data.meta.files.map(f => f.index)));
    }, e => { if (alive) setError(String(e)); });
    return () => { alive = false; };
  }, [id]);
  const save = async () => {
    if (!opts || !selected.size) return;
    setSaving(true);
    try {
      await api.saveTorrentOptions(id, opts, [...selected]);
      onClose();
    } catch (e) {
      setSaving(false);
      setError(String(e));
    }
  };
  return (
    <Modal open onClose={onClose} title="Torrent files and limits" width={530} footer={<>
      <span className="text-tertiary">{selected.size} selected</span>
      <span className="spacer" />
      <button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn btn--primary" disabled={!selected.size || saving} onClick={save}>Apply</button>
    </>}>
      {error && <div className="banner banner--danger" role="alert">{error}</div>}
      {meta && opts ? <>
        <div style={{display:"grid", gridTemplateColumns:"1fr auto", gap:8, alignItems:"center"}}>
          Upload limit <RateField value={opts.uploadBps} onCommit={uploadBps => setOpts({...opts,uploadBps})} label="Upload limit" />
          Seed ratio (0 stops at completion)
          <NumberField min={0} max={10000} suffix="%" label="Seed ratio" value={opts.seedPercent} onCommit={seedPercent => setOpts({...opts,seedPercent})} />
          {opts.sequential ? "Sequential order" : "First and last pieces first"}
          <Switch checked={opts.sequential} onChange={sequential => setOpts({...opts,sequential})} label="Sequential order" />
        </div>
        <div style={{overflow:"auto",maxHeight:"32vh",marginTop:12}}>
          {meta.files.map(f => <div className="trow" key={f.index}>
            <Checkbox label={f.path} checked={selected.has(f.index)} onChange={() => {
              const next = new Set(selected);
              if (next.has(f.index)) next.delete(f.index); else next.add(f.index);
              setSelected(next);
            }} />
            <span className="grow ellipsis" title={f.path}>{f.path}</span>
            <span className="tnum">{formatBytes(f.size)}</span>
          </div>)}
        </div>
      </> : !error && <p>Reading torrent metadata...</p>}
    </Modal>
  );
}
