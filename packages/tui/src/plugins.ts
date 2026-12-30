import type { RpcClient } from '@rnctl/core';
import type { PanelData, PanelDefinition } from '@rnctl/sdk';
import { useKeyboard } from '@opentui/react';
import { createElement, useEffect, useState, type ReactNode } from 'react';

/** `q`, `r` and digits already mean something on every screen. */
const ACTION_KEYS = ['a', 's', 'd', 'f', 'g', 'h'];

interface PluginsProps {
  client: RpcClient;
  colors: { accent: string; muted: string; text: string; bad: string };
  frame: (title: string, meta: string | undefined, children: ReactNode) => ReactNode;
}

/** Renders whatever panels the loaded plugins registered. */
export function PluginsScreen({ client, colors, frame }: PluginsProps): ReactNode {
  const [panels, setPanels] = useState<PanelDefinition[]>([]);
  const [index, setIndex] = useState(0);
  const [data, setData] = useState<PanelData>({});
  const [status, setStatus] = useState('');
  const current = panels[index];

  const load = (panel: PanelDefinition | undefined): void => {
    if (!panel) return;
    void client.call<PanelData>(panel.method, {})
      .then(setData)
      .catch((reason: unknown) => setData({ text: String(reason) }));
  };

  useEffect(() => {
    void client.call<{ panels: PanelDefinition[] }>('plugins.panels', {})
      .then((result) => setPanels(result.panels))
      .catch((reason: unknown) => setStatus(String(reason)));
  }, [client]);
  useEffect(() => { setData({}); setStatus(''); load(current); }, [current?.id]);

  useKeyboard((key) => {
    if (key.ctrl || key.meta || key.eventType === 'release' || panels.length === 0) return;
    if (key.name === 'up') setIndex((value) => (value + panels.length - 1) % panels.length);
    else if (key.name === 'down') setIndex((value) => (value + 1) % panels.length);
    else if (key.name === 'r') load(current);
    else {
      const action = current?.actions?.[ACTION_KEYS.indexOf(key.name)];
      if (!action) return;
      void client.call<{ message?: string }>(action.method, action.params ?? {})
        .then((result) => { setStatus(result?.message ?? `${action.label}: done`); load(current); })
        .catch((reason: unknown) => setStatus(`${action.label}: ${String(reason)}`));
    }
  });

  const line = (content: string, fg: string): ReactNode => createElement('text', { fg, truncate: true }, content);
  return frame(
    'Plugins',
    `${panels.length} panel${panels.length === 1 ? '' : 's'}`,
    createElement(
      'box',
      { flexDirection: 'column', flexGrow: 1, minHeight: 0, overflow: 'hidden' },
      panels.length === 0
        ? line('No plugin panels. Create one with: rnctl plugin create <name>', colors.muted)
        : null,
      ...panels.map((panel, position) => line(`${position === index ? '▸' : ' '} ${panel.title}`, position === index ? colors.accent : colors.muted)),
      current?.actions?.length
        ? line(current.actions.slice(0, ACTION_KEYS.length).map((action, position) => `[${ACTION_KEYS[position]}] ${action.label}`).join('  '), colors.accent)
        : null,
      ...(data.rows ?? []).map((row) => line(`${row.label}: ${String(row.value)}`, colors.text)),
      data.text ? line(data.text, colors.text) : null,
      status ? line(status, colors.muted) : null,
      panels.length ? line('↑↓ panel · r refresh', colors.muted) : null,
    ),
  );
}
