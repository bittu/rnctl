import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { LogEntry, LogLevel, LogSource, NetworkEntry, NetworkStatus } from '../rpc';
import { useDashboard } from '../App';
import { Btn, Empty, JsonTree, Panel, TONE_CLASS, clock, cut, reasonText, redactEntry, redactHeaders, toCurl } from '../ui';

interface Pane {
  key: string;
  label: string;
  sourceId: 'all' | 'metro' | 'console' | 'android' | 'ios';
  sessionId?: string;
  level: LogLevel | '';
  regex: string;
  /** Native panes: the app whose logs are shown (`*` for all), the project's own, and the edit box. */
  app?: string;
  defaultApp?: string;
  draft?: string;
}
interface Attached { sessionId: string; started: boolean; message: string; app?: string; defaultApp?: string }

const LEVEL_CLASS: Record<LogLevel, string> = {
  debug: 'text-muted', info: 'text-accent', warn: 'text-warn', error: 'text-bad',
};
const LEVEL_ORDER: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };

function matchesSession(entry: LogEntry, pane: Pane): boolean {
  if (pane.sourceId === 'metro' || pane.sourceId === 'console') return entry.source === pane.sourceId;
  if (pane.sourceId === 'android') return entry.source === `logcat:${pane.sessionId}`;
  if (pane.sourceId === 'ios') return entry.source === `simlog:${pane.sessionId}`;
  return false;
}

function mergeById(...groups: LogEntry[][]): LogEntry[] {
  const seen = new Set<string>();
  return groups.flat().filter((entry) => !seen.has(entry.id) && Boolean(seen.add(entry.id)));
}

