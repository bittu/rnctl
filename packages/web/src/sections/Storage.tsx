import { useEffect, useRef, useState, type ReactNode } from 'react';
import { deviceLabel, type StorageApp, StorageEntry, StorageSource } from '../rpc';
import { POLL_MS, useDashboard } from '../App';
import { Btn, Empty, Field, Panel, Pill, inputClass, reasonText } from '../ui';

const appKey = (item: StorageApp): string => `${item.platform}-${item.device}-${item.id}`;

export default function StorageSection(): ReactNode {
  const { client, devices, notify, active, refreshTick } = useDashboard();
  // Bumped on every app or source change, so a late reply from the previous device is dropped.
  const selection = useRef(0);
  const [apps, setApps] = useState<StorageApp[] | null>(null);
  const [app, setApp] = useState<StorageApp | null>(null);
  const [sources, setSources] = useState<StorageSource[] | null>(null);
  const [source, setSource] = useState<StorageSource | null>(null);
  const [entries, setEntries] = useState<StorageEntry[]>([]);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [confirmText, setConfirmText] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [cryptKey, setCryptKey] = useState('');

  // Apps are installed outside rnctl, so the list is re-read while this screen is open.
  useEffect(() => {
    if (active !== 'storage') return;
    let live = true;
    let busyListing = false;
    const load = (): void => {
      if (busyListing || document.hidden) return;
      busyListing = true;
      void client.call<{ apps: StorageApp[] }>('storage.apps')
        .then((result) => {
          if (live) setApps((current) => JSON.stringify(current) === JSON.stringify(result.apps) ? current : result.apps);
        })
        .catch((reason: unknown) => {
          if (!live) return;
          notify(`storage.apps: ${reasonText(reason)}`, 'bad');
          setApps((current) => current ?? []);
        })
        .finally(() => { busyListing = false; });
    };
    load();
    const timer = setInterval(load, POLL_MS);
    return () => { live = false; clearInterval(timer); };
  }, [client, notify, active, refreshTick, devices]);

  // Refresh also re-reads the open app. Polling does not: it would overwrite a value being edited.
  useEffect(() => {
    if (!refreshTick || !app) return;
    const ticket = selection.current;
    const where = { app: app.id, platform: app.platform, device: app.device };
    void client.call<{ sources: StorageSource[] }>('storage.sources', where)
      .then((result) => { if (ticket === selection.current) setSources(result.sources); })
      .catch((reason: unknown) => notify(`storage.sources: ${reasonText(reason)}`, 'bad'));
    if (!source) return;
    void client.call<{ available: boolean; entries: StorageEntry[] }>('storage.read', {
      ...where, source: source.id, kind: source.kind, limit: 200, cryptKey: cryptKey || undefined,
    })
      .then((result) => { if (ticket === selection.current && result.available) setEntries(result.entries); })
      .catch((reason: unknown) => notify(`storage.read: ${reasonText(reason)}`, 'bad'));
  }, [refreshTick]);

  const openApp = (next: StorageApp): void => {
    const ticket = ++selection.current;
    setApp(next);
    setSources(null);
    setSource(null);
    setEntries([]);
    setSelectedKey(null);
    setMessage(null);
    void client.call<{ sources: StorageSource[] }>('storage.sources', { app: next.id, platform: next.platform, device: next.device })
      .then((result) => { if (ticket === selection.current) setSources(result.sources); })
      .catch((reason: unknown) => {
        notify(`storage.sources: ${reasonText(reason)}`, 'bad');
        if (ticket === selection.current) setSources([]);
      });
  };

  const openSource = (next: StorageSource): void => {
    if (!next.available) {
      notify(next.reason ?? 'This storage source is unavailable', 'warn');
      return;
    }
    if (!app) return;
    const ticket = ++selection.current;
    setConfirming(false);
    setConfirmText('');
    setSource(next);
    setEntries([]);
    setSelectedKey(null);
    setMessage(null);
    void client.call<{ available: boolean; reason?: string; entries: StorageEntry[] }>('storage.read', {
      app: app.id, platform: app.platform, device: app.device, source: next.id, kind: next.kind, limit: 200, cryptKey: cryptKey || undefined,
    })
      .then((result) => {
        if (ticket !== selection.current) return;
        if (!result.available) {
          setMessage(result.reason ?? 'Storage read is unavailable');
          return;
        }
        setEntries(result.entries);
        setSelectedKey(result.entries[0]?.key ?? null);
        setDraft(result.entries[0]?.value ?? '');
      })
      .catch((reason: unknown) => {
        notify(`storage.read: ${reasonText(reason)}`, 'bad');
        if (ticket === selection.current) setMessage(reasonText(reason));
      });
  };

  const startEdit = (entry: StorageEntry): void => {
    setSelectedKey(entry.key);
    setDraft(entry.value);
    setConfirming(false);
    setConfirmText('');
  };

  const remove = (): void => {
    if (!app || !source || !selectedKey) return;
    setBusy(true);
    const ticket = selection.current;
    void client.call<{ deleted: boolean; reason?: string }>('storage.delete', {
      app: app.id, platform: app.platform, device: app.device, source: source.id, kind: source.kind,
      key: selectedKey, confirm: true, cryptKey: cryptKey || undefined,
    })
      .then((result) => {
        const text = result.deleted ? `Deleted ${selectedKey}` : result.reason ?? 'Delete refused';
        setMessage(text);
        notify(text, result.deleted ? 'good' : 'bad');
        if (!result.deleted) return;
        setSelectedKey(null);
        void client.call<{ available: boolean; entries: StorageEntry[] }>('storage.read', {
          app: app.id, platform: app.platform, device: app.device, source: source.id, kind: source.kind, limit: 200, terminate: false,
        }).then((r) => { if (ticket === selection.current && r.available) setEntries(r.entries); }).catch(() => { /* delete result already reported */ });
      })
      .catch((reason: unknown) => { setMessage(reasonText(reason)); notify(`storage.delete: ${reasonText(reason)}`, 'bad'); })
      .finally(() => setBusy(false));
  };

  const write = (): void => {
    if (!app || !source || !selectedKey) return;
    setBusy(true);
    const ticket = selection.current;
    void client.call<{ written: boolean; key?: string; reason?: string }>('storage.write', {
      app: app.id, platform: app.platform, device: app.device, source: source.id, kind: source.kind,
      key: selectedKey, value: draft, confirm: true, cryptKey: cryptKey || undefined,
    })
      .then((result) => {
        setConfirming(false);
        setConfirmText('');
        const text = result.written ? `Wrote ${result.key ?? selectedKey}` : result.reason ?? 'Write refused';
        setMessage(text);
        notify(text, result.written ? 'good' : 'bad');
        if (!result.written) return;
        void client.call<{ available: boolean; entries: StorageEntry[] }>('storage.read', {
          app: app.id, platform: app.platform, device: app.device, source: source.id, kind: source.kind, limit: 200, terminate: false,
        }).then((r) => { if (ticket === selection.current && r.available) setEntries(r.entries); }).catch(() => { /* write result already reported */ });
      })
      .catch((reason: unknown) => { setMessage(reasonText(reason)); notify(`storage.write: ${reasonText(reason)}`, 'bad'); })
      .finally(() => setBusy(false));
  };

  const target = app ? deviceLabel(devices, app.platform, app.device) : '';
  const step = !app ? 0 : !source ? 1 : 2;

  return (
    <Panel title="Storage" subtitle={`step ${step + 1} of 3 · ${app ? `${target} · ${app.id}` : 'select an app'}`}>
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)]">
        <div>
          <h3 className="mb-2 font-display text-base font-semibold">1 · Apps</h3>
          {!apps ? <p className="text-sm text-muted">Looking for installed apps…</p> : apps.length === 0 ? (
            <Empty>No apps found. Boot a simulator or connect an Android device.</Empty>
          ) : (
            <div className="mb-6 max-h-52 space-y-1 overflow-auto">
              {apps.map((item) => (
                <button key={appKey(item)} type="button" onClick={() => openApp(item)}
                  className={`flex w-full items-center gap-3 rounded px-3 py-2 text-left ${app && appKey(app) === appKey(item) ? 'bg-raised' : 'hover:bg-surface'}`}>
                  <Pill tone={item.platform === 'ios' ? 'accent' : 'good'}>{item.platform}</Pill>
                  <span className="min-w-0 flex-1 truncate font-mono text-xs text-inktext">{item.id}</span>
                  <span className="shrink-0 text-[11px] text-muted">{deviceLabel(devices, item.platform, item.device).split(' · ')[1]}</span>
                </button>
              ))}
            </div>
          )}

          {app && (
            <>
              <h3 className="mb-2 font-display text-base font-semibold">2 · Sources</h3>
              {!sources ? <p className="text-sm text-muted">Scanning app container…</p> : sources.length === 0 ? (
                <Empty>No storage files found in this app&apos;s container.</Empty>
              ) : (
                <div className="max-h-64 space-y-1 overflow-auto">
                  {sources.map((item) => (
                    <button key={item.id} type="button" onClick={() => openSource(item)}
                      className={`w-full rounded px-3 py-2 text-left ${source?.id === item.id ? 'bg-raised' : 'hover:bg-surface'}`}>
                      <div className="flex items-center gap-2">
                        <Pill tone={item.available ? 'good' : 'muted'}>{item.kind}</Pill>
                        <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-inktext">{item.path.split('/').slice(-2).join('/')}</span>
                      </div>
                      {!item.available && <p className="mt-1 text-[11px] text-warn">{item.reason ?? 'Unavailable'}</p>}
                    </button>
                  ))}
                </div>
              )}
              {source?.kind === 'mmkv' && (
                <Field label="MMKV encryption key" hint="Optional · only for encrypted stores; plain stores ignore it">
                  <input className={inputClass} type="password" value={cryptKey} placeholder="leave empty for plain stores"
                    onChange={(event) => setCryptKey(event.target.value)} />
                </Field>
              )}
            </>
          )}
        </div>

        <div>
          <h3 className="mb-2 font-display text-base font-semibold">3 · Entries</h3>
          {app && source && (
            <div className="mb-2 flex items-center gap-2 rounded bg-surface px-3 py-2 font-mono text-xs">
              <Pill tone={app.platform === 'ios' ? 'accent' : 'good'}>{app.platform}</Pill>
              <span className="min-w-0 break-all text-inktext">{target} · {app.id}</span>
            </div>
          )}
          {!source ? (
            <Empty>Select an app and a storage source to read its entries.</Empty>
          ) : entries.length === 0 ? (
            <Empty>{message ?? 'No entries in this store.'}</Empty>
          ) : (
            <>
              <div className="max-h-72 overflow-auto rounded border border-line">
                <table className="w-full border-collapse text-left font-mono text-xs">
                  <thead className="sticky top-0 bg-surface text-muted">
                    <tr className="border-b border-line"><th className="px-3 py-2 font-normal">key</th><th className="px-3 py-2 font-normal">value</th></tr>
                  </thead>
                  <tbody>
                    {entries.map((entry) => (
                      <tr key={entry.key} onClick={() => startEdit(entry)}
                        className={`cursor-pointer border-b border-line/50 ${selectedKey === entry.key ? 'bg-raised' : 'hover:bg-surface'}`}>
                        <td className="max-w-[12rem] truncate px-3 py-1.5 text-accent">{entry.key}</td>
                        <td className="max-w-[24rem] truncate px-3 py-1.5 text-inktext">{entry.value}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {selectedKey && (
                <div className="mt-4 rounded bg-surface p-4">
                  <Field label={`Edit value · ${selectedKey}`}>
                    <textarea className={`${inputClass} min-h-20 resize-y`} value={draft} onChange={(event) => setDraft(event.target.value)} />
                  </Field>
                  {!confirming ? (
                    <div className="mt-3 flex items-center gap-2">
                      <Btn disabled={busy} onClick={() => setConfirming(true)}>Edit value…</Btn>
                      <Btn tone="bad" disabled={busy} onClick={() => setConfirming(true)}>Delete key…</Btn>
                      <span className="text-[11px] text-muted">Writes and deletes require a confirmation step.</span>
                    </div>
                  ) : (
                    <div className="mt-3 space-y-2 rounded border border-warn/40 p-3">
                      <p className="text-xs text-warn">This changes the app&apos;s store on <strong>{target}</strong> directly. Type <code className="font-mono font-semibold">write</code> to confirm.</p>
                      <div className="flex gap-2">
                        <input className={`${inputClass} max-w-xs`} value={confirmText} placeholder="write"
                          onChange={(event) => setConfirmText(event.target.value)} />
                        <Btn solid tone="warn" disabled={busy || confirmText.trim().toLowerCase() !== 'write'} onClick={write}>Confirm write</Btn>
                        <Btn solid tone="bad" disabled={busy || confirmText.trim().toLowerCase() !== 'write'} onClick={remove}>Confirm delete</Btn>
                        <Btn disabled={busy} onClick={() => { setConfirming(false); setConfirmText(''); }}>Cancel</Btn>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
          {message && <p className="mt-3 break-all font-mono text-xs text-warn">{message}</p>}
          <p className="mt-4 text-[11px] text-muted">
            Reads copy the store to a temporary file and terminate the app first. Writes make a backup before changing a value.
          </p>
        </div>
      </div>
    </Panel>
  );
}
