import { useEffect, useState, type ReactNode, useRef } from 'react';
import type { Device, Platform } from '../rpc';
import { useDashboard } from '../App';
import { artifactUrl } from '../rpc';
import { Btn, Empty, Field, KV, Pill, Panel, TONE_CLASS, cut, inputClass, reasonText } from '../ui';

interface Result { ok: boolean; message: string }

export default function DevicesSection(): ReactNode {
  const { client, devices, showUnused, setShowUnused, deviceFilter, setDeviceFilter, refreshDevices, notify, metro, recordings } = useDashboard();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [path, setPath] = useState('');
  const [app, setApp] = useState('');
  const [result, setResult] = useState<Result | null>(null);
  const [busy, setBusy] = useState(false);
  const [eraseArmed, setEraseArmed] = useState(false);
  const [eraseText, setEraseText] = useState('');
  const [port, setPort] = useState('8081');
  const [recordSec, setRecordSec] = useState('10');
  const [defaultApps, setDefaultApps] = useState<Partial<Record<Platform, string>>>({});
  const [deleteArmed, setDeleteArmed] = useState(false);
  const [uninstallArmed, setUninstallArmed] = useState(false);
  const [createPlatform, setCreatePlatform] = useState<Platform>('ios');
  const [createName, setCreateName] = useState('');
  const [createType, setCreateType] = useState('');
  const [createRuntime, setCreateRuntime] = useState('');

  const inPlatform = devices.filter((device) => deviceFilter === 'all' || device.platform === deviceFilter);
  const unusedCount = inPlatform.filter((device) => device.unused).length;
  const visible = showUnused ? inPlatform : inPlatform.filter((device) => !device.unused);
  const groups: Array<{ platform: Platform; devices: Device[] }> = (['ios', 'android'] as const).map((platform) => ({
    platform,
    devices: visible.filter((device) => device.platform === platform)
      .sort((a, b) => Number(b.state === 'booted') - Number(a.state === 'booted')
          // Newest OS first, then by name.
          || (b.os ?? '').localeCompare(a.os ?? '', undefined, { numeric: true }) || a.name.localeCompare(b.name, undefined, { numeric: true })),
  }));
  const ordered = groups.flatMap((group) => group.devices);
  // An emulator is listed by serial while running and by AVD name when off, so follow it by name.
  const lastSelected = useRef<(typeof ordered)[number] | undefined>(undefined);
  const selected = ordered.find((device) => device.id === selectedId)
    ?? ordered.find((device) => device.name === lastSelected.current?.name && device.platform === lastSelected.current?.platform)
    ?? ordered[0];
  lastSelected.current = selected;
  useEffect(() => { if (selected && selected.id !== selectedId) setSelectedId(selected.id); }, [selected?.id, selectedId]);
  const booted = visible.filter((device) => device.state === 'booted').length;
  const validPort = /^\d+$/.test(port) && Number(port) > 0;
  // The dashboard is local; the daemon still enforces the platform check itself.
  const isMac = typeof navigator !== 'undefined' && /Macintosh|Mac OS X/i.test(navigator.userAgent);
  const iosIssue = !isMac ? 'iOS builds require macOS' : selected?.platform !== 'ios' ? 'Select an iOS device to build for iOS' : null;
  const androidIssue = selected?.platform !== 'android' ? 'Select an Android device to build for Android' : null;

  useEffect(() => { refreshDevices(); }, [refreshDevices]);
  // Never let an armed erase follow a changed selection.
  useEffect(() => { setEraseArmed(false); setEraseText(''); setDeleteArmed(false); setUninstallArmed(false); }, [selected?.id]);
  useEffect(() => {
    void client.call<{ appIds?: Partial<Record<Platform, string>> }>('project.info', {})
      .then((info) => setDefaultApps(info.appIds ?? {}))
      .catch(() => { /* the field still accepts a typed id */ });
  }, [client]);
  // An empty field means the project's own app.
  const appId = app.trim() || (selected ? defaultApps[selected.platform] ?? '' : '');

  const invoke = async (method: string, params: Record<string, unknown>, label: string, after?: () => void): Promise<void> => {
    setBusy(true);
    try {
      const outcome = await client.call<Record<string, unknown>>(method, params);
      const flag = outcome.ok ?? outcome.sent ?? outcome.started;
      const ok = flag === undefined ? true : Boolean(flag);
      const message = typeof outcome.message === 'string' && outcome.message
        ? outcome.message
        : ok ? `${label} succeeded` : `${label} was refused`;
      setResult({ ok, message });
      notify(`${label}: ${message}`, ok ? 'good' : 'warn');
      if (ok) after?.();
    } catch (reason: unknown) {
      const message = reasonText(reason);
      setResult({ ok: false, message });
      notify(`${method}: ${message}`, 'bad');
    } finally {
      setBusy(false);
    }
  };

  const doErase = async (): Promise<void> => {
    if (!selected || eraseText.trim().toLowerCase() !== 'erase') return;
    setEraseArmed(false);
    setEraseText('');
    await invoke('devices.erase', { id: selected.id, platform: selected.platform }, 'Erase', refreshDevices);
  };

  const doCreate = async (): Promise<void> => {
    const name = createName.trim();
    if (!name) return;
    const type = createType.trim();
    const runtime = createRuntime.trim();
    await invoke('devices.create', {
      platform: createPlatform,
      name,
      ...(type ? { deviceType: type } : {}),
      ...(runtime ? { runtime } : {}),
    }, 'Create device', refreshDevices);
  };

  return (
    <Panel
      title="Devices"
      subtitle={`${visible.length} shown · ${booted} booted`}
      right={
        <div className="flex gap-1">
          {(['all', 'ios', 'android'] as const).map((filter) => (
            <Btn key={filter} onClick={() => setDeviceFilter(filter)} className={deviceFilter === filter ? 'ring-1 ring-accent/60' : ''}>
              {filter === 'all' ? 'All' : filter === 'ios' ? 'iOS' : 'Android'}
            </Btn>
          ))}
        </div>
      }
    >
      <div className="flex min-h-0 flex-1 flex-col gap-5 lg:flex-row">
        <div className="min-h-0 flex-1 space-y-5">
          {ordered.length === 0 && <Empty>No devices found. Connect an emulator or boot a simulator.</Empty>}
          {groups.map((group) => group.devices.length > 0 && (
            <div key={group.platform}>
              <h3 className="mb-2 font-mono text-[11px] uppercase tracking-[0.16em] text-muted">
                {group.platform === 'ios' ? 'iOS' : 'Android'} · {group.devices.length}
              </h3>
              <div className="space-y-1">
                {group.devices.map((device) => {
                  const isSelected = selected?.id === device.id;
                  return (
                    <button
                      key={device.id}
                      type="button"
                      onClick={() => { setSelectedId(device.id); setResult(null); setEraseArmed(false); setEraseText(''); }}
                      className={`flex w-full items-center gap-3 rounded px-3 py-2.5 text-left transition-colors ${isSelected ? 'bg-raised' : 'hover:bg-surface'}`}
                    >
                      <span className={`h-2 w-2 shrink-0 rounded-full ${device.state === 'booted' ? 'bg-good' : 'bg-muted/60'}`} />
                      <span className="min-w-0 flex-1 truncate text-sm text-inktext">{device.name}</span>
                      <span className="hidden font-mono text-[11px] text-muted sm:inline">{device.os ?? cut(device.id, 22)}</span>
                      <Pill tone={device.state === 'booted' ? 'good' : 'muted'}>{device.state}</Pill>
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
          {unusedCount > 0 && (
            <button type="button" onClick={() => setShowUnused(!showUnused)}
              className="font-mono text-xs text-muted hover:text-inktext">
              {showUnused ? 'Hide unused simulators' : `Show ${unusedCount} unused simulators`}
            </button>
          )}
        </div>

        <aside className="w-full shrink-0 border-line lg:w-80 lg:border-l lg:pl-5">
          <h3 className="mb-1 font-display text-base font-semibold text-inktext">Actions</h3>
          {!selected ? (
            <p className="text-sm text-muted">Select a device to see its actions.</p>
          ) : (
            <>
              <div className="mb-4 rounded bg-surface px-3 py-2">
                <KV label="device" value={cut(selected.name, 28)} />
                <KV label="platform" value={selected.platform} tone="accent" />
                <KV label="state" value={selected.state} tone={selected.state === 'booted' ? 'good' : 'warn'} />
                <KV label="metro" value={metro.status} tone={metro.status === 'running' ? 'good' : 'muted'} />
              </div>

              <div className="flex flex-wrap gap-2">
                {selected.state === 'booted' ? (
                  <Btn solid tone="bad" disabled={busy}
                    onClick={() => void invoke('devices.shutdown', { id: selected.id, platform: selected.platform }, 'Shutdown', refreshDevices)}>
                    Shutdown
                  </Btn>
                ) : (
                  <Btn solid tone="good" disabled={busy}
                    onClick={() => void invoke('devices.boot', { id: selected.id, platform: selected.platform }, 'Boot', refreshDevices)}>
                    Boot
                  </Btn>
                )}
                <Btn tone="warn" disabled={busy}
                  onClick={() => void invoke('devices.coldBoot', { id: selected.id, platform: selected.platform }, 'Cold boot', refreshDevices)}>
                  Cold boot
                </Btn>
                <Btn tone="bad" disabled={busy}
                  onClick={() => { setResult(null); setEraseText(''); setEraseArmed(true); }}>
                  Erase…
                </Btn>
                {deleteArmed
                  ? <Btn solid tone="bad" disabled={busy}
                      onClick={() => { setDeleteArmed(false); void invoke('devices.delete', { id: selected.id, platform: selected.platform }, 'Delete device', refreshDevices); }}>
                      Confirm delete {cut(selected.name, 24)}
                    </Btn>
                  : <Btn tone="bad" disabled={busy} onClick={() => setDeleteArmed(true)}>Delete device…</Btn>}
                <Btn disabled={busy} onClick={() => void invoke('metro.reload', {}, 'Reload')}>Reload JS</Btn>
                <Btn disabled={busy} onClick={() => void invoke('metro.devMenu', {}, 'Dev menu')}>Dev menu</Btn>
                <Btn solid tone="accent" disabled={busy || iosIssue !== null} title={iosIssue ?? 'Build and launch on the selected iOS device'}
                  onClick={() => void invoke('metro.runIos', { device: selected.id }, 'Build & run iOS')}>
                  Build &amp; run iOS
                </Btn>
                <Btn solid tone="accent" disabled={busy || androidIssue !== null} title={androidIssue ?? 'Build and launch on the selected Android device'}
                  onClick={() => void invoke('metro.runAndroid', { device: selected.id }, 'Build & run Android')}>
                  Build &amp; run Android
                </Btn>
              </div>
              {(iosIssue || androidIssue) && (
                <p className="mt-2 text-[11px] text-warn" role="note">{iosIssue ?? androidIssue}</p>
              )}

              {eraseArmed && (
                <div className="mt-3 rounded border border-bad/50 bg-bad/5 p-3">
                  <p className="text-xs font-semibold text-bad">Erase {selected.name}?</p>
                  <p className="mt-1 text-xs text-warn">
                    This permanently deletes all data on this device, including installed apps. It cannot be undone.
                  </p>
                  <p className="mt-2 text-xs text-warn">
                    Type <code className="font-mono font-semibold">erase</code> to confirm.
                  </p>
                  <div className="mt-2 flex gap-2">
                    <input className={`${inputClass} max-w-[8rem]`} value={eraseText} placeholder="erase"
                      aria-label="Type erase to confirm"
                      onChange={(event) => setEraseText(event.target.value)} />
                    <Btn solid tone="bad" disabled={busy || eraseText.trim().toLowerCase() !== 'erase'}
                      onClick={() => void doErase()}>Confirm erase</Btn>
                    <Btn disabled={busy} onClick={() => { setEraseArmed(false); setEraseText(''); }}>Cancel</Btn>
                  </div>
                </div>
              )}

              <div className="mt-5 space-y-4">
                <Field label="Install app" hint="Path to a .app (iOS) or .apk (Android)">
                  <div className="flex gap-2">
                    <input className={inputClass} value={path} onChange={(event) => setPath(event.target.value)}
                      placeholder="/path/to/app.apk" />
                    <Btn disabled={busy || !path} onClick={() => void invoke('devices.installApp', { id: selected.id, platform: selected.platform, path }, 'Install')}>
                      Install
                    </Btn>
                  </div>
                </Field>
                <Field label="App" hint="Bundle identifier or Android package">
                  <div className="flex flex-wrap gap-2">
                    <input className={inputClass} value={app} aria-label="App id" onChange={(event) => { setApp(event.target.value); setUninstallArmed(false); }}
                      placeholder={defaultApps[selected.platform] ?? 'com.example.app'} />
                    <Btn disabled={busy || !appId} onClick={() => void invoke('devices.runApp', { id: selected.id, platform: selected.platform, app: appId }, 'Run')}>
                      Run
                    </Btn>
                    <Btn tone="warn" disabled={busy || !appId} onClick={() => void invoke('devices.stopApp', { id: selected.id, platform: selected.platform, app: appId }, 'Stop app')}>
                      Stop app
                    </Btn>
                    {uninstallArmed
                      ? <Btn solid tone="bad" disabled={busy} onClick={() => { setUninstallArmed(false); void invoke('devices.uninstallApp', { id: selected.id, platform: selected.platform, app: appId }, 'Uninstall'); }}>
                          Confirm uninstall {cut(appId, 24)}
                        </Btn>
                      : <Btn tone="bad" disabled={busy || !appId} onClick={() => setUninstallArmed(true)}>Uninstall…</Btn>}
                  </div>
                </Field>
                <Field label="Reverse port" hint="Forward a device TCP port to the host (Android only)">
                  <div className="flex gap-2">
                    <input className={inputClass} type="number" min={1} value={port} placeholder="8081"
                      aria-label="Port to reverse"
                      onChange={(event) => setPort(event.target.value)} />
                    <Btn disabled={busy || !validPort}
                      onClick={() => void invoke('devices.reverse', { id: selected.id, platform: selected.platform, port: Number(port) }, `Reverse tcp:${port}`)}>
                      Reverse port
                    </Btn>
                  </div>
                </Field>
                <Field label="Record screen" hint="Bounded clip saved under .rnctl/recordings">
                  <div className="flex gap-2">
                    <input className={inputClass} type="number" min={1} max={180} value={recordSec}
                      aria-label="Recording seconds"
                      onChange={(event) => setRecordSec(event.target.value)} />
                    <Btn disabled={busy}
                      onClick={() => void invoke('devices.record', { id: selected.id, platform: selected.platform, durationSec: Number(recordSec) }, `Record ${recordSec}s`)}>
                      Record
                    </Btn>
                  </div>
                </Field>
              </div>
            </>
          )}

          {result && (
            <p className={`mt-5 rounded px-3 py-2 font-mono text-xs ${result.ok ? 'bg-good/10 text-good' : 'bg-bad/10 text-bad'}`}>
              {result.message}
            </p>
          )}
          <p className={`mt-3 text-[11px] ${TONE_CLASS.muted}`}>Results come from the daemon; no status is assumed.</p>

          <div className="mt-6 space-y-3 border-t border-line pt-4">
            <h4 className="font-display text-sm font-semibold text-inktext">Create device</h4>
            <Field label="Platform">
              <div className="flex gap-1">
                {(['ios', 'android'] as const).map((platform) => (
                  <Btn key={platform} disabled={busy} onClick={() => setCreatePlatform(platform)}
                    className={createPlatform === platform ? 'ring-1 ring-accent/60' : ''}>
                    {platform === 'ios' ? 'iOS' : 'Android'}
                  </Btn>
                ))}
              </div>
            </Field>
            <Field label="Name">
              <input className={inputClass} value={createName} placeholder="My device"
                onChange={(event) => setCreateName(event.target.value)} />
            </Field>
            <Field label="Device type" hint="Optional · iOS defaults to a runtime-supported model">
              <input className={inputClass} value={createType} placeholder="optional"
                onChange={(event) => setCreateType(event.target.value)} />
            </Field>
            <Field label="Runtime" hint="Optional · iOS only, defaults to the latest available">
              <input className={inputClass} value={createRuntime} placeholder="optional"
                onChange={(event) => setCreateRuntime(event.target.value)} />
            </Field>
            <Btn solid disabled={busy || !createName.trim()} onClick={() => void doCreate()}>Create device</Btn>
          </div>

          <div className="mt-6 space-y-3 border-t border-line pt-4">
            <h4 className="font-display text-sm font-semibold text-inktext">Recordings</h4>
            {recordings.length === 0 ? (
              <p className="text-xs text-muted">No recordings yet.</p>
            ) : recordings.map((recording) => (
              <div key={recording.path} className="space-y-1">
                <video src={artifactUrl(recording.path)} controls
                  className="w-full rounded border border-line bg-ink" />
                <p className="break-all font-mono text-[10px] text-muted">
                  {recording.platform} · {new Date(recording.at).toLocaleTimeString()} · {recording.path}
                </p>
              </div>
            ))}
          </div>
        </aside>
      </div>
    </Panel>
  );
}