/** Native log lines repeat the date, pid and level that each row already shows. */
function shortMessage(message: string): string {
  return message
    .replace(/^\d\d-\d\d \d\d:\d\d:\d\d\.\d+\s+\d+\s+\d+\s+[VDIWEF]\s+/, '')
    .replace(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d+\s+(?:Db|Df|I|E|F|A)\s+[^[]*\[\d+:[0-9a-f]+\]\s+/, '');
}

export default function LogsSection(): ReactNode {
  const { client, notify, entries, clearEntries, networkEntries, refreshTick } = useDashboard();
  const [sources, setSources] = useState<LogSource[]>([]);
  const [panes, setPanes] = useState<Pane[]>([{ key: 'all', label: 'All', sourceId: 'all', level: '', regex: '' }]);
  const [view, setView] = useState<'logs' | 'network'>('logs');
  const [history, setHistory] = useState<Record<string, LogEntry[]>>({});
  const [networkRows, setNetworkRows] = useState<NetworkEntry[]>([]);
  const [networkStatus, setNetworkStatus] = useState<NetworkStatus | null>(null);
  const [selectedRequest, setSelectedRequest] = useState<string | null>(null);
  /** The selected request before redaction, for "Copy with credentials". */
  const [unredacted, setUnredacted] = useState<NetworkEntry | null>(null);
  const [body, setBody] = useState<{ requestId: string; text?: string; base64Encoded?: boolean } | null>(null);

  useEffect(() => {
    void client.call<{ sources: LogSource[] }>('logs.sources')
      .then((result) => setSources(result.sources))
      .catch((reason: unknown) => notify(`logs.sources: ${reasonText(reason)}`, 'bad'));
    void client.call<NetworkStatus>('network.status')
      .then(setNetworkStatus)
      .catch((reason: unknown) => notify(`network.status: ${reasonText(reason)}`, 'bad'));
    void client.call<{ entries: NetworkEntry[] }>('network.list', { limit: 200 })
      .then((result) => setNetworkRows(result.entries.map(redactEntry)))
      .catch((reason: unknown) => notify(`network.list: ${reasonText(reason)}`, 'bad'));
  }, [client, notify, refreshTick]);

  const closePane = (pane: Pane): void => {
    if (pane.sessionId) {
      void client.call<{ detached: boolean }>('logs.detach', { sessionId: pane.sessionId })
        .then((result) => notify(result.detached ? `Detached ${pane.label}` : 'Session was already detached', result.detached ? 'good' : 'warn'))
        .catch((reason: unknown) => notify(`logs.detach: ${reasonText(reason)}`, 'bad'));
    }
    setPanes((current) => current.filter((item) => item.key !== pane.key));
  };

  /** Attaches a source; `replacing` swaps a pane's stream in place when its app filter changes. */
  const attach = (source: Pick<LogSource, 'id' | 'label'>, app?: string, replacing?: Pane): void => {
    void client.call<Attached>('logs.attach', { source: source.id, ...(app ? { app } : {}) })
      .then((result) => {
        notify(result.message, result.started ? 'good' : 'warn');
        if (!result.started || !result.sessionId) return;
        const next: Pane = {
          key: result.sessionId, label: source.label, sourceId: source.id as Pane['sourceId'], sessionId: result.sessionId,
          level: replacing?.level ?? '', regex: replacing?.regex ?? '',
          app: result.app, defaultApp: result.defaultApp, draft: result.app,
        };
        if (replacing?.sessionId && replacing.sessionId !== result.sessionId) {
          void client.call('logs.detach', { sessionId: replacing.sessionId }).catch(() => {});
        }
        setPanes((current) => {
          if (current.some((pane) => pane.sessionId === result.sessionId)) {
            // Already open elsewhere: drop the pane being replaced, or just restore its edit box.
            return current
              .filter((pane) => pane.key !== replacing?.key || pane.sessionId === result.sessionId)
              .map((pane) => (pane.sessionId === result.sessionId ? { ...pane, draft: result.app } : pane));
          }
          return replacing ? current.map((pane) => (pane.key === replacing.key ? next : pane)) : [...current, next];
        });
        setView('logs');
        void client.call<{ entries: LogEntry[] }>('logs.list', { sessionId: result.sessionId, limit: 200 })
          .then((list) => setHistory((current) => ({ ...current, [result.sessionId]: list.entries })))
          .catch(() => { /* live events still populate the pane */ });
      })
      .catch((reason: unknown) => notify(`logs.attach: ${reasonText(reason)}`, 'bad'));
  };

  const save = (method: 'logs.export' | 'network.export', params: unknown = {}): void => {
    void client.call<{ saved: boolean; message: string }>(method, params)
      .then((result) => notify(result.message, result.saved ? 'good' : 'warn'))
      .catch((reason: unknown) => notify(`${method}: ${reasonText(reason)}`, 'bad'));
  };

  const openSource = (source: LogSource): void => {
    if (source.id === 'network') {
      setView('network');
      return;
    }
    if (!source.available) {
      notify(source.reason ?? `${source.label} is not available`, 'warn');
      return;
    }
    attach(source);
  };

  const updatePane = (key: string, patch: Partial<Pane>): void => {
    setPanes((current) => current.map((pane) => (pane.key === key ? { ...pane, ...patch } : pane)));
  };

  const paneEntries = (pane: Pane): LogEntry[] => {
    const base = pane.sourceId === 'all'
      ? entries
      : mergeById(history[pane.sessionId ?? ''] ?? [], entries.filter((entry) => matchesSession(entry, pane)));
    let pattern: RegExp | undefined;
    if (pane.regex) {
      try { pattern = new RegExp(pane.regex, 'i'); } catch { pattern = undefined; }
    }
    return base
      .filter((entry) => !pane.level || LEVEL_ORDER[entry.level] >= LEVEL_ORDER[pane.level])
      .filter((entry) => !pattern || pattern.test(entry.message))
      .slice(-200);
  };

  const networkList = useMemo(() => {
    const seen = new Set<string>();
    return [...networkRows, ...networkEntries].filter((row) => !seen.has(row.id) && Boolean(seen.add(row.id)));
  }, [networkRows, networkEntries]);
  const detail = networkList.find((row) => row.id === selectedRequest);

  const selectRequest = (row: NetworkEntry): void => {
    setSelectedRequest(row.id);
    setBody(null);
    setUnredacted(null);
    // Fetched now, not on click: browsers only allow a clipboard write straight from the click.
    void client.call<{ entries: NetworkEntry[] }>('network.list', { limit: 500 })
      .then((result) => setUnredacted(result.entries.find((entry) => entry.id === row.id) ?? null))
      .catch(() => { /* the button stays disabled */ });
    void client.call<{ available: boolean; body?: string; base64Encoded?: boolean }>('network.body', { requestId: row.requestId })
      .then((result) => setBody({ requestId: row.requestId, text: result.body, base64Encoded: result.base64Encoded }))
      .catch(() => setBody({ requestId: row.requestId }));
  };

  const copyCurl = (entry: NetworkEntry, credentials: boolean): void => {
    const command = toCurl(entry, { credentials });
    if (!navigator.clipboard?.writeText) { notify(command, 'muted'); return; }
    const notes = [
      credentials ? 'includes credentials, so do not paste it anywhere public' : '',
      entry.requestBodyIncomplete ? 'the request body was too large or not text, so it is left out' : '',
    ].filter(Boolean).join('; ');
    void navigator.clipboard.writeText(command)
      .then(() => notify(`Copied cURL command${notes ? ` · ${notes}` : ''}`, notes ? 'warn' : 'good'))
      .catch(() => notify(command, 'muted'));
  };

  const toggleNetwork = (): void => {
    const method = networkStatus?.attached ? 'network.detach' : 'network.attach';
    const params = networkStatus?.attached ? {} : { port: 8081, takeover: true };
    void client.call<{ attached?: boolean; detached?: boolean; message?: string }>(method, params)
      .then((outcome) => {
        setNetworkStatus((current) => current ? {
          ...current,
          attached: 'attached' in outcome ? Boolean(outcome.attached) : !outcome.detached,
        } : current);
        if (outcome.message) notify(outcome.message, 'good');
      })
      .catch((reason: unknown) => notify(`${method}: ${reasonText(reason)}`, 'bad'));
  };

  const paneView = (pane: Pane): ReactNode => {
    const rows = paneEntries(pane);
    return (
      <div key={pane.key} className="flex min-h-0 flex-col overflow-hidden rounded border border-line bg-surface">
        <div className="flex flex-wrap items-center gap-2 border-b border-line px-2 py-1.5">
          <span className="font-mono text-xs font-semibold text-inktext">{pane.label}</span>
          <select aria-label={`${pane.label} minimum level`} value={pane.level}
            onChange={(event) => updatePane(pane.key, { level: event.target.value as Pane['level'] })}
            className="rounded bg-ink px-1 py-0.5 font-mono text-[10px] text-muted">
            <option value="">all</option>
            <option value="debug">debug+</option>
            <option value="info">info+</option>
            <option value="warn">warn+</option>
            <option value="error">error+</option>
          </select>
          <input aria-label={`${pane.label} regex filter`} value={pane.regex} placeholder="regex"
            onChange={(event) => updatePane(pane.key, { regex: event.target.value })}
            className="min-w-0 flex-1 rounded bg-ink px-2 py-0.5 font-mono text-[10px] text-inktext placeholder:text-muted" />
          <span className="font-mono text-[10px] text-muted">{rows.length}</span>
          <button type="button" aria-label={`Save ${pane.label} logs`} title="Save these logs to a file"
            onClick={() => save('logs.export', {
              ...(pane.sessionId ? { sessionId: pane.sessionId } : {}),
              ...(pane.level ? { minLevel: pane.level } : {}),
              ...(pane.regex ? { regex: pane.regex } : {}),
            })}
            className="px-1 font-mono text-[10px] uppercase text-muted hover:text-inktext">save</button>
          <button type="button" aria-label={`Close ${pane.label}`} title="Close pane"
            onClick={() => closePane(pane)} className="px-1 font-mono text-xs text-muted hover:text-bad">×</button>
        </div>
        {(pane.sourceId === 'android' || pane.sourceId === 'ios') && (
          <form className="flex flex-wrap items-center gap-2 border-b border-line px-2 py-1.5"
            onSubmit={(event) => {
              event.preventDefault();
              attach({ id: pane.sourceId as LogSource['id'], label: pane.label }, pane.draft?.trim() || pane.defaultApp, pane);
            }}>
            <label className="font-mono text-[10px] uppercase tracking-wider text-muted" htmlFor={`app-${pane.key}`}>App</label>
            <input id={`app-${pane.key}`} aria-label={`${pane.label} app filter`} value={pane.draft ?? ''}
              placeholder="com.example.app, or * for all apps"
              onChange={(event) => updatePane(pane.key, { draft: event.target.value })}
              className="min-w-0 flex-1 rounded bg-ink px-2 py-0.5 font-mono text-[11px] text-inktext placeholder:text-muted" />
            <Btn type="submit">Apply</Btn>
            {pane.defaultApp && pane.app !== pane.defaultApp
              ? <Btn onClick={() => attach({ id: pane.sourceId as LogSource['id'], label: pane.label }, pane.defaultApp, pane)}>App default</Btn>
              : <span className="font-mono text-[10px] text-muted">{pane.defaultApp ? 'app default' : 'app id not detected'}</span>}
          </form>
        )}
        <div className="min-h-0 flex-1 overflow-auto">
          {rows.length === 0 ? (
            <p className="p-2 text-xs text-muted">No matching entries.</p>
          ) : rows.map((entry) => (
            <div key={entry.id} className="flex gap-2 border-b border-line/40 px-2 py-0.5 font-mono text-[11px] hover:bg-ink">
              <span className="shrink-0 text-muted">{clock(entry.timestamp)}</span>
              <span className={`w-11 shrink-0 uppercase ${LEVEL_CLASS[entry.level]}`}>{cut(entry.level, 5)}</span>
              <span className="w-16 shrink-0 truncate text-muted" title={entry.source}>{entry.source.replace(/^(logcat|simlog):(\w+)-\d+$/, '$2')}</span>
              <span className="min-w-0 break-all text-inktext" title={entry.message}>{shortMessage(entry.message)}</span>
            </div>
          ))}
        </div>
      </div>
    );
  };

  return (
    <Panel
      title="Live logs"
      subtitle={view === 'network' ? `${networkList.length} requests` : `${panes.length} pane${panes.length === 1 ? '' : 's'}`}
      right={
        <Btn onClick={() => {
          clearEntries();
          setHistory({});
          void client.call('logs.clear').catch((reason: unknown) => notify(`logs.clear: ${reasonText(reason)}`, 'bad'));
        }}>Clear</Btn>
      }
    >
      <div className="flex flex-wrap items-center gap-1 border-b border-line pb-3">
        <button type="button" onClick={() => setView('logs')}
          className={`rounded px-3 py-1.5 font-mono text-xs ${view === 'logs' ? 'bg-raised text-inktext' : 'text-muted hover:text-inktext'}`}>
          {view === 'logs' && <span className="mr-1 text-accent">▸</span>}Logs
        </button>
        <button type="button" onClick={() => setView('network')}
          className={`rounded px-3 py-1.5 font-mono text-xs ${view === 'network' ? 'bg-raised text-inktext' : 'text-muted hover:text-inktext'}`}>
          {view === 'network' && <span className="mr-1 text-accent">▸</span>}Network
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-2 border-b border-line py-3">
        <span className="font-mono text-[11px] uppercase tracking-wider text-muted">Attach source</span>
        {sources.map((source) => (
          <Btn key={source.id} onClick={() => openSource(source)}
            title={source.reason}
            className={!source.available ? 'opacity-50' : ''}>
            {source.available ? '' : '⊘ '}{source.label}
          </Btn>
        ))}
      </div>

      {view === 'network' ? (
        <>
          {networkStatus && (
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded bg-surface px-3 py-2">
              <p className={`text-xs ${networkStatus.available ? 'text-muted' : 'text-warn'}`}>
                {networkStatus.available
                  ? `Inspector ${networkStatus.attached ? 'attached' : 'ready'} · ${networkStatus.targets} target(s)`
                  : networkStatus.reason ?? 'Network inspection is unavailable.'}
              </p>
              <div className="flex gap-2">
                <Btn onClick={() => save('network.export')}>Export HAR</Btn>
                <Btn disabled={!networkStatus.available} onClick={toggleNetwork}>
                  {networkStatus.attached ? 'Detach' : 'Attach'}
                </Btn>
              </div>
            </div>
          )}
          <div className="mt-3 min-h-0 flex-1 overflow-auto">
            {networkList.length === 0 ? (
              <Empty>No requests captured yet. Attach the network inspector to see requests here.</Empty>
            ) : (
              <table className="w-full border-collapse text-left font-mono text-xs">
                <thead className="sticky top-0 bg-ink text-muted">
                  <tr className="border-b border-line">
                    <th className="py-2 pr-3 font-normal">time</th>
                    <th className="py-2 pr-3 font-normal">method</th>
                    <th className="py-2 pr-3 font-normal">status</th>
                    <th className="py-2 pr-3 font-normal">url</th>
                    <th className="py-2 pr-3 text-right font-normal">duration</th>
                  </tr>
                </thead>
                <tbody>
                  {networkList.map((row) => {
                    const failed = Boolean(row.errorText) || (row.status !== undefined && row.status >= 400);
                    let target = row.url;
                    try { target = `${new URL(row.url).host}${new URL(row.url).pathname}`; } catch { /* keep raw url */ }
                    return (
                      <tr key={row.id} onClick={() => selectRequest(row)}
                        className={`cursor-pointer border-b border-line/60 hover:bg-surface ${detail?.id === row.id ? 'bg-surface' : ''}`}>
                        <td className="py-1.5 pr-3 text-muted">{clock(row.timestamp)}</td>
                        <td className="py-1.5 pr-3 text-accent">{cut(row.method, 5)}</td>
                        <td className={`py-1.5 pr-3 ${failed ? 'text-bad' : 'text-good'}`}>{row.errorText ? 'ERR' : row.status ?? '···'}</td>
                        <td className="max-w-[36rem] truncate py-1.5 pr-3 text-inktext">{target}</td>
                        <td className="py-1.5 pr-3 text-right text-muted">{row.durationMs === undefined ? '' : `${Math.round(row.durationMs)}ms`}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
          {detail && (
            <div className="mt-4 shrink-0 rounded bg-surface p-4">
              <div className="mb-3 flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="break-all font-mono text-xs text-inktext">{detail.method} {detail.url}</p>
                  <p className={`mt-1 font-mono text-xs ${detail.status && detail.status >= 400 ? 'text-bad' : 'text-good'}`}>
                    {detail.status ?? 'pending'} {detail.statusText ?? ''} {detail.errorText ?? ''}
                  </p>
                </div>
                <div className="flex shrink-0 gap-2">
                  <Btn onClick={() => copyCurl(detail, false)}>Copy as cURL</Btn>
                  <Btn tone="warn" disabled={unredacted?.id !== detail.id}
                    title="Includes tokens, cookies and passwords exactly as the app sent them"
                    onClick={() => { if (unredacted) copyCurl(unredacted, true); }}>Copy with credentials</Btn>
                  <Btn onClick={() => setSelectedRequest(null)}>Close</Btn>
                </div>
              </div>
              <div className="grid gap-4 md:grid-cols-2">
                {([['Request headers', detail.requestHeaders], ['Response headers', detail.responseHeaders]] as const).map(([label, headers]) => (
                  <div key={label}>
                    <h4 className="mb-1 font-mono text-[11px] uppercase tracking-wider text-muted">{label}</h4>
                    {redactHeaders(headers).length === 0 ? <p className="text-xs text-muted">none</p> : (
                      <dl className="space-y-0.5 font-mono text-[11px]">
                        {redactHeaders(headers).map(([key, value]) => (
                          <div key={key} className="flex gap-2">
                            <dt className="w-40 shrink-0 truncate text-muted">{key}</dt>
                            <dd className="min-w-0 break-all text-inktext">{value}</dd>
                          </div>
                        ))}
                      </dl>
                    )}
                  </div>
                ))}
              </div>
              {body?.requestId === detail.requestId && (
                <div className="mt-4">
                  <h4 className="mb-1 font-mono text-[11px] uppercase tracking-wider text-muted">Response body</h4>
                  {!body.text ? <p className="text-xs text-muted">No body captured.</p> : (() => {
                    let text = body.text;
                    if (body.base64Encoded) {
                      try { text = atob(body.text); } catch { /* show raw */ }
                    }
                    try {
                      return (
                        <div className="max-h-48 overflow-auto rounded bg-ink p-2">
                          <JsonTree value={JSON.parse(text) as unknown} />
                        </div>
                      );
                    } catch {
                      return <pre className="max-h-48 overflow-auto rounded bg-ink p-2 font-mono text-[11px] text-inktext">{cut(text, 8000)}</pre>;
                    }
                  })()}
                </div>
              )}
            </div>
          )}
        </>
      ) : (
        <div className="mt-3 grid min-h-0 flex-1 gap-3 lg:grid-cols-2">
          {panes.map(paneView)}
        </div>
      )}
      <p className={`mt-3 text-[11px] ${TONE_CLASS.muted}`}>
        Credential headers (Authorization, Cookie, Set-Cookie, x-api-key, x-auth-token) are redacted before display.
      </p>
    </Panel>
  );
}
