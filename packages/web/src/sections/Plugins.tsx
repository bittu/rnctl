import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { useDashboard } from '../App';
import { Btn, Empty, KV, Panel, reasonText } from '../ui';

interface PluginPanel {
  id: string;
  title: string;
  method: string;
  actions?: Array<{ label: string; method: string; params?: Record<string, unknown> }>;
}
interface Data { rows?: Array<{ label: string; value: string }>; text?: string }

function PluginCard({ panel }: { panel: PluginPanel }): ReactNode {
  const { client, notify, refreshTick } = useDashboard();
  const [data, setData] = useState<Data | null>(null);

  const load = useCallback((): void => {
    void client.call<Data>(panel.method, {})
      .then(setData)
      .catch((reason: unknown) => setData({ text: reasonText(reason) }));
  }, [client, panel.method]);
  useEffect(load, [load, refreshTick]);

  const run = (action: NonNullable<PluginPanel['actions']>[number]): void => {
    void client.call<{ message?: string }>(action.method, action.params ?? {})
      .then((result) => { notify(result?.message ?? `${action.label}: done`, 'good'); load(); })
      .catch((reason: unknown) => notify(`${action.label}: ${reasonText(reason)}`, 'bad'));
  };

  return (
    <section className="rounded bg-surface px-4 py-3">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <h3 className="mr-auto font-display text-base font-semibold">{panel.title}</h3>
        {panel.actions?.map((action) => <Btn key={action.label} onClick={() => run(action)}>{action.label}</Btn>)}
        <Btn onClick={load}>Refresh</Btn>
      </div>
      {data?.rows?.map((row) => <KV key={row.label} label={row.label} value={String(row.value)} />)}
      {data?.text && <pre className="whitespace-pre-wrap font-mono text-xs text-muted">{data.text}</pre>}
    </section>
  );
}

export default function PluginsSection(): ReactNode {
  const { client } = useDashboard();
  const [panels, setPanels] = useState<PluginPanel[]>([]);

  useEffect(() => {
    void client.call<{ panels: PluginPanel[] }>('plugins.panels', {})
      .then((result) => setPanels(result.panels))
      .catch(() => setPanels([]));
  }, [client]);

  return (
    <Panel title="Plugins" subtitle={`${panels.length} panel${panels.length === 1 ? '' : 's'}`}>
      {panels.length === 0
        ? <Empty>No plugin panels. Create one with rnctl plugin create &lt;name&gt;.</Empty>
        : <div className="space-y-3">{panels.map((panel) => <PluginCard key={panel.id} panel={panel} />)}</div>}
    </Panel>
  );
}
