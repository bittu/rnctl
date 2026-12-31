/**
 * Fixed-viewport mission control: header, side menu and footer never scroll; only
 * the active screen's content does. All state lives in Dashboard, so switching
 * screens keeps the device list, selection, log buffer, Metro status and health.
 *
 * Screens: 1-9 or [/] or ←/→ or click · devices: ↑/↓ or click · b boot · p shutdown ·
 * f install app · a run app · I/A build+run on device · c cold boot · e erase (typed confirmation) · v reverse ·
 * n create device · r reload · d dev menu · s start · t restart · x stop · c clear logs elsewhere ·
 * i environment · broadcast: r/d/t · tweaks: ↑↓ target, letter actions ·
 * e2e: m/t framework, ↑↓ flow, Enter run, x cancel · q/Ctrl+C quit.
 */
import { PluginsScreen } from './plugins.js';
import {
  createCliRenderer,
  createTextAttributes,
  type CliRenderer,
  type KeyEvent,
  type ScrollBoxRenderable,
} from '@opentui/core';
import { createElement, createRoot, useKeyboard, useRenderer, type Root } from '@opentui/react';
import { RpcClient } from '@rnctl/core';
import type { DeviceInfo, LogEntry, ProcessExit } from '@rnctl/sdk';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Splash, splashEnabled } from './splash.js';

type Tone = 'accent' | 'good' | 'warn' | 'bad' | 'muted' | 'text';
type ScreenId = 'devices' | 'logs' | 'metro' | 'environment' | 'broadcast' | 'storage' | 'perf' | 'tweaks' | 'e2e' | 'plugins';
type DeviceFilter = 'all' | 'ios' | 'android';
type Platform = 'ios' | 'android';
type MetroStatus = 'unknown' | 'running' | 'stopped';
type PromptKind = 'installApp' | 'runApp' | 'deepLink' | 'storageEdit' | 'perfSourcemap' | 'perfStack' | 'perfApp'
  | 'tweakLocation' | 'tweakBattery' | 'tweakNetwork' | 'tweakPushBundle' | 'tweakPushPayload' | 'e2eConfig'
  | 'deviceCreatePlatform' | 'deviceCreateName' | 'deviceErase' | 'logcatPid' | 'logFilter' | 'logApp' | 'stopApp' | 'uninstallApp' | 'deviceDelete';
interface Notice { text: string; tone: Tone }
interface ActionResult { ok: boolean; message: string }
interface MetroRunResult { started: boolean; message?: string; pid?: number }
interface BroadcastItem { id: string; platform: string; ok: boolean; message: string }
interface BroadcastResult { results: BroadcastItem[]; sent: number }
interface BroadcastSummary { label: string; sent: number; results: BroadcastItem[] }
interface HealthCheck { name: string; ok: boolean; detail: string }
interface ProjectInfo {
  name: string;
  isReactNative: boolean;
  scripts: Array<{ name: string; command: string }>;
}
interface DeviceGroup { platform: Platform; devices: DeviceInfo[] }
type LogSourceId = 'metro' | 'console' | 'android' | 'ios' | 'network';
interface LogSource { id: LogSourceId; label: string; available: boolean; reason?: string }
interface LogSession {
  sessionId: string;
  source: LogSourceId;
  label: string;
  entries: LogEntry[];
  /** Native tabs: the app whose logs are shown (`*` for all), and the project's own. */
  app?: string;
  defaultApp?: string;
}
interface AttachResult { sessionId: string; started: boolean; message: string; app?: string; defaultApp?: string }
interface NetworkStatus { available: boolean; reason?: string; targets: number; attached: boolean }
interface StorageApp { id: string; platform: Platform; device: string }
/** The same bundle id can exist on both platforms and on several devices. */
const appKey = (app: StorageApp): string => `${app.platform}:${app.device}:${app.id}`;
/** Returns the current value when a poll brought nothing new, so the screen is not redrawn. */
function keepIfSame<T>(current: T, next: T): T {
  return JSON.stringify(current) === JSON.stringify(next) ? current : next;
}
/** Names the copy of an app being edited, since the same app id can be installed on several devices. */
function deviceLabel(devices: DeviceInfo[], platform: Platform, id: string): string {
  const name = devices.find((device) => device.platform === platform && device.id === id)?.name;
  const short = id.length > 14 ? id.slice(0, 8) : id;
  const os = platform === 'ios' ? 'iOS' : 'Android';
  return name && name !== id ? `${os} · ${name} (${short})` : `${os} · ${short}`;
}
type StorageKind = 'asyncstorage-json' | 'asyncstorage-sqlite' | 'sqlite' | 'mmkv';
interface StorageSourceInfo { id: string; kind: StorageKind; path: string; available: boolean; reason?: string }
interface StorageEntry { key: string; value: string }
interface PerfCrash {
  id: string;
  platform: Platform;
  app: string;
  timestamp: number;
  kind: 'js' | 'native';
  source: string;
  excerpt: string;
  frames: string[];
}
interface FpsSample {
  id: string;
  timestamp: number;
  platform: 'android';
  app: string;
  frames?: number;
  jankyPct?: number;
  p90Ms?: number;
  p95Ms?: number;
}
interface NetworkEntry {
  id: string;
  timestamp: number;
  requestId: string;
  method: string;
  url: string;
  status?: number;
  statusText?: string;
  resourceType?: string;
  durationMs?: number;
  requestHeaders: Record<string, string>;
  responseHeaders: Record<string, string>;
  errorText?: string;
}
interface TweakDevice { id: string; name?: string; platform: Platform; state?: string; booted?: boolean; isEmulator?: boolean }
interface TweakResult { id: string; platform: Platform; ok: boolean; message: string; status: 'applied' | 'unavailable' | 'error' }
interface TweakHistoryItem { label: string; result: TweakResult }
type TweakAction = 'location' | 'dark' | 'light' | 'statusBar' | 'network' | 'battery' | 'push' | 'airplaneOn' | 'airplaneOff' | 'reset';
interface E2eFramework { id: 'maestro' | 'maestro-runner' | 'detox'; available: boolean; version?: string; reason?: string; installHint?: string }
interface E2eFlow { id: string; path: string; name: string; framework: 'maestro' | 'maestro-runner' | 'detox' }
interface E2eRun {
  runId: string;
  framework: 'maestro' | 'maestro-runner' | 'detox';
  flow: string;
  device: string;
  platform: Platform;
  configuration?: string;
  state: 'running' | 'passed' | 'failed' | 'error' | 'cancelled';
  startedAt: number;
  finishedAt?: number;
  exitCode?: number;
  summary?: string;
  error?: string;
  artifactsDir: string;
  screenshots: string[];
}

const TWEAK_ACTIONS: ReadonlyArray<{ id: TweakAction; label: string; key: string }> = [
  { id: 'location', label: 'Location or route', key: 'g' },
  { id: 'dark', label: 'Dark mode', key: 'd' },
  { id: 'light', label: 'Light mode', key: 'l' },
  { id: 'statusBar', label: 'Clean status bar', key: 's' },
  { id: 'network', label: 'Network profile', key: 'n' },
  { id: 'battery', label: 'Battery level', key: 'b' },
  { id: 'push', label: 'Mock push', key: 'p' },
  { id: 'airplaneOn', label: 'Airplane on', key: 'a' },
  { id: 'airplaneOff', label: 'Airplane off', key: 'o' },
  { id: 'reset', label: 'Reset all', key: 'z' },
];
const NETWORK_PROFILES = ['gsm', 'edge', 'umts', 'hsdpa', 'lte', 'full'] as const;

/** Mirrors the plugin's availability rules so unavailable rows can be marked up front. */
function tweakUnavailable(action: TweakAction, device: TweakDevice | undefined): string | null {
  if (!device) return 'Select a target first';
  const android = device.platform === 'android';
  const physical = device.isEmulator === false;
  if (action === 'location') return android && physical ? 'GPS injection is emulator-only' : null;
  if (action === 'statusBar') return android ? 'Status bar overrides are iOS-only' : null;
  if (action === 'network') return !android || physical ? 'Network throttle is emulator-only' : null;
  if (action === 'battery') return !android ? 'Battery override is Android-only' : null;
  if (action === 'push') return android ? 'Mock push is iOS-only in this plugin' : null;
  if ((action === 'airplaneOn' || action === 'airplaneOff') && android && physical) return 'Airplane mode is emulator-only on Android';
  return null;
}

/** Collapse multi-line command output before truncating so rows stay one line. */
function oneLine(value: string | undefined, max: number): string {
  return cut((value ?? '').replace(/\s+/g, ' ').trim(), max);
}

/** How often an open dashboard looks for devices and apps changed outside rnctl. */
const POLL_MS = 5000;
const MAX_LOGS = 200;
const NETWORK_SESSION_ID = 'network';
const DEVICE_REFRESH_METHODS = new Set([
  'devices.boot', 'devices.shutdown', 'devices.coldBoot', 'devices.erase', 'devices.create', 'devices.delete',
]);
const SCREENS: ReadonlyArray<{ id: ScreenId; label: string; key: string }> = [
  { id: 'devices', label: 'Devices', key: '1' },
  { id: 'logs', label: 'Logs', key: '2' },
  { id: 'metro', label: 'Metro', key: '3' },
  { id: 'environment', label: 'Environment', key: '4' },
  { id: 'broadcast', label: 'Broadcast', key: '5' },
  { id: 'storage', label: 'Storage', key: '6' },
  { id: 'perf', label: 'Perf', key: '7' },
  { id: 'tweaks', label: 'Tweaks', key: '8' },
  { id: 'e2e', label: 'E2E', key: '9' },
  { id: 'plugins', label: 'Plugins', key: '0' },
];

/** Second footer line: the keys that do something on the current screen. */
const SCREEN_HINTS: Record<ScreenId, string> = {
  devices: 'Devices: h unused · b/p boot · c cold · e erase · n new · z delete · v reverse · f install · a run · y stop · u uninstall · I/A build',
  logs: 'Logs: 1-5 source · a app · u app default · f regex · e export · Tab tabs · w close · c clear',
  metro: 'Metro: s start · x stop · t restart · r reload · d dev menu · j DevTools · ↑↓ script · Enter run',
  environment: 'Environment: checks refresh when you open this screen',
  broadcast: 'Broadcast: r reload · k shake · d link · t dark',
  storage: 'Storage: ↑↓ pick · Enter open/edit · Esc back',
  perf: 'Perf: ↑↓ crash · Enter detail · s symbolicate · f FPS start/stop',
  tweaks: 'Tweaks: g loc · d/l look · s bar · n net · b batt · p push · a/o air · z reset',
  e2e: 'E2E: m/r/t fw · ↑↓ flow · d device · o OS · c cfg · Enter run · x cancel',
  plugins: 'Plugins: ↑↓ panel · a/s/d/f/g/h actions · r refresh',
};

/** Flat, neutral near-black palette: every surface is a shade of grey, not blue. */
const C = {
  accent: '#22d3ee',
  good: '#34d399',
  warn: '#fbbf24',
  bad: '#f87171',
  muted: '#71717a',
  text: '#e4e4e7',
  root: '#09090b',
  surface: '#111113',
  content: '#0d0d0f',
  selected: '#1c1c20',
  separator: '#1f1f23',
  warnBg: '#1a1508',
} as const;

const BOLD = createTextAttributes({ bold: true });
const DIM = createTextAttributes({ dim: true });

function cut(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, Math.max(0, max - 1))}…`;
}

function clock(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString('en-GB', { hour12: false, hour: '2-digit', minute: '2-digit' });
}

function reasonText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

function t(content: string, opts: {
  fg?: string;
  bold?: boolean;
  dim?: boolean;
  truncate?: boolean;
  grow?: boolean;
  width?: number | `${number}%`;
  shrink?: boolean;
} = {}): ReactNode {
  return createElement('text', {
    content,
    height: 1,
    fg: opts.fg ?? C.text,
    attributes: opts.bold ? BOLD : opts.dim ? DIM : undefined,
    truncate: opts.truncate,
    width: opts.width,
    flexGrow: opts.grow ? 1 : undefined,
    flexShrink: opts.shrink ? 0 : undefined,
    minWidth: opts.grow ? 0 : undefined,
  });
}

function panel(title: string, meta: string | undefined, children: ReactNode): ReactNode {
  return createElement(
    'box',
    {
      flexDirection: 'column',
      backgroundColor: C.content,
      paddingX: 2,
      paddingY: 1,
      gap: 1,
      flexGrow: 1,
      flexBasis: 0,
      minHeight: 0,
      overflow: 'hidden',
    },
    createElement(
      'box',
      { flexDirection: 'row', justifyContent: 'space-between', flexShrink: 0, minHeight: 0 },
      t(title, { bold: true }),
      meta ? t(meta, { fg: C.muted, dim: true }) : null,
    ),
    children,
  );
}

/** Booted devices first; iOS and Android stay as separate groups. */
function deviceGroups(devices: DeviceInfo[]): DeviceGroup[] {
  return (['ios', 'android'] as const)
    .map((platform) => ({
      platform,
      devices: devices
        .filter((device) => device.platform === platform)
        .sort((a, b) => Number(b.state === 'booted') - Number(a.state === 'booted')
          // Newest OS first, then by name.
          || (b.os ?? '').localeCompare(a.os ?? '', undefined, { numeric: true }) || a.name.localeCompare(b.name, undefined, { numeric: true })),
    }))
    .filter((group) => group.devices.length > 0)
    .sort((a, b) => {
      const bootedA = a.devices.filter((device) => device.state === 'booted').length;
      const bootedB = b.devices.filter((device) => device.state === 'booted').length;
      return bootedB - bootedA || (a.platform === 'ios' ? -1 : 1);
    });
}

function deviceRow(device: DeviceInfo, active: boolean, nameWidth: number, onSelect: (id: string) => void): ReactNode {
  const booted = device.state === 'booted';
  return createElement(
    'box',
    {
      key: `dev-${device.id}`,
      id: `dev-${device.id}`,
      flexDirection: 'row',
      gap: 1,
      height: 1,
      flexShrink: 0,
      paddingX: 1,
      backgroundColor: active ? C.selected : undefined,
      onMouseUp: () => onSelect(device.id),
    },
    t(active ? '▸' : ' ', { fg: active ? C.accent : C.muted, shrink: true }),
    t(cut(device.name, nameWidth), { bold: active }),
    t(device.os ?? (device.platform === 'ios' ? 'iOS' : 'AND'), { fg: active ? C.accent : C.muted, shrink: true }),
    t(booted ? '· running' : '· shutdown', { fg: booted ? C.good : C.muted, shrink: true }),
  );
}

function wiredAction(label: string, tone: Tone, onPress: () => void): ReactNode {
  return createElement(
    'box',
    {
      key: label,
      height: 1,
      flexDirection: 'row',
      gap: 1,
      paddingX: 1,
      flexShrink: 0,
      backgroundColor: C.selected,
      onMouseUp: onPress,
    },
    t('›', { fg: C[tone] }),
    t(label, { fg: C[tone], bold: true, truncate: true }),
  );
}

function DeviceActions({ device, width, compact, prompt, promptValue, createPlatform, onBoot, onShutdown, onInstall, onRunApp, onRunBuildIos, onRunBuildAndroid, onColdBoot, onErase, onStopApp, onUninstallApp, onDelete, onReverse, onCreate, onSelectCreatePlatform, onReload, onMenu, onStart, onStop }: {
  device: DeviceInfo | undefined;
  width: number;
  compact: boolean;
  prompt: PromptKind | null;
  promptValue: string;
  createPlatform: Platform | null;
  onBoot: () => void;
  onShutdown: () => void;
  onInstall: () => void;
  onRunApp: () => void;
  onRunBuildIos: () => void;
  onRunBuildAndroid: () => void;
  onColdBoot: () => void;
  onErase: () => void;
  onStopApp: () => void;
  onUninstallApp: () => void;
  onDelete: () => void;
  onReverse: () => void;
  onCreate: () => void;
  onSelectCreatePlatform: (platform: Platform) => void;
  onReload: () => void;
  onMenu: () => void;
  onStart: () => void;
  onStop: () => void;
}): ReactNode {
  if (!device && prompt === null) {
    return createElement(
      'box',
      { width, flexShrink: 0, backgroundColor: C.surface, paddingX: 1, paddingY: 1, overflow: 'hidden' },
      t('Actions', { bold: true }),
      t('Select a device to see actions.', { fg: C.muted, dim: true }),
    );
  }
  const booted = device?.state === 'booted';
  // No file picker in the TUI: install takes a typed path, run takes a typed bundle/package id.
  const promptRows: ReactNode[] = prompt === 'deviceDelete'
    ? [
      t('⚠ DESTRUCTIVE', { fg: C.bad, bold: true }),
      t('Removes this device', { fg: C.bad, truncate: true }),
      t('Type delete then ↵:', { fg: C.warn }),
      t(`${cut(promptValue, width - 3)}▌`, { fg: C.text }),
      t('esc = cancel', { fg: C.muted, dim: true }),
    ]
    : prompt === 'uninstallApp'
      ? [
        t('⚠ Uninstall app', { fg: C.bad, bold: true }),
        t('Its data is lost', { fg: C.bad, truncate: true }),
        t('Type the app id:', { fg: C.warn }),
        t(`${cut(promptValue, width - 3)}▌`, { fg: C.text }),
        t('↵ uninstall · esc', { fg: C.muted, dim: true }),
      ]
      : prompt === 'deviceErase'
    ? [
      t('⚠ DESTRUCTIVE', { fg: C.bad, bold: true }),
      t('Erases ALL data', { fg: C.bad, truncate: true }),
      t('Type erase then ↵:', { fg: C.warn }),
      t(`${cut(promptValue, width - 3)}▌`, { fg: C.text }),
      t('esc = cancel', { fg: C.muted, dim: true }),
    ]
    : prompt === 'deviceCreatePlatform'
      ? [
        t('New device platform', { fg: C.muted }),
        wiredAction(`i iOS${createPlatform === 'ios' ? ' ✓' : ''}`, createPlatform === 'ios' ? 'good' : 'accent', () => onSelectCreatePlatform('ios')),
        wiredAction(`a Android${createPlatform === 'android' ? ' ✓' : ''}`, createPlatform === 'android' ? 'good' : 'accent', () => onSelectCreatePlatform('android')),
        t('i/a then ↵ · esc cancel', { fg: C.muted, dim: true }),
      ]
      : prompt === 'deviceCreateName'
        ? [
          t(`New ${createPlatform === 'ios' ? 'iOS' : 'Android'} name`, { fg: C.muted }),
          t(`${cut(promptValue, width - 3)}▌`, { fg: C.text }),
          t('↵ create · esc cancel', { fg: C.muted, dim: true }),
        ]
        : prompt === 'logcatPid'
          ? [
            t('Android app PID', { fg: C.muted }),
            t(`${cut(promptValue, width - 3)}▌`, { fg: C.text }),
            t('numeric pid · ↵ attach · esc cancel', { fg: C.muted, dim: true }),
          ]
          : prompt === 'logFilter'
            ? [
              t('Log regex filter', { fg: C.muted }),
              t(`${cut(promptValue, width - 3)}▌`, { fg: C.text }),
              t('regex · ↵ apply · esc cancel', { fg: C.muted, dim: true }),
            ]
            : [
              t(prompt === 'installApp' ? 'Install path' : prompt === 'deepLink' ? 'Deep link URL' : 'Bundle / package', { fg: C.muted }),
              t(`${cut(promptValue, width - 3)}▌`, { fg: C.text }),
              t('↵ ok · esc cancel', { fg: C.muted, dim: true }),
            ];
  // shortcut: an 80x24 rail fits nine rows; Metro controls stay on screen 3 and global keys.
  const deviceActions: ReactNode[] = [
    wiredAction(booted ? 'p Shutdown' : 'b Boot', booted ? 'warn' : 'good', booted ? onShutdown : onBoot),
    wiredAction('f Install app', 'accent', onInstall),
    wiredAction('a Run app', 'accent', onRunApp),
    process.platform === 'darwin'
      ? wiredAction('I Build+run iOS', 'accent', onRunBuildIos)
      : t('iOS needs macOS', { fg: C.muted, dim: true, truncate: true }),
    wiredAction(compact ? 'A Build+run And' : 'A Build+run Android', 'accent', onRunBuildAndroid),
    wiredAction('c Cold boot', 'warn', onColdBoot),
    wiredAction('e Erase', 'bad', onErase),
    wiredAction('v Reverse', 'accent', onReverse),
    wiredAction('n Create', 'accent', onCreate),
    wiredAction('y Stop app', 'warn', onStopApp),
    wiredAction('u Uninstall app', 'bad', onUninstallApp),
    wiredAction('z Delete device', 'bad', onDelete),
    ...(compact ? [] : [
      wiredAction('r JS reload', 'accent', onReload),
      wiredAction('d Dev menu', 'warn', onMenu),
      wiredAction('s Metro start', 'good', onStart),
      wiredAction('x Stop', 'bad', onStop),
    ]),
  ];
  return createElement(
    'box',
    {
      width,
      flexShrink: 0,
      backgroundColor: C.surface,
      paddingX: 1,
      paddingY: compact ? 0 : 1,
      flexDirection: 'column',
      overflow: 'hidden',
    },
    t('Actions', { bold: true }),
    t(cut(device?.name ?? (prompt?.startsWith('deviceCreate') ? 'New device' : ''), width - 2), { fg: C.muted }),
    prompt === null ? createElement(
      'box',
      { key: 'device-actions', flexDirection: 'column', flexShrink: 0 },
      deviceActions,
    ) : createElement(
      'box',
      { key: 'prompt', flexDirection: 'column', flexShrink: 0 },
      promptRows,
    ),
  );
}

function DevicesScreen({ groups, selectedId, nameWidth, scrollRef, onSelect, actions }: {
  groups: DeviceGroup[];
  selectedId: string | null;
  nameWidth: number;
  scrollRef: React.RefObject<ScrollBoxRenderable | null>;
  onSelect: (id: string) => void;
  actions: ReactNode;
}): ReactNode {
  const total = groups.reduce((sum, group) => sum + group.devices.length, 0);
  const booted = groups.reduce((sum, group) => sum + group.devices.filter((device) => device.state === 'booted').length, 0);
  return panel(
    'Devices',
    `${total} shown · ${booted} booted`,
    createElement(
      'box',
      { flexDirection: 'row', flexGrow: 1, flexBasis: 0, minHeight: 0, gap: 1, overflow: 'hidden' },
      createElement(
        'scrollbox',
        { ref: scrollRef, flexGrow: 1, flexBasis: 0, minHeight: 0, overflow: 'hidden', scrollY: true, scrollbarOptions: { visible: false, showArrows: false } },
        groups.map((group) => createElement(
          'box',
          { key: group.platform, flexDirection: 'column', flexShrink: 0 },
          t(group.platform === 'ios' ? `iOS · ${group.devices.length}` : `ANDROID · ${group.devices.length}`, { fg: C.muted, dim: true }),
          group.devices.map((device) => deviceRow(device, device.id === selectedId, nameWidth, onSelect)),
        )),
        total === 0 ? t('No devices match this view.', { fg: C.muted, dim: true }) : null,
      ),
      actions,
    ),
  );
}

function logTone(level: LogEntry['level']): Tone {
  return level === 'error' ? 'bad' : level === 'warn' ? 'warn' : level === 'debug' ? 'muted' : 'accent';
}

/** Native log lines repeat the date, pid and level that each row already shows. */
function shortMessage(message: string): string {
  return message
    .replace(/^\d\d-\d\d \d\d:\d\d:\d\d\.\d+\s+\d+\s+\d+\s+[VDIWEF]\s+/, '')
    .replace(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d+\s+(?:Db|Df|I|E|F|A)\s+[^[]*\[\d+:[0-9a-f]+\]\s+/, '');
}

function LogsScreen({ entries, sources, sessions, activeSessionId, selectedSourceIndex, compact, networkEntries, selectedRequestId, requestBody, onSelectTab, onCloseTab, onAttachSource, onSelectSource, onNetworkRow, logFilter, onEditApp, onDefaultApp }: {
  entries: LogEntry[];
  sources: LogSource[];
  sessions: LogSession[];
  activeSessionId: string | null;
  selectedSourceIndex: number;
  compact: boolean;
  networkEntries: NetworkEntry[];
  selectedRequestId: string | null;
  requestBody: { id: string; text: string } | null;
  logFilter?: string;
  onEditApp: () => void;
  onDefaultApp: () => void;
  onSelectTab: (sessionId: string | null) => void;
  onCloseTab: (sessionId: string) => void;
  onAttachSource: (source: LogSource) => void;
  onSelectSource: (index: number) => void;
  onNetworkRow: (entry: NetworkEntry) => void;
}): ReactNode {
  const visible = activeSessionId === null ? entries : sessions.find((session) => session.sessionId === activeSessionId)?.entries ?? [];
  const logPattern = logFilter ? (() => { try { return new RegExp(logFilter); } catch { return undefined; } })() : undefined;
  const filtered = logPattern ? visible.filter((entry) => logPattern!.test(entry.message)) : visible;
  const networkActive = activeSessionId === NETWORK_SESSION_ID;
  const appSession = sessions.find((session) => session.sessionId === activeSessionId && (session.source === 'android' || session.source === 'ios'));
  const request = networkActive ? networkEntries.find((entry) => entry.id === selectedRequestId) : undefined;
  const chip = (key: string, label: string, active: boolean, tone: Tone, onPress: () => void): ReactNode => createElement(
    'box',
    {
      key,
      height: 1,
      flexDirection: 'row',
      gap: 1,
      paddingX: 1,
      flexShrink: 0,
      backgroundColor: active ? C.selected : undefined,
      onMouseUp: onPress,
    },
    t(label, { fg: active ? C.text : C[tone], bold: active, truncate: true }),
  );
  const shortLabel = (source: LogSource): string => {
    if (source.id === 'console') return 'JS';
    if (compact) return source.id === 'android' ? 'And' : source.id === 'network' ? 'Net' : source.label;
    return source.id === 'android' ? 'Android' : source.label;
  };
  return panel(
    'Live logs',
    `${networkActive ? networkEntries.length : filtered.length} entries · ${sessions.length} tabs`,
    createElement(
      'box',
      { flexDirection: 'column', flexGrow: 1, flexBasis: 0, minHeight: 0, overflow: 'hidden' },
      createElement(
        'box',
        { flexDirection: 'row', gap: 1, flexShrink: 0 },
        chip('all', activeSessionId === null ? '▸ All' : 'All', activeSessionId === null, 'accent', () => onSelectTab(null)),
        ...sessions.flatMap((session) => [
          chip(
            `tab-${session.sessionId}`,
            `${session.sessionId === activeSessionId ? '▸ ' : ''}${session.label}`,
            session.sessionId === activeSessionId,
            'accent',
            () => onSelectTab(session.sessionId),
          ),
          chip(`close-${session.sessionId}`, '×', false, 'muted', () => onCloseTab(session.sessionId)),
        ]),
        chip('new', '+ new', false, 'muted', () => onSelectSource(selectedSourceIndex)),
      ),
      createElement(
        'box',
        { flexDirection: 'row', gap: 1, flexShrink: 0 },
        sources.map((source, index) => chip(
          `source-${source.id}`,
          `${source.available ? '' : '⊘ '}${index + 1} ${shortLabel(source)}`,
          index === selectedSourceIndex && source.available,
          source.available ? 'text' : 'muted',
          () => { onSelectSource(index); onAttachSource(source); },
        )),
      ),
      appSession
        ? createElement(
          'box',
          { flexDirection: 'row', gap: 1, flexShrink: 0, height: 1 },
          t('App filter:', { fg: C.muted, shrink: true }),
          t(appSession.app === '*' ? 'all apps' : appSession.app ?? 'all apps', { fg: C.accent, bold: true, truncate: true }),
          chip('app-edit', 'a change', false, 'accent', onEditApp),
          appSession.defaultApp && appSession.app !== appSession.defaultApp
            ? chip('app-default', 'u app default', false, 'warn', onDefaultApp)
            : t(appSession.defaultApp ? '(app default)' : '(app id not detected)', { fg: C.muted, dim: true, shrink: true }),
        )
        : null,
      createElement(
        'scrollbox',
        {
          flexGrow: 1,
          flexBasis: 0,
          minHeight: 0,
          overflow: 'hidden',
          scrollY: true,
          stickyScroll: true,
          stickyStart: 'bottom',
          focused: true,
          scrollbarOptions: { visible: false, showArrows: false },
        },
        networkActive
          ? networkEntries.length === 0
            ? t('No requests captured yet.', { fg: C.muted, dim: true })
            : networkEntries.slice(-MAX_LOGS).map((entry) => {
              const failed = Boolean(entry.errorText) || (entry.status !== undefined && entry.status >= 400);
              let target = entry.url;
              try { target = `${new URL(entry.url).host}${new URL(entry.url).pathname}`; } catch { /* keep raw url */ }
              return createElement(
                'box',
                {
                  key: entry.id,
                  flexDirection: 'row',
                  gap: 1,
                  height: 1,
                  flexShrink: 0,
                  onMouseUp: () => onNetworkRow(entry),
                },
                t(entry.id === selectedRequestId ? '▸' : ' ', { fg: C.accent, shrink: true }),
                t(entry.method.slice(0, 4).padEnd(4), { fg: C.accent, shrink: true }),
                t(entry.errorText ? 'ERR' : String(entry.status ?? '···'), { fg: failed ? C.bad : C.good, shrink: true }),
                t(cut(target, 36), { fg: C.text, shrink: true }),
                t(entry.durationMs === undefined ? '' : `${Math.round(entry.durationMs)}ms`, { fg: C.muted, shrink: true }),
              );
            })
          : filtered.length === 0
            ? t('No entries match this stream/filter. Attach a source, start Metro, or clear the filter.', { fg: C.muted, dim: true })
            : filtered.map((entry) => createElement(
              'box',
              { key: entry.id, flexDirection: 'row', gap: 1, height: 1, flexShrink: 0 },
              t(clock(entry.timestamp), { fg: C.muted, dim: true }),
              t(entry.level.slice(0, 5).toUpperCase(), { fg: C[logTone(entry.level)] }),
              t(entry.source.replace(/^(logcat|simlog):(\w+)-\d+$/, '$2'), { fg: C.muted }),
              t(cut(shortMessage(entry.message), 200), { grow: true, truncate: true }),
            )),
      ),
      request
        ? createElement(
          'box',
          { flexDirection: 'column', flexShrink: 0, height: 10, overflow: 'hidden', backgroundColor: C.surface, paddingX: 1 },
          t(`${request.method} ${request.url}`, { bold: true, truncate: true }),
          t(`${request.errorText ?? request.status ?? 'pending'} ${request.statusText ?? ''} · ${headerLine(request.responseHeaders)}`, { fg: C.muted, truncate: true }),
          t(`Request: ${headerLine(request.requestHeaders)}`, { fg: C.muted, truncate: true }),
          ...(requestBody?.id === request.id ? requestBody.text : 'Loading body…').split('\n').slice(0, 7)
            .map((line, index) => createElement('text', { key: `body-${index}`, fg: C.text, truncate: true }, line || ' ')),
        )
        : null,
    ),
  );
}

/** Header names worth a glance; credentials are never echoed to the terminal. */
function headerLine(headers: Record<string, string> | undefined): string {
  return Object.entries(headers ?? {})
    .map(([key, value]) => `${key}: ${/^(authorization|cookie|set-cookie|x-api-key|x-auth-token)$/i.test(key) ? '[redacted]' : value}`)
    .join(' · ') || 'no headers';
}

function metroAction(label: string, tone: Tone, onPress: () => void): ReactNode {
  return createElement(
    'box',
    { key: label, height: 1, paddingX: 1, flexShrink: 0, backgroundColor: C.selected, onMouseUp: onPress },
    t(label, { fg: C[tone], bold: true }),
  );
}

function MetroScreen({ metro, scripts, selectedScript, commandWidth, visibleRows, scrollTop, scrollRef, onSelectScript, onRunScript, onStart, onStop, onRestart, onReload, onMenu, onDevTools }: {
  metro: { status: MetroStatus; pid?: number };
  scripts: ProjectInfo['scripts'];
  selectedScript: string | null;
  commandWidth: number;
  visibleRows: number;
  scrollTop: number;
  scrollRef: React.RefObject<ScrollBoxRenderable | null>;
  onSelectScript: (name: string) => void;
  onRunScript: (name: string) => void;
  onStart: () => void;
  onStop: () => void;
  onRestart: () => void;
  onReload: () => void;
  onMenu: () => void;
  onDevTools: () => void;
}): ReactNode {
  const tone: Tone = metro.status === 'running' ? 'good' : metro.status === 'stopped' ? 'bad' : 'warn';
  const glyph = metro.status === 'running' ? '●' : metro.status === 'stopped' ? '○' : '◐';
  return panel(
    'Metro',
    metro.status,
    createElement(
      'box',
      { flexDirection: 'column', flexGrow: 1, flexBasis: 0, minHeight: 0, overflow: 'hidden' },
      createElement(
        'box',
        { flexDirection: 'row', gap: 1, flexShrink: 0 },
        t(glyph, { fg: C[tone], bold: true }),
        t(metro.status, { fg: C[tone], bold: true }),
        t(metro.pid === undefined ? '' : `pid ${metro.pid}`, { fg: C.muted, dim: true }),
      ),
      createElement(
        'box',
        { flexDirection: 'row', gap: 1, flexShrink: 0 },
        metroAction('Start', 'good', onStart),
        metroAction('Stop', 'bad', onStop),
        metroAction('Restart', 'warn', onRestart),
        metroAction('Reload', 'accent', onReload),
        metroAction('Dev menu', 'warn', onMenu),
        metroAction('j DevTools', 'accent', onDevTools),
      ),
      t('Project scripts', { fg: C.muted, bold: true }),
      scripts.length === 0
        ? t('No package.json scripts found', { fg: C.muted, dim: true })
        : createElement(
          'scrollbox',
          {
            ref: scrollRef,
            flexGrow: 1,
            flexBasis: 0,
            minHeight: 0,
            overflow: 'hidden',
            scrollY: true,
            scrollbarOptions: { visible: false, showArrows: false },
          },
          scripts.map((script) => createElement(
            'box',
            {
              key: `script-${script.name}`,
              id: `script-${script.name}`,
              height: 1,
              flexDirection: 'row',
              gap: 1,
              paddingX: 1,
              flexShrink: 0,
              backgroundColor: selectedScript === script.name ? C.selected : undefined,
              onMouseUp: () => { onSelectScript(script.name); onRunScript(script.name); },
            },
            t(selectedScript === script.name ? '▸' : ' ', { fg: selectedScript === script.name ? C.accent : C.muted, shrink: true }),
            t(cut(script.name, 18), { fg: selectedScript === script.name ? C.text : C.muted, bold: selectedScript === script.name, shrink: true }),
            t(cut(script.command, commandWidth), { fg: C.muted, dim: true, shrink: true }),
          )),
        ),
      scripts.length - visibleRows - Math.floor(scrollTop) > 0
        ? t(`↓ ${scripts.length - visibleRows - Math.floor(scrollTop)} more`, { fg: C.muted, dim: true })
        : null,
    ),
  );
}

function BroadcastScreen({ summary, darkEnabled, prompt, promptValue, onReload, onShake, onDeepLink, onDarkMode }: {
  summary: BroadcastSummary | null;
  darkEnabled: boolean;
  prompt: PromptKind | null;
  promptValue: string;
  onReload: () => void;
  onShake: () => void;
  onDeepLink: () => void;
  onDarkMode: () => void;
}): ReactNode {
  const failed = summary?.results.filter((item) => !item.ok) ?? [];
  const ok = summary ? summary.results.length - failed.length : 0;
  return panel(
    'Broadcast',
    summary ? `${summary.sent} targets` : 'all booted devices',
    createElement(
      'box',
      { flexDirection: 'column', flexGrow: 1, flexBasis: 0, minHeight: 0, overflow: 'hidden' },
      prompt === 'deepLink' ? createElement(
        'box',
        { flexDirection: 'column', flexShrink: 0 },
        t('Deep link URL', { fg: C.muted }),
        t(`${cut(promptValue, 48)}▌`, { fg: C.text }),
        t('↵ ok · esc cancel', { fg: C.muted, dim: true }),
      ) : createElement(
        'box',
        { flexDirection: 'column', flexShrink: 0 },
        wiredAction('r Reload JS', 'accent', onReload),
        wiredAction('k Shake devices', 'accent', onShake),
        wiredAction('d Open deep link', 'accent', onDeepLink),
        wiredAction(`t Dark mode ${darkEnabled ? 'off' : 'on'}`, 'warn', onDarkMode),
      ),
      t('Last broadcast', { fg: C.muted, bold: true }),
      summary === null
        ? t('No broadcast yet.', { fg: C.muted, dim: true })
        : createElement(
          'box',
          { flexDirection: 'column', flexShrink: 0 },
          t(`${summary.label} · sent ${summary.sent} · ${ok} ok · ${failed.length} failed`, {
            fg: failed.length > 0 ? C.warn : C.good,
          }),
          failed.slice(0, 6).map((item) => t(`✗ ${cut(item.id, 16)}: ${cut(item.message, 52)}`, { fg: C.bad, truncate: true })),
        ),
      t('Keys: r reload · k shake · d deep link · t dark mode', { fg: C.muted, dim: true }),
    ),
  );
}

function StorageScreen({ step, apps, devices, appId, sources, sourceId, entries, entryKey, prompt, promptValue, confirmWrite, onSelectApp, onSelectSource, onSelectEntry }: {
  step: number;
  apps: StorageApp[] | undefined;
  devices: DeviceInfo[];
  appId: string | null;
  sources: StorageSourceInfo[] | undefined;
  sourceId: string | null;
  entries: StorageEntry[];
  entryKey: string | null;
  prompt: PromptKind | null;
  promptValue: string;
  confirmWrite: boolean;
  onSelectApp: (app: StorageApp) => void;
  onSelectSource: (source: StorageSourceInfo) => void;
  onSelectEntry: (entry: StorageEntry) => void;
}): ReactNode {
  const row = (key: string, marker: string, label: string, meta: string, active: boolean, tone: Tone, onPress: () => void): ReactNode => createElement(
    'box',
    {
      key,
      height: 1,
      flexDirection: 'row',
      gap: 1,
      paddingX: 1,
      flexShrink: 0,
      backgroundColor: active ? C.selected : undefined,
      onMouseUp: onPress,
    },
    t(marker, { fg: active ? C.accent : C[tone], shrink: true }),
    t(label, { fg: active ? C.text : C[tone], shrink: true, truncate: true }),
    t(meta, { fg: C.muted, dim: true, shrink: true, truncate: true }),
  );
  const app = apps?.find((candidate) => appKey(candidate) === appId);
  const target = app ? deviceLabel(devices, app.platform, app.device) : '';
  const list: ReactNode[] = prompt === 'storageEdit'
    ? confirmWrite
      ? [
        t(`Write key ${cut(entryKey ?? '', 28)}?`, { fg: C.warn, bold: true }),
        t(`on ${target}`, { fg: C.warn }),
        t('y = confirm · N/esc = cancel', { fg: C.muted, dim: true }),
      ]
      : [
        t(`Edit ${cut(entryKey ?? '', 28)}`, { fg: C.muted }),
        t(`${cut(promptValue, 48)}▌`, { fg: C.text }),
        t('Enter next · Esc cancel', { fg: C.muted, dim: true }),
      ]
    : step === 0
      ? apps === undefined
      ? [t('Loading apps…', { fg: C.muted, dim: true })]
      : apps.length === 0
        ? [t('No apps found on booted devices.', { fg: C.muted, dim: true })]
        : apps.map((app) => row(
          `app-${appKey(app)}`,
          appKey(app) === appId ? '▸' : ' ',
          app.id,
          deviceLabel(devices, app.platform, app.device),
          appKey(app) === appId,
          'text',
          () => onSelectApp(app),
        ))
    : step === 1
      ? sources === undefined
        ? [t('Loading sources…', { fg: C.muted, dim: true })]
        : sources.length === 0
          ? [t('No storage sources found.', { fg: C.muted, dim: true })]
          : sources.map((source) => row(
            `source-${source.id}`,
            source.available ? (source.id === sourceId ? '▸' : ' ') : '⊘',
            source.kind,
            source.available ? `…/${source.path.split('/').slice(-2).join('/')}` : cut(source.reason ?? 'unavailable', 30),
            source.id === sourceId,
            source.available ? 'text' : 'muted',
            () => onSelectSource(source),
          ))
      : entries.length === 0
        ? [t('No entries found in this source.', { fg: C.muted, dim: true })]
        : entries.map((entry) => row(
          `entry-${entry.key}`,
          entry.key === entryKey ? '▸' : ' ',
          cut(entry.key, 28),
          cut(entry.value, 36),
          entry.key === entryKey,
          'text',
          () => onSelectEntry(entry),
        ));
  return panel(
    'Storage',
    step === 0 ? 'apps' : step === 1 ? 'sources' : `${entries.length} entries`,
    createElement(
      'box',
      { flexDirection: 'column', flexGrow: 1, flexBasis: 0, minHeight: 0, overflow: 'hidden' },
      createElement(
        'box',
        { flexDirection: 'row', gap: 1, flexShrink: 0 },
        t(step === 0 ? '▸1 Apps' : '1 Apps', { fg: step === 0 ? C.accent : C.muted }),
        t('›', { fg: C.muted }),
        t(step === 1 ? '▸2 Sources' : '2 Sources', { fg: step === 1 ? C.accent : C.muted }),
        t('›', { fg: C.muted }),
        t(step === 2 ? '▸3 Entries' : '3 Entries', { fg: step === 2 ? C.accent : C.muted }),
      ),
      step > 0 && app
        ? createElement('box', { flexDirection: 'column', flexShrink: 0 },
          t(target, { fg: C.accent, bold: true, truncate: true }),
          t(app.id, { fg: C.muted, truncate: true }))
        : null,
      createElement(
        'scrollbox',
        { flexGrow: 1, flexBasis: 0, minHeight: 0, overflow: 'hidden', scrollY: true, scrollbarOptions: { visible: false, showArrows: false } },
        list,
      ),
      t('Writes require confirmation · original backed up', { fg: C.muted, dim: true, truncate: true }),
    ),
  );
}

function PerfScreen({ crashes, selectedCrashId, symbolicated, fpsApp, fpsStarted, fpsSamples, prompt, promptValue, onSelectCrash, onSymbolicate, onToggleFps }: {
  crashes: PerfCrash[] | undefined;
  selectedCrashId: string | null;
  symbolicated: string | null;
  fpsApp: string | null;
  fpsStarted: boolean;
  fpsSamples: FpsSample[];
  prompt: PromptKind | null;
  promptValue: string;
  onSelectCrash: (crash: PerfCrash) => void;
  onSymbolicate: () => void;
  onToggleFps: () => void;
}): ReactNode {
  const crashRow = (crash: PerfCrash): ReactNode => createElement(
    'box',
    {
      key: crash.id,
      height: 1,
      flexDirection: 'row',
      gap: 1,
      paddingX: 1,
      flexShrink: 0,
      backgroundColor: crash.id === selectedCrashId ? C.selected : undefined,
      onMouseUp: () => onSelectCrash(crash),
    },
    t(crash.id === selectedCrashId ? '▸' : ' ', { fg: crash.id === selectedCrashId ? C.accent : C.muted, shrink: true }),
    t(crash.platform === 'ios' ? 'iOS' : 'AND', { fg: C.muted, shrink: true }),
    t(crash.kind === 'js' ? 'JS' : 'NAT', { fg: crash.kind === 'js' ? C.accent : C.warn, shrink: true }),
    t(cut(crash.app, 14), { fg: C.text, shrink: true, truncate: true }),
    t(cut(crash.excerpt.split('\n')[0] ?? '', 24), { fg: C.muted, dim: true, shrink: true, truncate: true }),
  );
  const sampleRow = (sample: FpsSample): ReactNode => createElement(
    'box',
    { key: sample.id, flexDirection: 'row', gap: 1, height: 1, flexShrink: 0 },
    t(clock(sample.timestamp), { fg: C.muted, dim: true, shrink: true }),
    t(`${sample.frames ?? 0} frames`, { fg: C.good, shrink: true }),
    t(`jank ${sample.jankyPct === undefined ? '—' : `${Math.round(sample.jankyPct)}%`}`, { fg: C.warn, shrink: true }),
    t(`p95 ${sample.p95Ms === undefined ? '—' : `${Math.round(sample.p95Ms)}ms`}`, { fg: C.muted, shrink: true }),
  );
  return panel(
    'Perf',
    fpsStarted ? `sampling ${fpsApp ?? ''}` : undefined,
    createElement(
      'scrollbox',
      { flexGrow: 1, flexBasis: 0, minHeight: 0, overflow: 'hidden', scrollY: true, scrollbarOptions: { visible: false, showArrows: false } },
      prompt && prompt.startsWith('perf') ? createElement(
        'box',
        { flexDirection: 'column', flexShrink: 0 },
        t(prompt === 'perfSourcemap' ? 'Source map path' : prompt === 'perfStack' ? 'Stack text' : 'App package name', { fg: C.muted }),
        t(`${cut(promptValue, 48)}▌`, { fg: C.text }),
        t('Enter next · Esc cancel', { fg: C.muted, dim: true }),
      ) : null,
      t('Crashes', { fg: C.muted, bold: true }),
      crashes === undefined
        ? t('Loading crashes…', { fg: C.muted, dim: true })
        : crashes.length === 0
          ? t('No crashes found.', { fg: C.muted, dim: true })
          : crashes.slice(0, 8).map(crashRow),
      t('Symbolicate', { fg: C.muted, bold: true }),
      symbolicated
        ? t(cut(symbolicated.split('\n')[0] ?? '', 60), { fg: C.text })
        : t('No symbolicated stack. Press s to supply a source map and stack.', { fg: C.muted, dim: true }),
      t('Frame rate', { fg: C.muted, bold: true }),
      t(fpsStarted
        ? `Sampling ${fpsApp ?? ''} · f stop · ${fpsSamples.length} samples`
        : `Idle · f start (Android only)`, { fg: fpsStarted ? C.good : C.muted }),
      fpsSamples.length === 0
        ? t('No FPS samples yet.', { fg: C.muted, dim: true })
        : fpsSamples.slice(-4).map(sampleRow),
      t('↑↓ crash · Enter detail · s symbolicate · f start/stop', { fg: C.muted, dim: true }),
    ),
  );
}

function TweaksScreen({ devices, selectedId, history, event, listWidth, actionWidth, onSelect, onAction }: {
  devices: TweakDevice[];
  selectedId: string | null;
  history: TweakHistoryItem[];
  event: string | null;
  listWidth: number;
  actionWidth: number;
  onSelect: (id: string) => void;
  onAction: (action: TweakAction) => void;
}): ReactNode {
  const selected = devices.find((device) => device.id === selectedId);
  const deviceRow = (device: TweakDevice): ReactNode => {
    const active = device.id === selectedId;
    return createElement(
      'box',
      {
        key: device.id,
        height: 1,
        flexDirection: 'row',
        gap: 1,
        paddingX: 1,
        flexShrink: 0,
        backgroundColor: active ? C.selected : undefined,
        onMouseUp: () => onSelect(device.id),
      },
      t(active ? '▸' : ' ', { fg: active ? C.accent : C.muted, shrink: true }),
      t(cut(device.name ?? device.id, Math.max(6, listWidth - 12)), { fg: active ? C.text : C.muted, bold: active, shrink: true, truncate: true }),
      t(device.platform === 'ios' ? 'iOS' : 'AND', { fg: active ? C.accent : C.muted, shrink: true }),
      t(device.isEmulator === false ? 'dev' : 'emu', { fg: C.muted, dim: true, shrink: true }),
    );
  };
  const actionRow = (action: { id: TweakAction; label: string; key: string }): ReactNode => {
    const reason = tweakUnavailable(action.id, selected);
    return createElement(
      'box',
      {
        key: action.id,
        height: 1,
        flexDirection: 'row',
        gap: 1,
        paddingX: 1,
        flexShrink: 0,
        onMouseUp: () => onAction(action.id),
      },
      t(reason ? '⊘' : '›', { fg: reason ? C.muted : C.accent, shrink: true }),
      t(`${action.key} ${action.label}`, { fg: reason ? C.muted : C.text, truncate: true }),
    );
  };
  const last = history[history.length - 1];
  const firstReason = TWEAK_ACTIONS.map((action) => tweakUnavailable(action.id, selected)).find((reason) => reason !== null);
  const detail = last
    ? `${last.label}: ${oneLine(last.result.message, actionWidth + listWidth - 4)}`
    : firstReason
      ? `⊘ ${firstReason}`
      : 'Keys g/d/l/s/n/b/p/z · Enter repeats last action';
  const detailTone: Tone = last
    ? last.result.status === 'applied' ? 'good' : last.result.status === 'unavailable' ? 'warn' : 'bad'
    : firstReason ? 'warn' : 'muted';
  return panel(
    'Tweaks',
    `${devices.length} targets${event ? ` · ${oneLine(event, 20)}` : ''}`,
    createElement(
      'box',
      { flexDirection: 'column', flexGrow: 1, flexBasis: 0, minHeight: 0, overflow: 'hidden' },
      createElement(
        'box',
        { flexDirection: 'row', flexGrow: 1, flexBasis: 0, minHeight: 0, gap: 1, overflow: 'hidden' },
        createElement(
          'box',
          { width: listWidth, flexShrink: 0, flexDirection: 'column', minHeight: 0, overflow: 'hidden' },
          t('Booted targets', { fg: C.muted, bold: true }),
          createElement(
            'scrollbox',
            { flexGrow: 1, flexBasis: 0, minHeight: 0, overflow: 'hidden', scrollY: true, scrollbarOptions: { visible: false, showArrows: false } },
            devices.length === 0
              ? t('No booted simulators or emulators found.', { fg: C.muted, dim: true, truncate: true })
              : devices.map(deviceRow),
          ),
        ),
        createElement(
          'box',
          { width: actionWidth, flexShrink: 0, flexDirection: 'column', minHeight: 0, overflow: 'hidden' },
          t('Actions', { bold: true }),
          t(selected ? cut(selected.name ?? selected.id, actionWidth - 2) : 'No target selected', { fg: C.muted, dim: true, truncate: true }),
          createElement(
            'scrollbox',
            { flexGrow: 1, flexBasis: 0, minHeight: 0, overflow: 'hidden', scrollY: true, scrollbarOptions: { visible: false, showArrows: false } },
            TWEAK_ACTIONS.map(actionRow),
          ),
        ),
      ),
      t(detail, { fg: C[detailTone], truncate: true }),
      t(history.length > 1
        ? history.slice(-4, -1).map((item) => `${item.label}: ${oneLine(item.result.message, 24)}`).join('  ·  ')
        : 'Results appear here · unavailable actions show their reason', { fg: C.muted, dim: true, truncate: true }),
    ),
  );
}

function E2eScreen({ frameworks, framework, flows, searchedDirs, devices, flowId, deviceId, platform, configuration, runs, selectedRunId, compact, onFramework, onFlow, onDevice, onPlatform, onConfigure, onRun, onSelectRun, onCancel }: {
  frameworks: E2eFramework[] | undefined;
  framework: 'maestro' | 'maestro-runner' | 'detox';
  flows: E2eFlow[] | undefined;
  searchedDirs: string[];
  devices: DeviceInfo[];
  flowId: string | null;
  deviceId: string | null;
  platform: Platform;
  configuration: string;
  runs: E2eRun[];
  selectedRunId: string | null;
  compact: boolean;
  onFramework: (framework: 'maestro' | 'maestro-runner' | 'detox') => void;
  onFlow: (id: string) => void;
  onDevice: (id: string) => void;
  onPlatform: (platform: Platform) => void;
  onConfigure: () => void;
  onRun: () => void;
  onSelectRun: (runId: string) => void;
  onCancel: (runId: string) => void;
}): ReactNode {
  const width = compact ? 30 : 70;
  const booted = devices.filter((device) => device.state === 'booted');
  const visibleDevices = booted.filter((device) => device.platform === platform);
  const info = frameworks?.find((candidate) => candidate.id === framework);
  const maestro = frameworks?.find((candidate) => candidate.id === 'maestro');
  const runner = frameworks?.find((candidate) => candidate.id === 'maestro-runner');
  const detox = frameworks?.find((candidate) => candidate.id === 'detox');
  const flow = flows?.find((candidate) => candidate.id === flowId) ?? flows?.[0];
  const device = visibleDevices.find((candidate) => candidate.id === deviceId) ?? visibleDevices[0];
  const nextDevice = visibleDevices.length > 0
    ? visibleDevices[(visibleDevices.findIndex((candidate) => candidate.id === device?.id) + 1) % visibleDevices.length]
    : undefined;
  const selectedRun = runs.find((candidate) => candidate.runId === selectedRunId);
  const chip = (key: string, label: string, active: boolean, tone: Tone, onPress: () => void): ReactNode => createElement(
    'box',
    {
      key,
      height: 1,
      flexDirection: 'row',
      gap: 1,
      paddingX: 1,
      flexShrink: 0,
      backgroundColor: active ? C.selected : undefined,
      onMouseUp: onPress,
    },
    t(label, { fg: active ? C.text : C[tone], bold: active, truncate: true }),
  );
  const flowRow = (entry: E2eFlow): ReactNode => createElement(
    'box',
    {
      key: entry.id,
      height: 1,
      flexDirection: 'row',
      gap: 1,
      paddingX: 1,
      flexShrink: 0,
      backgroundColor: entry.id === flow?.id ? C.selected : undefined,
      onMouseUp: () => onFlow(entry.id),
    },
    t(entry.id === flow?.id ? '▸' : ' ', { fg: entry.id === flow?.id ? C.accent : C.muted, shrink: true }),
    t(cut(entry.name, width), { fg: entry.id === flow?.id ? C.text : C.muted, shrink: true, truncate: true }),
    t(cut(entry.id, Math.max(8, width - 24)), { fg: C.muted, dim: true, shrink: true, truncate: true }),
  );
  const runTone = (state: E2eRun['state']): Tone =>
    state === 'passed' ? 'good' : state === 'running' ? 'accent' : state === 'cancelled' ? 'muted' : 'bad';
  const runGlyph = (state: E2eRun['state']): string =>
    state === 'passed' ? '✓' : state === 'running' ? '◐' : state === 'failed' ? '✗' : state === 'cancelled' ? '⊘' : '!';
  const runRow = (run: E2eRun): ReactNode => createElement(
    'box',
    {
      key: run.runId,
      flexDirection: 'column',
      flexShrink: 0,
      paddingX: 1,
      backgroundColor: run.runId === selectedRunId ? C.selected : undefined,
      onMouseUp: () => onSelectRun(run.runId),
    },
    createElement(
      'box',
      { flexDirection: 'row', gap: 1, flexShrink: 0 },
      t(runGlyph(run.state), { fg: C[runTone(run.state)], shrink: true }),
      t(`#${run.runId}`, { fg: C[runTone(run.state)], bold: true, shrink: true }),
      t(run.framework, { fg: C.muted, shrink: true }),
      t(oneLine(run.flow, width), { fg: C.text, shrink: true, truncate: true }),
      run.state === 'running' ? chip(`cancel-${run.runId}`, '× cancel', false, 'bad', () => onCancel(run.runId)) : null,
    ),
    run.error
      ? t(`  ${oneLine(run.error, width + 20)}`, { fg: C.bad, truncate: true })
      : run.summary
        ? t(`  ${oneLine(run.summary, width + 20)}`, { fg: C.muted, dim: true, truncate: true })
        : null,
    run.finishedAt !== undefined
      ? t(`  ${clock(run.startedAt)}–${clock(run.finishedAt)} · exit ${run.exitCode ?? '—'}${run.screenshots.length > 0 ? ` · ${run.screenshots.length} shot(s)` : ''}`, { fg: C.muted, dim: true, truncate: true })
      : null,
    run.screenshots.length > 0
      ? t(`  shots: ${run.screenshots.slice(0, 2).map((shot) => cut(shot, compact ? 24 : 50)).join(', ')}${run.screenshots.length > 2 ? ` +${run.screenshots.length - 2}` : ''}`, { fg: C.accent, truncate: true })
      : null,
  );
  return panel(
    'E2E',
    `${runs.length} runs${selectedRun ? ` · #${selectedRun.runId} ${selectedRun.state}` : ''}`,
    createElement(
      'box',
      { flexDirection: 'column', flexGrow: 1, flexBasis: 0, minHeight: 0, overflow: 'hidden' },
      createElement(
        'box',
        { flexDirection: 'row', gap: 1, flexShrink: 0 },
        chip('maestro', `${framework === 'maestro' ? '▸ ' : ''}m Maestro${maestro?.available && maestro.version ? ` ${oneLine(maestro.version, 10)}` : ''}`, framework === 'maestro', maestro?.available === false ? 'muted' : 'accent', () => onFramework('maestro')),
        chip('maestro-runner', `${framework === 'maestro-runner' ? '▸ ' : ''}r Runner${runner?.available && runner.version ? ` ${oneLine(runner.version, 10)}` : ''}`, framework === 'maestro-runner', runner?.available === false ? 'muted' : 'accent', () => onFramework('maestro-runner')),
        chip('detox', `${framework === 'detox' ? '▸ ' : ''}t Detox${detox?.available && detox.version ? ` ${oneLine(detox.version, 10)}` : ''}`, framework === 'detox', detox?.available === false ? 'muted' : 'accent', () => onFramework('detox')),
      ),
      frameworks === undefined
        ? t('Checking frameworks…', { fg: C.muted, dim: true })
        : !info?.available
          ? createElement(
            'box',
            { flexDirection: 'column', flexShrink: 0 },
            t(`  ⊘ ${oneLine(info?.reason ?? 'Framework unavailable', width + 20)}`, { fg: C.warn }),
            t(`  ${oneLine(info?.installHint ?? '', width + 20)}`, { fg: C.muted, dim: true, truncate: true }),
          )
          : null,
      createElement(
        'scrollbox',
        { flexGrow: 1, flexBasis: 0, minHeight: 0, overflow: 'hidden', scrollY: true, scrollbarOptions: { visible: false, showArrows: false } },
        t(`Flows · searched ${oneLine(searchedDirs.join(', ') || '—', width + 4)}`, { fg: C.muted, bold: true, truncate: true }),
        flows === undefined
          ? t('  Discovering flows…', { fg: C.muted, dim: true })
          : flows.length === 0
            ? t(`  No ${framework} flows found — add a file under ${searchedDirs[0] ?? 'e2e/'}.`, { fg: C.muted, dim: true, truncate: true })
            : flows.map(flowRow),
        t('Run', { fg: C.muted, bold: true }),
        t(`  flow: ${oneLine(flow?.name ?? '—', width + 20)}`, { fg: C.text, truncate: true }),
        t(`  device: ${device ? cut(device.name, width) : '—'} · platform: ${platform}`, { fg: C.text, truncate: true }),
        t(`  config: ${framework === 'detox' ? cut(configuration, width) : 'n/a (Maestro)'}`, { fg: C.muted, truncate: true }),
        createElement(
          'box',
          { flexDirection: 'row', gap: 1, flexShrink: 0 },
          chip('ios', 'iOS', platform === 'ios', 'accent', () => onPlatform('ios')),
          chip('android', 'Android', platform === 'android', 'accent', () => onPlatform('android')),
          nextDevice ? chip('device', `d ${cut(nextDevice.name, 12)}`, false, 'muted', () => onDevice(nextDevice.id)) : null,
          framework === 'detox' ? chip('config', 'c config', false, 'muted', onConfigure) : null,
          chip('run', info?.available === false ? '⊘ unavailable' : '↵ run', false, info?.available === false ? 'muted' : 'good', onRun),
        ),
        t('Runs', { fg: C.muted, bold: true }),
        runs.length === 0
          ? t('  No runs yet. Select a flow and press Enter.', { fg: C.muted, dim: true, truncate: true })
          : [...runs].sort((a, b) => b.startedAt - a.startedAt).map(runRow),
      ),
    ),
  );
}

function EnvironmentScreen({ health }: { health: HealthCheck[] | undefined }): ReactNode {
  const ok = health?.filter((check) => check.ok).length ?? 0;
  return panel(
    'Environment',
    health ? `${ok}/${health.length} ok` : 'checking…',
    createElement(
      'scrollbox',
      { flexGrow: 1, flexBasis: 0, minHeight: 0, overflow: 'hidden', scrollY: true, focused: true, scrollbarOptions: { visible: false, showArrows: false } },
      health === undefined
        ? t('Checking environment…', { fg: C.muted, dim: true })
        : health.map((check) => createElement(
          'box',
          { key: check.name, flexDirection: 'row', gap: 1, height: 1, flexShrink: 0 },
          t(check.ok ? '✓' : '✗', { fg: check.ok ? C.good : C.bad }),
          t(cut(check.name, 16), { fg: check.ok ? C.text : C.bad }),
          t(cut(check.detail, 96), { fg: C.muted, grow: true, truncate: true }),
        )),
    ),
  );
}

function SideMenu({ active, filter, counts, onScreen, onFilter }: {
  active: ScreenId;
  filter: DeviceFilter;
  counts: Record<Platform, number>;
  onScreen: (id: ScreenId) => void;
  onFilter: (filter: DeviceFilter) => void;
}): ReactNode {
  const entry = (screen: ScreenId, label: string, key: string): ReactNode => {
    const isActive = active === screen;
    return createElement(
      'box',
      {
        key: screen,
        height: 1,
        flexDirection: 'row',
        gap: 1,
        paddingLeft: 1,
        flexShrink: 0,
        backgroundColor: isActive ? C.selected : undefined,
        onMouseUp: () => onScreen(screen),
      },
      t(isActive ? '▸' : ' ', { fg: isActive ? C.accent : C.muted }),
      t(key, { fg: isActive ? C.accent : C.muted }),
      t(label, { fg: isActive ? C.text : C.muted, bold: isActive, truncate: true }),
    );
  };
  const subEntry = (platform: Platform, label: string): ReactNode => {
    const isActive = active === 'devices' && filter === platform;
    return createElement(
      'box',
      {
        key: platform,
        height: 1,
        flexDirection: 'row',
        gap: 1,
        paddingLeft: 4,
        flexShrink: 0,
        backgroundColor: isActive ? C.selected : undefined,
        onMouseUp: () => { onFilter(platform); onScreen('devices'); },
      },
      t(isActive ? '›' : '·', { fg: isActive ? C.accent : C.muted }),
      t(`${label} ${counts[platform]}`, { fg: isActive ? C.accent : C.muted, truncate: true }),
    );
  };
  return createElement(
    'box',
    {
      width: 18,
      flexShrink: 0,
      paddingY: 1,
      flexDirection: 'column',
      overflow: 'hidden',
    },
    entry('devices', 'Devices', '1'),
    subEntry('ios', 'iOS'),
    subEntry('android', 'Android'),
    entry('logs', 'Logs', '2'),
    entry('metro', 'Metro', '3'),
    entry('environment', 'Environment', '4'),
    entry('broadcast', 'Broadcast', '5'),
    entry('storage', 'Storage', '6'),
    entry('perf', 'Perf', '7'),
    entry('tweaks', 'Tweaks', '8'),
    entry('e2e', 'E2E', '9'),
    entry('plugins', 'Plugins', '0'),
  );
}

function Header({ project }: { project: ProjectInfo | undefined }): ReactNode {
  return createElement(
    'box',
    {
      flexShrink: 0,
      height: 3,
      backgroundColor: C.surface,
      paddingX: 2,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
    },
    createElement(
      'box',
      { flexDirection: 'column', flexShrink: 0 },
      t('◆ rnctl', { fg: C.accent, bold: true }),
      t('react native mission control', { fg: C.muted }),
    ),
    createElement(
      'box',
      { flexDirection: 'row', gap: 2, flexShrink: 0 },
      t(project?.name ?? '…', { fg: C.muted, dim: true, truncate: true }),
      t('● daemon', { fg: C.good }),
    ),
  );
}

/** The dashboard loads underneath the splash, and ignores keys until it is gone. */
function Shell({ client }: { client: RpcClient }) {
  const [splash, setSplash] = useState(() => splashEnabled(process.env, process.stdout.columns, process.stdout.rows));
  const [done] = useState(() => () => setSplash(false));
  return createElement(
    'box',
    { width: '100%', height: '100%' },
    createElement(Dashboard, { client, inputBlocked: splash }),
    splash ? createElement(Splash, { background: C.root, onDone: done }) : null,
  );
}

function Dashboard({ client, inputBlocked }: { client: RpcClient; inputBlocked: boolean }) {
  const renderer = useRenderer();
  const mounted = useRef(true);
  const devicesScroll = useRef<ScrollBoxRenderable | null>(null);
  const scriptsScroll = useRef<ScrollBoxRenderable | null>(null);
  const healthRequested = useRef(false);
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [showUnused, setShowUnused] = useState(false);
  const listingDevices = useRef(false);
  const listingApps = useRef(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [filter, setFilter] = useState<DeviceFilter>('all');
  const [entries, setEntries] = useState<LogEntry[]>([]);
  const [metro, setMetro] = useState<{ status: MetroStatus; pid?: number }>({ status: 'unknown' });
  const [notice, setNotice] = useState<Notice>({ text: 'ready', tone: 'muted' });
  const [health, setHealth] = useState<HealthCheck[] | undefined>(undefined);
  const [project, setProject] = useState<ProjectInfo | undefined>(undefined);
  const [active, setActive] = useState<ScreenId>('devices');
  const [prompt, setPrompt] = useState<PromptKind | null>(null);
  const [promptValue, setPromptValue] = useState('');
  const [createPlatform, setCreatePlatform] = useState<Platform | null>(null);
  const [selectedScript, setSelectedScript] = useState<string | null>(null);
  const [sources, setSources] = useState<LogSource[]>([]);
  const [sessions, setSessions] = useState<LogSession[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [selectedSourceIndex, setSelectedSourceIndex] = useState(0);
  const [logFilter, setLogFilter] = useState('');
  const [scriptScrollTop, setScriptScrollTop] = useState(0);
  const [broadcastSummary, setBroadcastSummary] = useState<BroadcastSummary | null>(null);
  const [darkEnabled, setDarkEnabled] = useState(false);
  const [networkStatus, setNetworkStatus] = useState<NetworkStatus | null>(null);
  const [networkEntries, setNetworkEntries] = useState<NetworkEntry[]>([]);
  const [storageApps, setStorageApps] = useState<StorageApp[] | undefined>(undefined);
  const [storageStep, setStorageStep] = useState(0);
  const [selectedRequestId, setSelectedRequestId] = useState<string | null>(null);
  const [requestBody, setRequestBody] = useState<{ id: string; text: string } | null>(null);
  const [storageApp, setStorageApp] = useState<string | null>(null);
  const [storageSources, setStorageSources] = useState<StorageSourceInfo[] | undefined>(undefined);
  const [storageSource, setStorageSource] = useState<string | null>(null);
  const [storageEntries, setStorageEntries] = useState<StorageEntry[]>([]);
  const [storageEntryKey, setStorageEntryKey] = useState<string | null>(null);
  // Bumped on every app or source change, so a late reply from the previous device is dropped.
  const storageSelection = useRef(0);
  const [confirmWrite, setConfirmWrite] = useState(false);
  const [perfCrashes, setPerfCrashes] = useState<PerfCrash[] | undefined>(undefined);
  const [selectedCrashId, setSelectedCrashId] = useState<string | null>(null);
  const [symbolicated, setSymbolicated] = useState<string | null>(null);
  const [perfSourcemap, setPerfSourcemap] = useState('');
  const [fpsApp, setFpsApp] = useState<string | null>(null);
  const [fpsStarted, setFpsStarted] = useState(false);
  const [fpsSamples, setFpsSamples] = useState<FpsSample[]>([]);
  const [tweakDevices, setTweakDevices] = useState<TweakDevice[] | undefined>(undefined);
  const [tweakSelectedId, setTweakSelectedId] = useState<string | null>(null);
  const [tweakHistory, setTweakHistory] = useState<TweakHistoryItem[]>([]);
  const [tweakEvent, setTweakEvent] = useState<string | null>(null);
  const [lastTweakAction, setLastTweakAction] = useState<TweakAction | null>(null);
  const [e2eFrameworks, setE2eFrameworks] = useState<E2eFramework[] | undefined>(undefined);
  const [e2eFramework, setE2eFramework] = useState<'maestro' | 'maestro-runner' | 'detox'>('maestro');
  const [e2eFlows, setE2eFlows] = useState<E2eFlow[] | undefined>(undefined);
  const [e2eSearchedDirs, setE2eSearchedDirs] = useState<string[]>([]);
  const [e2eFlowId, setE2eFlowId] = useState<string | null>(null);
  const [e2eDeviceId, setE2eDeviceId] = useState<string | null>(null);
  const [e2ePlatform, setE2ePlatform] = useState<Platform>('ios');
  const [e2eConfiguration, setE2eConfiguration] = useState('ios.sim.debug');
  const [e2eRuns, setE2eRuns] = useState<E2eRun[]>([]);
  const [e2eSelectedRunId, setE2eSelectedRunId] = useState<string | null>(null);
  const [pushBundleId, setPushBundleId] = useState('');
  const columns = renderer.width || 80;
  const tweakSelected = tweakDevices?.find((device) => device.id === tweakSelectedId);
  const bootedDevices = devices.filter((device) => device.state === 'booted');

  const refreshTweakDevices = (): void => {
    void client.call<{ devices: TweakDevice[] }>('tweaks.devices', {})
      .then((result) => { if (mounted.current) setTweakDevices(result.devices); })
      .catch((reason: unknown) => {
        if (mounted.current) setNotice({ text: `tweaks.devices: ${reasonText(reason)}`, tone: 'bad' });
      });
  };

  const pushTweakResult = (label: string, result: TweakResult): void => {
    setTweakHistory((current) => [...current.slice(-3), { label, result }]);
  };

  const invokeTweak = (method: string, params: unknown, label: string, target: TweakDevice): void => {
    void client.call<TweakResult | { results: TweakResult[]; ok: boolean }>(method, params)
      .then((result) => {
        if (!mounted.current) return;
        if ('results' in result) {
          const passed = result.results.filter((item) => item.ok).length;
          const failed = result.results.find((item) => !item.ok);
          const message = `${passed}/${result.results.length} reset${failed ? ` · ${failed.message}` : ''}`;
          pushTweakResult(label, { id: target.id, platform: target.platform, ok: result.ok, message, status: result.ok ? 'applied' : 'error' });
          setNotice({ text: `${label}: ${message}`, tone: result.ok ? 'good' : 'bad' });
        } else {
          const normalized: TweakResult = {
            ...result,
            message: result.message || (result.ok ? 'done' : 'failed'),
            status: result.status ?? (result.ok ? 'applied' : 'error'),
          };
          pushTweakResult(label, normalized);
          const tone: Tone = normalized.status === 'applied' ? 'good' : normalized.status === 'unavailable' ? 'warn' : 'bad';
          setNotice({ text: `${label}: ${normalized.message}`, tone });
        }
        refreshTweakDevices();
      })
      .catch((reason: unknown) => {
        if (!mounted.current) return;
        pushTweakResult(label, { id: target.id, platform: target.platform, ok: false, message: reasonText(reason), status: 'error' });
        setNotice({ text: `${method}: ${reasonText(reason)}`, tone: 'bad' });
      });
  };

  const runTweakAction = (action: TweakAction): void => {
    setLastTweakAction(action);
    const target = tweakSelected;
    if (!target) { setNotice({ text: 'Select a target first', tone: 'warn' }); return; }
    const label = TWEAK_ACTIONS.find((item) => item.id === action)?.label ?? action;
    const reason = tweakUnavailable(action, target);
    if (reason) {
      pushTweakResult(label, { id: target.id, platform: target.platform, ok: false, message: reason, status: 'unavailable' });
      setNotice({ text: `${label}: ${reason}`, tone: 'warn' });
      return;
    }
    const params = { id: target.id, platform: target.platform };
    switch (action) {
      case 'location': startPrompt('tweakLocation'); return;
      case 'battery': startPrompt('tweakBattery'); return;
      case 'network': startPrompt('tweakNetwork'); return;
      case 'push':
        startPrompt('tweakPushBundle');
        void client.call<{ appIds?: Partial<Record<Platform, string>> }>('project.info', {})
          .then((info) => { if (mounted.current) setPromptValue((current) => current || (info.appIds?.ios ?? '')); })
          .catch(() => { /* type it by hand */ });
        return;
      case 'airplaneOn': invokeTweak('tweaks.airplane.set', { ...params, enabled: true }, label, target); return;
      case 'airplaneOff': invokeTweak('tweaks.airplane.set', { ...params, enabled: false }, label, target); return;
      case 'dark': invokeTweak('tweaks.appearance.set', { ...params, mode: 'dark' }, label, target); return;
      case 'light': invokeTweak('tweaks.appearance.set', { ...params, mode: 'light' }, label, target); return;
      case 'statusBar': invokeTweak('tweaks.statusBar.set', { ...params, preset: 'clean' }, label, target); return;
      case 'reset': invokeTweak('tweaks.reset', { ...params, what: 'all' }, label, target); return;
    }
  };

  const refreshE2eFrameworks = (): void => {
    void client.call<{ frameworks: E2eFramework[] }>('e2e.frameworks', { cwd: process.cwd() })
      .then((result) => { if (mounted.current) setE2eFrameworks(result.frameworks); })
      .catch((reason: unknown) => {
        if (mounted.current) setNotice({ text: `e2e.frameworks: ${reasonText(reason)}`, tone: 'bad' });
      });
  };

  const refreshE2eFlows = (framework: 'maestro' | 'maestro-runner' | 'detox'): void => {
    void client.call<{ flows: E2eFlow[]; searchedDirs: string[] }>('e2e.flows', { framework, cwd: process.cwd() })
      .then((result) => {
        if (!mounted.current) return;
        setE2eFlows(result.flows);
        setE2eSearchedDirs(result.searchedDirs);
      })
      .catch((reason: unknown) => {
        if (mounted.current) setNotice({ text: `e2e.flows: ${reasonText(reason)}`, tone: 'bad' });
      });
  };

  const refreshE2eStatus = (): void => {
    void client.call<{ runs: E2eRun[] }>('e2e.status', {})
      .then((result) => { if (mounted.current) setE2eRuns(result.runs); })
      .catch((reason: unknown) => {
        if (mounted.current) setNotice({ text: `e2e.status: ${reasonText(reason)}`, tone: 'bad' });
      });
  };

  const chooseE2ePlatform = (platform: Platform): void => {
    setE2ePlatform(platform);
    setE2eConfiguration((current) => current === 'ios.sim.debug' || current === 'android.emu.debug'
      ? (platform === 'ios' ? 'ios.sim.debug' : 'android.emu.debug')
      : current);
  };

  const upsertE2eRun = (run: E2eRun): void => {
    setE2eRuns((current) => {
      const index = current.findIndex((item) => item.runId === run.runId);
      return index < 0 ? [run, ...current] : current.map((item, i) => (i === index ? run : item));
    });
  };

  const startE2eRun = (): void => {
    const flow = e2eFlows?.find((item) => item.id === e2eFlowId) ?? e2eFlows?.[0];
    const device = bootedDevices.find((item) => item.id === e2eDeviceId && item.platform === e2ePlatform)
      ?? bootedDevices.find((item) => item.platform === e2ePlatform);
    if (!flow) { setNotice({ text: `No ${e2eFramework} flow selected`, tone: 'warn' }); return; }
    if (!device) { setNotice({ text: `No booted ${e2ePlatform} device`, tone: 'warn' }); return; }
    const info = e2eFrameworks?.find((item) => item.id === e2eFramework);
    if (info && !info.available) {
      setNotice({ text: `${e2eFramework}: ${info.reason ?? 'unavailable'} ${info.installHint ?? ''}`.trim(), tone: 'warn' });
      return;
    }
    const params: Record<string, string> = { framework: e2eFramework, flow: flow.id, device: device.id, platform: device.platform };
    if (e2eFramework === 'detox') params.configuration = e2eConfiguration;
    void client.call<{ runId: string; started: boolean; processId?: string; reason?: string }>('e2e.run', params)
      .then((result) => {
        if (!mounted.current) return;
        setNotice({
          text: result.started ? `Started #${result.runId} · ${flow.name} on ${device.name}` : (result.reason ?? 'Run did not start'),
          tone: result.started ? 'good' : 'bad',
        });
        if (result.started) setE2eSelectedRunId(result.runId);
        refreshE2eStatus();
      })
      .catch((reason: unknown) => {
        if (mounted.current) setNotice({ text: `e2e.run: ${reasonText(reason)}`, tone: 'bad' });
      });
  };

  const cancelE2eRun = (runId: string): void => {
    void client.call<{ cancelled: boolean }>('e2e.cancel', { runId })
      .then((result) => {
        if (!mounted.current) return;
        setNotice({ text: result.cancelled ? `Cancelled #${runId}` : `Could not cancel #${runId}`, tone: result.cancelled ? 'warn' : 'bad' });
        refreshE2eStatus();
      })
      .catch((reason: unknown) => {
        if (mounted.current) setNotice({ text: `e2e.cancel: ${reasonText(reason)}`, tone: 'bad' });
      });
  };

  const refreshSources = (): void => {
    void client.call<{ sources: LogSource[] }>('logs.sources')
      .then((result) => {
        if (!mounted.current) return;
        setSources(result.sources);
        setSelectedSourceIndex((current) => Math.min(current, Math.max(0, result.sources.length - 1)));
      })
      .catch((reason: unknown) => {
        if (mounted.current) setNotice({ text: `logs.sources: ${reasonText(reason)}`, tone: 'bad' });
      });
  };

  const refreshNetworkStatus = (): void => {
    void client.call<NetworkStatus>('network.status', {})
      .then((result) => { if (mounted.current) setNetworkStatus(result); })
      .catch((reason: unknown) => {
        if (mounted.current) setNotice({ text: `network.status: ${reasonText(reason)}`, tone: 'bad' });
      });
  };

  const refreshCrashes = (): void => {
    // adb logcat -d blocks when no Android device is attached; stay on the local .ips path then.
    const androidBooted = devices.some((device) => device.platform === 'android' && device.state === 'booted');
    let settled = false;
    const timer = setTimeout(() => {
      if (settled || !mounted.current) return;
      settled = true;
      setPerfCrashes([]);
      setNotice({ text: 'Crash buffer unavailable (timed out)', tone: 'muted' });
    }, 2500);
    const finish = (): void => { settled = true; clearTimeout(timer); };
    void client.call<{ crashes: PerfCrash[] }>('perf.crashes', { limit: 50, platform: androidBooted ? undefined : 'ios' })
      .then((result) => {
        if (!mounted.current || settled) return;
        finish();
        setPerfCrashes(result.crashes);
        if (result.crashes.length === 0) setNotice({ text: 'No crash reports found on this device', tone: 'muted' });
      })
      .catch((reason: unknown) => {
        if (!mounted.current || settled) return;
        finish();
        setNotice({ text: `perf.crashes: ${reasonText(reason)}`, tone: 'bad' });
      });
  };

  const loadFpsSamples = (): void => {
    void client.call<{ samples: FpsSample[] }>('perf.fpsSamples', { limit: MAX_LOGS })
      .then((result) => { if (mounted.current) setFpsSamples(result.samples); })
      .catch((reason: unknown) => {
        if (mounted.current) setNotice({ text: `perf.fpsSamples: ${reasonText(reason)}`, tone: 'bad' });
      });
  };

  const showCrashDetail = (crash: PerfCrash): void => {
    setSelectedCrashId(crash.id);
    const detail = crash.frames[0] ?? crash.excerpt.split('\n')[0] ?? 'no detail';
    setNotice({ text: `${crash.platform}/${crash.kind} ${crash.app}: ${cut(detail, 90)}`, tone: 'warn' });
  };

  const startFps = (app?: string): void => {
    void client.call<{ started: boolean; id?: string; reason?: string }>('perf.fpsStart', app ? { app } : {})
      .then((result) => {
        if (!mounted.current) return;
        if (!result.started) {
          if (!app) startPrompt('perfApp');
          setNotice({ text: result.reason ?? 'FPS sampling could not start', tone: 'bad' });
          return;
        }
        const sampled = result.id ?? app ?? null;
        setFpsApp(sampled);
        setFpsStarted(true);
        setNotice({ text: result.reason ?? `Sampling ${sampled}`, tone: 'good' });
      })
      .catch((reason: unknown) => {
        if (mounted.current) setNotice({ text: `perf.fpsStart: ${reasonText(reason)}`, tone: 'bad' });
      });
  };

  const toggleFps = (): void => {
    if (fpsStarted) {
      void client.call<{ stopped: boolean }>('perf.fpsStop', {})
        .then((result) => {
          if (!mounted.current) return;
          setFpsStarted(false);
          setNotice({ text: result.stopped ? 'FPS sampling stopped' : 'FPS sampling was not running', tone: result.stopped ? 'good' : 'warn' });
        })
        .catch((reason: unknown) => {
          if (mounted.current) setNotice({ text: `perf.fpsStop: ${reasonText(reason)}`, tone: 'bad' });
        });
      return;
    }
    const crash = perfCrashes?.find((item) => item.id === selectedCrashId);
    if (crash?.platform === 'ios') { setNotice({ text: 'FPS sampling is Android only', tone: 'warn' }); return; }
    startFps(fpsApp ?? undefined);
  };

  const refreshStorageApps = (): void => {
    if (listingApps.current) return;
    listingApps.current = true;
    void client.call<{ apps: StorageApp[] }>('storage.apps', {})
      .then((result) => {
        if (!mounted.current) return;
        setStorageApps((current) => keepIfSame(current, result.apps));
        // Something is always highlighted, so Enter works without an arrow press first.
        setStorageApp((current) => current ?? (result.apps[0] ? appKey(result.apps[0]) : null));
      })
      .catch((reason: unknown) => {
        if (mounted.current) setNotice({ text: `storage.apps: ${reasonText(reason)}`, tone: 'bad' });
      })
      .finally(() => { listingApps.current = false; });
  };

  const openStorageApp = (app: StorageApp): void => {
    const ticket = ++storageSelection.current;
    setStorageStep(1);
    setStorageApp(appKey(app));
    setStorageSources(undefined);
    setStorageSource(null);
    setStorageEntries([]);
    setStorageEntryKey(null);
    void client.call<{ sources: StorageSourceInfo[] }>('storage.sources', { app: app.id, platform: app.platform, device: app.device })
      .then((result) => {
        if (!mounted.current || ticket !== storageSelection.current) return;
        setStorageSources(result.sources);
        setStorageSource(result.sources[0]?.id ?? null);
      })
      .catch((reason: unknown) => {
        if (mounted.current && ticket === storageSelection.current) setNotice({ text: `storage.sources: ${reasonText(reason)}`, tone: 'bad' });
      });
  };

  const openStorageSource = (source: StorageSourceInfo): void => {
    if (!source.available) {
      setNotice({ text: source.reason ?? 'Storage source is unavailable', tone: 'warn' });
      return;
    }
    const app = storageApps?.find((candidate) => appKey(candidate) === storageApp);
    if (!app) return;
    const ticket = ++storageSelection.current;
    setStorageStep(2);
    setStorageSource(source.id);
    setStorageEntries([]);
    setStorageEntryKey(null);
    void client.call<{ available: boolean; reason?: string; entries: StorageEntry[] }>('storage.read', {
      app: app.id,
      platform: app.platform,
      device: app.device,
      source: source.id,
      kind: source.kind,
      limit: MAX_LOGS,
    })
      .then((result) => {
        if (!mounted.current || ticket !== storageSelection.current) return;
        if (!result.available) {
          setNotice({ text: result.reason ?? 'Storage read is unavailable', tone: 'warn' });
          return;
        }
        setStorageEntries(result.entries);
        setStorageEntryKey(result.entries[0]?.key ?? null);
      })
      .catch((reason: unknown) => {
        if (mounted.current && ticket === storageSelection.current) setNotice({ text: `storage.read: ${reasonText(reason)}`, tone: 'bad' });
      });
  };

  const startStorageEdit = (entry: StorageEntry): void => {
    setStorageEntryKey(entry.key);
    setPromptValue(entry.value);
    setConfirmWrite(false);
    setPrompt('storageEdit');
  };

  const cancelStorageEdit = (): void => {
    setPrompt(null);
    setConfirmWrite(false);
    setNotice({ text: 'Write cancelled', tone: 'muted' });
  };

  const submitStorageWrite = (): void => {
    const app = storageApps?.find((candidate) => appKey(candidate) === storageApp);
    const source = storageSources?.find((candidate) => candidate.id === storageSource);
    const key = storageEntryKey;
    if (!app || !source || !key) { cancelStorageEdit(); return; }
    const ticket = storageSelection.current;
    void client.call<{ written: boolean; key?: string; reason?: string }>('storage.write', {
      app: app.id,
      platform: app.platform,
      device: app.device,
      source: source.id,
      kind: source.kind,
      key,
      value: promptValue,
      confirm: true,
    })
      .then((result) => {
        if (!mounted.current) return;
        setPrompt(null);
        setConfirmWrite(false);
        setNotice({
          text: result.written ? `Wrote ${result.key ?? key}` : (result.reason ?? 'Write refused'),
          tone: result.written ? 'good' : 'bad',
        });
        if (!result.written) return;
        void client.call<{ available: boolean; entries: StorageEntry[] }>('storage.read', {
          app: app.id,
          platform: app.platform,
          device: app.device,
          source: source.id,
          kind: source.kind,
          limit: MAX_LOGS,
          terminate: false,
        })
          .then((r) => { if (mounted.current && ticket === storageSelection.current && r.available) setStorageEntries(r.entries); })
          .catch(() => { /* status already reported the write */ });
      })
      .catch((reason: unknown) => {
        if (!mounted.current) return;
        setPrompt(null);
        setConfirmWrite(false);
        setNotice({ text: `storage.write: ${reasonText(reason)}`, tone: 'bad' });
      });
  };

  const loadNetwork = (): void => {
    void client.call<{ entries: NetworkEntry[] }>('network.list', { limit: MAX_LOGS })
      .then((result) => { if (mounted.current) setNetworkEntries(result.entries); })
      .catch((reason: unknown) => {
        if (mounted.current) setNotice({ text: `network.list: ${reasonText(reason)}`, tone: 'bad' });
      });
  };

  const showNetworkBody = (entry: NetworkEntry): void => {
    void client.call<{ available: boolean; body?: string; base64Encoded?: boolean }>('network.body', { requestId: entry.requestId })
      .then((result) => {
        if (!mounted.current) return;
        let text = result.available && result.body ? result.body : 'No body captured';
        if (result.base64Encoded) text = `Binary body (${result.body?.length ?? 0} base64 characters)`;
        else { try { text = JSON.stringify(JSON.parse(text), null, 2); } catch { /* not JSON */ } }
        setRequestBody({ id: entry.id, text: text.slice(0, 2000) });
      })
      .catch((reason: unknown) => {
        if (mounted.current) setRequestBody({ id: entry.id, text: `network.body: ${reasonText(reason)}` });
      });
  };

  const attachNetwork = (): void => {
    void client.call<NetworkStatus>('network.status', {})
      .then((status) => {
        if (!mounted.current) return;
        setNetworkStatus(status);
        if (!status.available) {
          setNotice({ text: status.reason ?? 'Network inspector is unavailable', tone: 'warn' });
          return;
        }
        void client.call<{ attached: boolean; target?: string; message: string }>('network.attach', { takeover: true })
          .then((result) => {
            if (!mounted.current) return;
            setNotice({ text: result.message || (result.attached ? 'Network attached' : 'Network attach failed'), tone: result.attached ? 'good' : 'bad' });
            if (!result.attached) return;
            setSessions((current) => current.some((session) => session.sessionId === NETWORK_SESSION_ID)
              ? current
              : [...current, { sessionId: NETWORK_SESSION_ID, source: 'network', label: 'Network', entries: [] }]);
            setActiveSessionId(NETWORK_SESSION_ID);
            loadNetwork();
          })
          .catch((reason: unknown) => {
            if (mounted.current) setNotice({ text: `network.attach: ${reasonText(reason)}`, tone: 'bad' });
          });
      })
      .catch((reason: unknown) => {
        if (mounted.current) setNotice({ text: `network.status: ${reasonText(reason)}`, tone: 'bad' });
      });
  };

  const loadSession = (sessionId: string): void => {
    if (sessionId === NETWORK_SESSION_ID) { loadNetwork(); return; }
    void client.call<{ entries: LogEntry[] }>('logs.list', { sessionId, regex: logFilter || undefined, limit: MAX_LOGS })
      .then((result) => {
        if (mounted.current) setSessions((current) => current.map((session) =>
          session.sessionId === sessionId ? { ...session, entries: result.entries } : session));
      })
      .catch((reason: unknown) => {
        if (mounted.current) setNotice({ text: `logs.list: ${reasonText(reason)}`, tone: 'bad' });
      });
  };

  const attachSource = (source: Pick<LogSource, 'id' | 'label' | 'available' | 'reason'>, app?: string, replacing?: string): void => {
    if (source.id === 'network') { attachNetwork(); return; }
    if (!source.available) {
      setNotice({ text: source.reason ?? `${source.label} is unavailable`, tone: 'warn' });
      return;
    }
    void client.call<AttachResult>('logs.attach', { source: source.id, ...(app ? { app } : {}) })
      .then((result) => {
        if (!mounted.current) return;
        setNotice({ text: result.message || `${source.label}: ${result.started ? 'attached' : 'failed'}`, tone: result.started ? 'good' : 'bad' });
        if (!result.started || !result.sessionId) return;
        const tab: LogSession = {
          sessionId: result.sessionId,
          source: source.id,
          label: source.label,
          entries: [],
          app: result.app,
          defaultApp: result.defaultApp,
        };
        // A new filter takes over the old tab's place and releases its stream.
        if (replacing && replacing !== result.sessionId) void client.call('logs.detach', { sessionId: replacing }).catch(() => {});
        setSessions((current) => {
          const rest = current.filter((item) => item.sessionId !== replacing || item.sessionId === result.sessionId);
          if (rest.some((item) => item.sessionId === result.sessionId)) return rest;
          const at = current.findIndex((item) => item.sessionId === replacing);
          return at < 0 ? [...rest, tab] : [...rest.slice(0, at), tab, ...rest.slice(at)];
        });
        setActiveSessionId(result.sessionId);
        loadSession(result.sessionId);
      })
      .catch((reason: unknown) => {
        if (mounted.current) setNotice({ text: `logs.attach: ${reasonText(reason)}`, tone: 'bad' });
      });
  };

  /** Re-attaches the active native tab for another app; no app means the project's own. */
  const filterByApp = (app?: string): void => {
    const session = sessions.find((item) => item.sessionId === activeSessionId);
    if (!session || (session.source !== 'android' && session.source !== 'ios')) return;
    attachSource({ id: session.source, label: session.label, available: true }, app ?? session.defaultApp, session.sessionId);
  };
  const editApp = (): void => {
    const session = sessions.find((item) => item.sessionId === activeSessionId);
    if (!session || (session.source !== 'android' && session.source !== 'ios')) return;
    startPrompt('logApp');
    setPromptValue(session.app ?? '');
  };

  const closeTab = (sessionId: string): void => {
    if (sessionId === NETWORK_SESSION_ID) {
      void client.call<{ detached: boolean }>('network.detach', {})
        .then((result) => {
          if (!mounted.current) return;
          setNotice({ text: result.detached ? 'Network detached' : 'Network was not attached', tone: result.detached ? 'good' : 'warn' });
          setSessions((current) => current.filter((session) => session.sessionId !== NETWORK_SESSION_ID));
          setActiveSessionId((current) => current === NETWORK_SESSION_ID ? null : current);
          setNetworkStatus((current) => current ? { ...current, attached: false } : current);
        })
        .catch((reason: unknown) => {
          if (mounted.current) setNotice({ text: `network.detach: ${reasonText(reason)}`, tone: 'bad' });
        });
      return;
    }
    void client.call<{ detached: boolean }>('logs.detach', { sessionId })
      .then((result) => {
        if (!mounted.current) return;
        setNotice({ text: result.detached ? `Detached ${sessionId}` : `Could not detach ${sessionId}`, tone: result.detached ? 'good' : 'bad' });
        if (!result.detached) return;
        setSessions((current) => current.filter((session) => session.sessionId !== sessionId));
        setActiveSessionId((current) => current === sessionId ? null : current);
      })
      .catch((reason: unknown) => {
        if (mounted.current) setNotice({ text: `logs.detach: ${reasonText(reason)}`, tone: 'bad' });
      });
  };

  const exportLogs = (): void => {
    const network = activeSessionId === NETWORK_SESSION_ID;
    const method = network ? 'network.export' : 'logs.export';
    const params = network ? {} : {
      ...(activeSessionId ? { sessionId: activeSessionId } : {}),
      ...(logFilter ? { regex: logFilter } : {}),
    };
    void client.call<{ saved: boolean; message: string }>(method, params)
      .then((result) => {
        if (mounted.current) setNotice({ text: result.message, tone: result.saved ? 'good' : 'muted' });
      })
      .catch((reason: unknown) => {
        if (mounted.current) setNotice({ text: `${method}: ${reasonText(reason)}`, tone: 'bad' });
      });
  };

  const clearLogs = (): void => {
    if (activeSessionId === NETWORK_SESSION_ID) {
      void client.call<{ cleared: boolean }>('network.clear', {})
        .then((result) => {
          if (!mounted.current) return;
          setNotice({ text: result.cleared ? 'Network requests cleared' : 'Clear failed', tone: result.cleared ? 'good' : 'bad' });
          if (result.cleared) setNetworkEntries([]);
        })
        .catch((reason: unknown) => {
          if (mounted.current) setNotice({ text: `network.clear: ${reasonText(reason)}`, tone: 'bad' });
        });
      return;
    }
    void client.call<{ cleared: true }>('logs.clear', {})
      .then((result) => {
        if (!mounted.current) return;
        setNotice({ text: result.cleared ? 'Logs cleared' : 'Clear failed', tone: result.cleared ? 'good' : 'bad' });
        setEntries([]);
        setSessions((current) => current.map((session) => ({ ...session, entries: [] })));
      })
      .catch((reason: unknown) => {
        if (mounted.current) setNotice({ text: `logs.clear: ${reasonText(reason)}`, tone: 'bad' });
      });
  };

  const runBroadcast = (method: 'broadcast.reload' | 'broadcast.shake' | 'broadcast.deepLink' | 'broadcast.darkMode', params: unknown, label: string): void => {
    void client.call<BroadcastResult>(method, params)
      .then((result) => {
        if (!mounted.current) return;
        setBroadcastSummary({ label, sent: result.sent, results: result.results });
        const failed = result.results.filter((item) => !item.ok);
        setNotice({
          text: failed.length > 0
            ? `${label}: ${failed.length} failed · ${failed[0]?.message ?? ''}`
            : `${label}: sent to ${result.sent} targets`,
          tone: failed.length > 0 ? 'bad' : 'good',
        });
      })
      .catch((reason: unknown) => {
        if (mounted.current) setNotice({ text: `${method}: ${reasonText(reason)}`, tone: 'bad' });
      });
  };

  const runScript = (name: string): void => {
    void client.call<{ started: boolean; pid?: number; message: string }>('project.runScript', { name, cwd: process.cwd() })
      .then((result) => {
        if (mounted.current) setNotice({ text: result.message || name, tone: result.started ? 'good' : 'bad' });
      })
      .catch((reason: unknown) => {
        if (mounted.current) setNotice({ text: `project.runScript: ${reasonText(reason)}`, tone: 'bad' });
      });
  };

  const refreshDevices = (): void => {
    if (listingDevices.current) return;
    listingDevices.current = true;
    void client.call<{ devices: DeviceInfo[] }>('devices.list')
      .then((result) => {
        if (mounted.current) setDevices((current) => keepIfSame(current, result.devices));
      })
      .catch((reason: unknown) => {
        if (mounted.current) setNotice({ text: `devices.list: ${reasonText(reason)}`, tone: 'bad' });
      })
      .finally(() => { listingDevices.current = false; });
  };

  /** Device RPCs return { ok, message }; never infer success from a resolved promise. */
  const invokeDevice = (method: string, params: unknown): void => {
    void client.call<ActionResult>(method, params)
      .then((result) => {
        if (!mounted.current) return;
        setNotice({ text: result.message || (result.ok ? 'done' : 'failed'), tone: result.ok ? 'good' : 'bad' });
        if (result.ok && DEVICE_REFRESH_METHODS.has(method)) refreshDevices();
      })
      .catch((reason: unknown) => {
        if (mounted.current) setNotice({ text: `${method}: ${reasonText(reason)}`, tone: 'bad' });
      });
  };

  /** Metro RPCs report refusal in the result, so a resolved call is not yet a success. */
  const invoke = (method: string, params: unknown, message: string, onDone?: () => void): void => {
    void client.call<{ sent?: boolean; started?: boolean; stopped?: boolean; message?: string } | undefined>(method, params)
      .then((result) => {
        if (!mounted.current) return;
        const ok = (result?.sent ?? result?.started ?? result?.stopped) !== false;
        setNotice({ text: result?.message || message, tone: ok ? 'good' : 'bad' });
        if (ok) onDone?.();
      })
      .catch((reason: unknown) => {
        if (mounted.current) setNotice({ text: `${method}: ${reasonText(reason)}`, tone: 'bad' });
      });
  };

  /** Build/restart RPCs return {started, message}; report their own message, never assume success. */
  const invokeBuild = (method: 'metro.runIos' | 'metro.runAndroid' | 'metro.restart', params: unknown, fallback: string, onDone?: () => void): void => {
    void client.call<MetroRunResult>(method, params)
      .then((result) => {
        if (!mounted.current) return;
        setNotice({ text: result.message || fallback, tone: result.started ? 'good' : 'bad' });
        if (result.started) onDone?.();
      })
      .catch((reason: unknown) => {
        if (mounted.current) setNotice({ text: `${method}: ${reasonText(reason)}`, tone: 'bad' });
      });
  };

  const runBuild = (platform: Platform): void => {
    if (!selectedDevice) { setNotice({ text: 'Select a device first', tone: 'warn' }); return; }
    if (platform === 'ios' && process.platform !== 'darwin') { setNotice({ text: 'iOS build requires macOS', tone: 'warn' }); return; }
    invokeBuild(platform === 'ios' ? 'metro.runIos' : 'metro.runAndroid', { device: selectedDevice.id, cwd: process.cwd() },
      `${platform === 'ios' ? 'run-ios' : 'run-android'} started`);
  };

  useEffect(() => {
    let live = true;
    mounted.current = true;
    const fail = (method: string, reason: unknown): void => {
      if (live) setNotice({ text: `${method}: ${reasonText(reason)}`, tone: 'bad' });
    };

    refreshDevices();
    void client.call<{ running: boolean }>('metro.status')
      .then((result) => { if (live) setMetro({ status: result.running ? 'running' : 'stopped' }); })
      .catch((reason: unknown) => fail('metro.status', reason));
    void client.call<{ entries: LogEntry[] }>('logs.list', { limit: 100 })
      .then((result) => { if (live) setEntries(result.entries); })
      .catch((reason: unknown) => fail('logs.list', reason));
    // Project detection lives in @rnctl/plugin-doctor; the TUI only displays the result.
    void client.call<ProjectInfo>('project.info', { cwd: process.cwd() })
      .then((result) => { if (live) setProject(result); })
      .catch((reason: unknown) => fail('project.info', reason));

    const offs = [
      client.on<LogEntry>('log:entry', (entry) => {
        if (!live) return;
        setEntries((current) => [...current.slice(-(MAX_LOGS - 1)), entry]);
        setSessions((current) => current.map((session) => {
          const matches = ((entry.source === 'metro' || entry.source === 'console') && session.source === entry.source)
            || entry.source === `logcat:${session.sessionId}`
            || entry.source === `simlog:${session.sessionId}`;
          return matches ? { ...session, entries: [...session.entries.slice(-(MAX_LOGS - 1)), entry] } : session;
        }));
      }),
      client.on<NetworkEntry>('network:request', (entry) => {
        if (live) setNetworkEntries((current) => [...current.slice(-(MAX_LOGS - 1)), entry]);
      }),
      client.on<FpsSample>('perf:fps-sample', (sample) => {
        if (live) setFpsSamples((current) => [...current.slice(-(MAX_LOGS - 1)), sample]);
      }),
      client.on('device:list-updated', refreshDevices),
      client.on('device:booted', refreshDevices),
      client.on('device:shutdown', refreshDevices),
      client.on<{ platform: string; ok: boolean }>('metro:build-finished', (event) => {
        if (live) setNotice({ text: `${event.platform} build ${event.ok ? 'succeeded' : 'failed — see Logs'}`, tone: event.ok ? 'good' : 'bad' });
      }),
      client.on<ProcessExit>('process:exit', (event) => {
        if (live && event.id === 'metro') setMetro({ status: 'stopped' });
      }),
      client.on('metro:ready', () => { if (live) setMetro({ status: 'running' }); }),
      client.on('metro:stopped', () => { if (live) setMetro({ status: 'stopped' }); }),
      client.on<TweakResult & { kind?: string }>('tweak:applied', (event) => {
        if (live) setTweakEvent(`${event.kind ?? 'tweak'} → ${event.id}`);
      }),
      client.on<{ id: string; kind: string }>('tweak:reset', (event) => {
        if (live) setTweakEvent(`reset ${event.kind}`);
      }),
      client.on<{ runId: string; framework: 'maestro' | 'maestro-runner' | 'detox'; flow: string; device: string }>('e2e:run-started', (event) => {
        if (!live) return;
        setE2eSelectedRunId(event.runId);
        refreshE2eStatus();
      }),
      client.on<E2eRun>('e2e:run-finished', (event) => {
        if (!live) return;
        upsertE2eRun(event);
        setNotice({
          text: `#${event.runId} ${event.state}${event.summary ? ` · ${oneLine(event.summary, 70)}` : ''}`,
          tone: event.state === 'passed' ? 'good' : 'bad',
        });
      }),
    ];
    return () => {
      live = false;
      mounted.current = false;
      for (const off of offs) off();
    };
  }, [client]);

  const shownDevices = showUnused ? devices : devices.filter((device) => !device.unused);
  const unusedCount = devices.filter((device) => device.unused).length;
  const groups = deviceGroups(shownDevices.filter((device) => filter === 'all' || device.platform === filter));
  const ordered = groups.flatMap((group) => group.devices);
  // An emulator is listed by serial while running and by AVD name when off, so follow it by name.
  const lastSelected = useRef<DeviceInfo | undefined>(undefined);
  // Only a device that is on screen can be the target of an action.
  const selectedDevice = ordered.find((device) => device.id === selectedId)
    ?? ordered.find((device) => device.name === lastSelected.current?.name && device.platform === lastSelected.current?.platform)
    ?? ordered[0];
  lastSelected.current = selectedDevice;

  useEffect(() => {
    if (selectedDevice?.id !== selectedId) setSelectedId(selectedDevice?.id ?? null);
  }, [selectedDevice?.id, selectedId]);

  useEffect(() => {
    const scripts = project?.scripts ?? [];
    if (scripts.length === 0) { if (selectedScript !== null) setSelectedScript(null); return; }
    if (!scripts.some((script) => script.name === selectedScript)) setSelectedScript(scripts[0]!.name);
  }, [project, selectedScript]);

  useEffect(() => {
    if (!perfCrashes) return;
    if (perfCrashes.length === 0) { if (selectedCrashId !== null) setSelectedCrashId(null); return; }
    if (!perfCrashes.some((crash) => crash.id === selectedCrashId)) setSelectedCrashId(perfCrashes[0]!.id);
  }, [perfCrashes, selectedCrashId]);

  useEffect(() => {
    if (!tweakDevices) return;
    if (tweakDevices.length === 0) { if (tweakSelectedId !== null) setTweakSelectedId(null); return; }
    if (!tweakDevices.some((device) => device.id === tweakSelectedId)) setTweakSelectedId(tweakDevices[0]!.id);
  }, [tweakDevices, tweakSelectedId]);

  useEffect(() => {
    if (!e2eFlows) return;
    if (e2eFlows.length === 0) { if (e2eFlowId !== null) setE2eFlowId(null); return; }
    if (!e2eFlows.some((flow) => flow.id === e2eFlowId)) setE2eFlowId(e2eFlows[0]!.id);
  }, [e2eFlows, e2eFlowId]);

  useEffect(() => {
    const suitable = bootedDevices.find((device) => device.platform === e2ePlatform);
    if (!suitable) return;
    if (!bootedDevices.some((device) => device.id === e2eDeviceId && device.platform === e2ePlatform)) setE2eDeviceId(suitable.id);
  }, [bootedDevices, e2eDeviceId, e2ePlatform]);

  useEffect(() => {
    if (active === 'devices' && selectedDevice) {
      devicesScroll.current?.scrollChildIntoView(`dev-${selectedDevice.id}`, { align: 'nearest' });
    }
  }, [active, selectedDevice, filter]);

  useEffect(() => {
    if (active === 'metro' && selectedScript) {
      const box = scriptsScroll.current;
      box?.scrollChildIntoView(`script-${selectedScript}`, { align: 'nearest' });
      if (box) setScriptScrollTop(box.scrollTop);
    }
  }, [active, selectedScript, project]);

  useEffect(() => {
    if (active !== 'environment' || healthRequested.current) return;
    healthRequested.current = true;
    void client.call<{ checks: HealthCheck[] }>('doctor.check')
      .then((result) => { if (mounted.current) setHealth(result.checks); })
      .catch((reason: unknown) => {
        if (mounted.current) setNotice({ text: `doctor.check: ${reasonText(reason)}`, tone: 'bad' });
      });
  }, [active, client]);

  // Devices and apps change outside rnctl (Xcode, Android Studio, a terminal), so re-read them while visible.
  useEffect(() => {
    const timer = setInterval(refreshDevices, POLL_MS);
    return () => clearInterval(timer);
  }, [client]);
  useEffect(() => {
    if (active !== 'storage' || storageStep !== 0) return;
    const timer = setInterval(refreshStorageApps, POLL_MS);
    return () => clearInterval(timer);
  }, [active, storageStep, client]);

  const loadScreen = (): void => {
    if (active === 'logs') { refreshSources(); refreshNetworkStatus(); }
    if (active === 'storage') refreshStorageApps();
    if (active === 'perf') { refreshCrashes(); loadFpsSamples(); }
    if (active === 'tweaks') refreshTweakDevices();
    if (active === 'e2e') { refreshE2eFrameworks(); refreshE2eFlows(e2eFramework); refreshE2eStatus(); }
  };
  useEffect(loadScreen, [active, client, e2eFramework]);

  /** R: reload whatever the visible screen shows. */
  const refreshAll = (): void => {
    refreshDevices();
    loadScreen();
    if (active === 'metro') {
      void client.call<ProjectInfo>('project.info', { cwd: process.cwd() })
        .then((result) => { if (mounted.current) setProject(result); })
        .catch((reason: unknown) => { if (mounted.current) setNotice({ text: `project.info: ${reasonText(reason)}`, tone: 'bad' }); });
    }
    if (active === 'environment') {
      void client.call<{ checks: HealthCheck[] }>('doctor.check')
        .then((result) => { if (mounted.current) setHealth(result.checks); })
        .catch((reason: unknown) => { if (mounted.current) setNotice({ text: `doctor.check: ${reasonText(reason)}`, tone: 'bad' }); });
    }
    if (active === 'storage' && storageStep > 0) {
      const app = storageApps?.find((candidate) => appKey(candidate) === storageApp);
      const source = storageSources?.find((candidate) => candidate.id === storageSource);
      if (storageStep === 2 && source) openStorageSource(source);
      else if (app) openStorageApp(app);
    }
    setNotice({ text: 'Refreshed', tone: 'good' });
  };

  const tabIds: Array<string | null> = [null, ...sessions.map((session) => session.sessionId)];
  const cycleTabs = (step: number): void => {
    const index = tabIds.indexOf(activeSessionId);
    const next = tabIds[(index + step + tabIds.length) % tabIds.length] ?? null;
    setActiveSessionId(next);
    if (next) loadSession(next);
  };

  const cycle = (step: number): void => {
    setActive((current) => {
      const index = SCREENS.findIndex((screen) => screen.id === current);
      return SCREENS[(index + step + SCREENS.length) % SCREENS.length]!.id;
    });
  };

  const startPrompt = (kind: PromptKind): void => {
    const deviceFree = kind === 'deepLink' || kind === 'e2eConfig' || kind.startsWith('perf') || kind.startsWith('deviceCreate') || kind.startsWith('log');
    const tweakPrompt = kind.startsWith('tweak');
    if (tweakPrompt && !tweakSelected) { setNotice({ text: 'Select a tweak target first', tone: 'warn' }); return; }
    if (!deviceFree && !tweakPrompt && !selectedDevice) { setNotice({ text: 'Select a device first', tone: 'warn' }); return; }
    if (kind === 'deviceCreatePlatform') setCreatePlatform(null);
    setPrompt(kind);
    setPromptValue('');
  };

  /** Run and stop start from the project's own app id; uninstall deliberately does not. */
  const startAppPrompt = (kind: 'runApp' | 'stopApp'): void => {
    if (!selectedDevice) { setNotice({ text: 'Select a device first', tone: 'warn' }); return; }
    const platform = selectedDevice.platform;
    startPrompt(kind);
    void client.call<{ appIds?: Partial<Record<Platform, string>> }>('project.info', {})
      .then((info) => { if (mounted.current) setPromptValue((current) => current || (info.appIds?.[platform] ?? '')); })
      .catch(() => { /* type it by hand */ });
  };

  const submitPrompt = (): void => {
    const value = promptValue.trim();
    // An empty log filter clears it; every other prompt needs a value.
    if (!value && prompt !== 'logFilter') { setNotice({ text: 'Enter a value first', tone: 'warn' }); return; }
    if (!prompt) return;
    if (prompt === 'logApp') {
      setPrompt(null);
      if (!/^(\*|[\w.-]+)$/.test(value)) { setNotice({ text: 'Enter an app id such as com.example.app, or * for all apps', tone: 'warn' }); return; }
      filterByApp(value);
      return;
    }
    // Erase and platform choice submit through their own gated handlers, never this generic path.
    if (prompt === 'deviceErase' || prompt === 'deviceCreatePlatform') return;
    if (prompt === 'deviceDelete') {
      setPrompt(null);
      if (value !== 'delete' || !selectedDevice) { setNotice({ text: 'Delete cancelled', tone: 'muted' }); return; }
      invokeDevice('devices.delete', { id: selectedDevice.id, platform: selectedDevice.platform });
      return;
    }
    if (prompt === 'stopApp' || prompt === 'uninstallApp') {
      setPrompt(null);
      if (selectedDevice) invokeDevice(prompt === 'stopApp' ? 'devices.stopApp' : 'devices.uninstallApp', { id: selectedDevice.id, platform: selectedDevice.platform, app: value });
      return;
    }
    if (prompt === 'deviceCreateName') {
      const platform = createPlatform;
      setPrompt(null);
      setCreatePlatform(null);
      if (platform) invokeDevice('devices.create', { platform, name: value });
      return;
    }
    if (prompt === 'deepLink') {
      if (!value.includes(':')) { setNotice({ text: 'Enter a URL, e.g. https://…', tone: 'warn' }); return; }
      runBroadcast('broadcast.deepLink', { url: value }, 'Deep link');
      setPrompt(null);
      return;
    }
    if (prompt === 'perfSourcemap') {
      setPerfSourcemap(value);
      setPrompt('perfStack');
      setPromptValue('');
      return;
    }
    if (prompt === 'perfStack') {
      void client.call<{ available: boolean; reason?: string; symbolicated?: string }>('perf.symbolicate', { sourcemap: perfSourcemap, stack: value })
        .then((result) => {
          if (!mounted.current) return;
          setNotice({
            text: result.available ? cut(result.symbolicated ?? 'Symbolicated', 140) : (result.reason ?? 'Symbolication unavailable'),
            tone: result.available ? 'good' : 'bad',
          });
          if (result.available) setSymbolicated(result.symbolicated ?? 'Symbolicated');
        })
        .catch((reason: unknown) => {
          if (mounted.current) setNotice({ text: `perf.symbolicate: ${reasonText(reason)}`, tone: 'bad' });
        });
      setPrompt(null);
      return;
    }
    if (prompt === 'logFilter') {
      setLogFilter(value);
      setPrompt(null);
      if (activeSessionId) loadSession(activeSessionId);
      else void client.call<{ entries: LogEntry[] }>('logs.list', { regex: value || undefined, limit: MAX_LOGS })
        .then((result) => { if (mounted.current) setEntries(result.entries); })
        .catch((reason: unknown) => { if (mounted.current) setNotice({ text: `logs.list: ${reasonText(reason)}`, tone: 'bad' }); });
      return;
    }
    if (prompt === 'perfApp') {
      setPrompt(null);
      startFps(value);
      return;
    }
    if (prompt === 'logcatPid') {
      setPrompt(null);
      const pid = /^\d+$/.test(value) ? value : undefined;
      if (!pid) setNotice({ text: 'Enter a numeric app PID', tone: 'warn' });
      else void client.call<AttachResult>('logs.attach', { source: 'android', pid })
        .then((result) => {
          if (!mounted.current) return;
          setNotice({ text: result.message || `Android: ${result.started ? 'attached' : 'failed'}`, tone: result.started ? 'good' : 'bad' });
          if (!result.started || !result.sessionId) return;
          setSessions((current) => current.some((item) => item.sessionId === result.sessionId) ? current : [...current, {
            sessionId: result.sessionId,
            source: 'android',
            label: 'Android app',
            entries: [],
          }]);
          setActiveSessionId(result.sessionId);
          loadSession(result.sessionId);
        })
        .catch((reason: unknown) => {
          if (mounted.current) setNotice({ text: `logs.attach: ${reasonText(reason)}`, tone: 'bad' });
        });
      return;
    }
    if (prompt === 'e2eConfig') {
      setE2eConfiguration(value);
      setPrompt(null);
      setNotice({ text: `Detox configuration: ${value}`, tone: 'accent' });
      return;
    }
    if (prompt.startsWith('tweak')) {
      const target = tweakSelected;
      if (!target) { setPrompt(null); return; }
      const action: TweakAction = prompt === 'tweakLocation' ? 'location' : prompt === 'tweakBattery' ? 'battery'
        : prompt === 'tweakNetwork' ? 'network' : 'push';
      const label = TWEAK_ACTIONS.find((item) => item.id === action)?.label ?? action;
      const base = { id: target.id, platform: target.platform };
      if (prompt === 'tweakLocation' && value.includes(';')) {
        // Several `lat,lon` pairs separated by `;` drive a route.
        const points = value.split(';').map((pair) => pair.split(',').map(Number)).map(([lat, lon]) => ({ lat, lon }));
        if (points.some(({ lat, lon }) => !Number.isFinite(lat) || !Number.isFinite(lon))) {
          setNotice({ text: 'Route format: lat,lon; lat,lon', tone: 'warn' });
          return;
        }
        invokeTweak('tweaks.location.route', { ...base, points }, 'Route', target);
      } else if (prompt === 'tweakLocation') {
        const match = /^(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)$/.exec(value);
        const lat = match ? Number(match[1]) : NaN;
        const lon = match ? Number(match[2]) : NaN;
        if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
          setNotice({ text: 'Enter latitude,longitude — e.g. 37.7749,-122.4194', tone: 'warn' });
          return;
        }
        invokeTweak('tweaks.location.set', { ...base, lat, lon }, label, target);
      } else if (prompt === 'tweakBattery') {
        const level = Number(value);
        if (!Number.isInteger(level) || level < 0 || level > 100) {
          setNotice({ text: 'Battery level must be an integer 0-100', tone: 'warn' });
          return;
        }
        invokeTweak('tweaks.battery.set', { ...base, level }, label, target);
      } else if (prompt === 'tweakNetwork') {
        const profile = value.toLowerCase();
        if (!NETWORK_PROFILES.includes(profile as typeof NETWORK_PROFILES[number])) {
          setNotice({ text: `Profile must be one of ${NETWORK_PROFILES.join(', ')}`, tone: 'warn' });
          return;
        }
        invokeTweak('tweaks.network.set', { ...base, profile }, label, target);
      } else if (prompt === 'tweakPushBundle') {
        if (!/^[\w.-]+$/.test(value)) { setNotice({ text: 'Enter a bundle id such as com.example.app', tone: 'warn' }); return; }
        setPushBundleId(value);
        setPrompt('tweakPushPayload');
        setPromptValue('');
        return;
      } else {
        let payload: unknown;
        try { payload = JSON.parse(value); } catch { setNotice({ text: 'Payload must be valid JSON', tone: 'warn' }); return; }
        if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
          setNotice({ text: 'Payload must be a JSON object', tone: 'warn' });
          return;
        }
        invokeTweak('tweaks.push.send', { ...base, bundleId: pushBundleId, payload }, label, target);
      }
      setPrompt(null);
      return;
    }
    if (!selectedDevice) { setPrompt(null); return; }
    const params = prompt === 'installApp'
      ? { id: selectedDevice.id, platform: selectedDevice.platform, path: value }
      : { id: selectedDevice.id, platform: selectedDevice.platform, app: value };
    invokeDevice(prompt === 'installApp' ? 'devices.installApp' : 'devices.runApp', params);
    setPrompt(null);
  };

  useKeyboard((key: KeyEvent) => {
    if (inputBlocked || key.ctrl || key.meta || key.eventType === 'release') return;
    const name = key.name;
    if (prompt) {
      key.preventDefault();
      // Keep the typed character's case; key.name lowercases shifted letters.
      const typed = key.raw.length === 1 && key.raw >= ' ' && key.raw <= '~' ? key.raw : name === 'space' ? ' ' : name;
      // Destructive gate: only an exact typed "erase" followed by Enter calls the RPC.
      if (prompt === 'deviceErase') {
        if (name === 'escape' || name === 'esc') {
          setPrompt(null);
          setNotice({ text: 'Erase cancelled — device untouched', tone: 'muted' });
        } else if (name === 'return' || name === 'enter') {
          if (promptValue.trim() !== 'erase') {
            setNotice({ text: 'Type erase to confirm — nothing was erased', tone: 'warn' });
            return;
          }
          setPrompt(null);
          if (selectedDevice) invokeDevice('devices.erase', { id: selectedDevice.id, platform: selectedDevice.platform });
        } else if (name === 'backspace') {
          setPromptValue((current) => current.slice(0, -1));
        } else if (name.length === 1) {
          setPromptValue((current) => current + typed);
        }
        return;
      }
      if (prompt === 'deviceCreatePlatform') {
        if (name === 'escape' || name === 'esc') {
          setPrompt(null);
          setNotice({ text: 'Cancelled', tone: 'muted' });
        } else if (name === 'i') { setCreatePlatform('ios'); setPromptValue('iOS'); }
        else if (name === 'a') { setCreatePlatform('android'); setPromptValue('Android'); }
        else if (name === 'return' || name === 'enter') {
          if (!createPlatform) { setNotice({ text: 'Choose i for iOS or a for Android', tone: 'warn' }); return; }
          setPrompt('deviceCreateName');
          setPromptValue('');
        }
        return;
      }
      if (prompt === 'storageEdit') {
        if (confirmWrite) {
          if (name === 'y' || name === 'Y') submitStorageWrite();
          else if (name === 'n' || name === 'N' || name === 'escape' || name === 'esc') cancelStorageEdit();
          return;
        }
        if (name === 'escape' || name === 'esc') cancelStorageEdit();
        else if (name === 'return' || name === 'enter') setConfirmWrite(true);
        else if (name === 'backspace') setPromptValue((current) => current.slice(0, -1));
        else if (name.length === 1) setPromptValue((current) => current + typed);
        return;
      }
      if (name === 'escape' || name === 'esc') {
        setPrompt(null);
        setNotice({ text: 'Cancelled', tone: 'muted' });
      } else if (name === 'return' || name === 'enter') {
        submitPrompt();
      } else if (name === 'backspace') {
        setPromptValue((current) => current.slice(0, -1));
      } else if (name.length === 1) {
        setPromptValue((current) => current + typed);
      }
      return;
    }
    // Uppercase shortcuts keep lowercase i/a on their existing environment/run-app paths.
    if (key.raw === 'R') { key.preventDefault(); refreshAll(); return; }
    if (active === 'devices' && key.raw === 'h') {
      key.preventDefault();
      setShowUnused((current) => !current);
      setNotice({ text: showUnused ? 'Unused simulators hidden' : `Showing ${unusedCount} unused simulators`, tone: 'muted' });
      return;
    }
    if (active === 'devices' && (key.raw === 'I' || key.raw === 'A')) {
      key.preventDefault();
      runBuild(key.raw === 'I' ? 'ios' : 'android');
      return;
    }
    if (name === 'q') { renderer.destroy(); return; }
    if (name === 'tab' || name === '[' || name === ']') {
      if (active === 'logs') { key.preventDefault(); cycleTabs(name === '[' ? -1 : 1); return; }
    }
    if (name === 'tab' || name === '[' || name === 'left' || name === 'right') {
      key.preventDefault();
      cycle(name === '[' || name === 'left' ? -1 : 1);
      return;
    }
    if (active === 'logs' && /^[1-5]$/.test(name)) {
      key.preventDefault();
      const index = Number(name) - 1;
      setSelectedSourceIndex(index);
      if (sources[index]) attachSource(sources[index]!);
      return;
    }
    if (active === 'logs' && name === 'f') { key.preventDefault(); startPrompt('logFilter'); setPromptValue(logFilter); return; }
    if (active === 'logs' && name === 'a') { key.preventDefault(); editApp(); return; }
    if (active === 'logs' && name === 'u') { key.preventDefault(); filterByApp(); return; }
    if (active === 'logs' && name === 'e') { key.preventDefault(); exportLogs(); return; }
    if (/^[0-9]$/.test(name)) {
      key.preventDefault();
      setActive(SCREENS.find((screen) => screen.key === name)!.id);
      return;
    }
    // Plugin panels own every other key on their screen.
    if (active === 'plugins') return;
    if (active === 'tweaks') {
      if (name === 'up' || name === 'down') {
        key.preventDefault();
        const ids = tweakDevices?.map((device) => device.id) ?? [];
        const index = ids.indexOf(tweakSelectedId ?? '');
        const next = Math.max(0, Math.min(ids.length - 1, (index < 0 ? 0 : index) + (name === 'up' ? -1 : 1)));
        if (ids[next]) setTweakSelectedId(ids[next]!);
        return;
      }
      if (name === 'return' || name === 'enter') {
        key.preventDefault();
        if (lastTweakAction) runTweakAction(lastTweakAction);
        return;
      }
      const action = TWEAK_ACTIONS.find((item) => item.key === name);
      if (action) { key.preventDefault(); runTweakAction(action.id); }
      return;
    }
    if (active === 'e2e') {
      if (name === 'up' || name === 'down') {
        key.preventDefault();
        const ids = e2eFlows?.map((flow) => flow.id) ?? [];
        const index = ids.indexOf(e2eFlowId ?? '');
        const next = Math.max(0, Math.min(ids.length - 1, (index < 0 ? 0 : index) + (name === 'up' ? -1 : 1)));
        if (ids[next]) setE2eFlowId(ids[next]!);
        return;
      }
      if (name === 'm' || name === 't' || name === 'r') {
        key.preventDefault();
        setE2eFramework(name === 'm' ? 'maestro' : name === 't' ? 'detox' : 'maestro-runner');
        return;
      }
      if (name === 'o') { key.preventDefault(); chooseE2ePlatform(e2ePlatform === 'ios' ? 'android' : 'ios'); return; }
      if (name === 'd') {
        key.preventDefault();
        const options = bootedDevices.filter((device) => device.platform === e2ePlatform);
        const index = options.findIndex((device) => device.id === e2eDeviceId);
        const next = options[(index + 1) % options.length];
        if (next) setE2eDeviceId(next.id);
        return;
      }
      if (name === 'c') {
        key.preventDefault();
        if (e2eFramework === 'detox') startPrompt('e2eConfig');
        else setNotice({ text: 'Configuration applies to Detox only', tone: 'muted' });
        return;
      }
      if (name === 'return' || name === 'enter') { key.preventDefault(); startE2eRun(); return; }
      if (name === 'x') {
        key.preventDefault();
        const runId = e2eSelectedRunId ?? [...e2eRuns].reverse().find((run) => run.state === 'running')?.runId;
        if (runId) cancelE2eRun(runId);
        else setNotice({ text: 'No run to cancel', tone: 'muted' });
        return;
      }
      return;
    }
    if (active === 'perf') {
      if (name === 's') { key.preventDefault(); startPrompt('perfSourcemap'); return; }
      if (name === 'f') { key.preventDefault(); toggleFps(); return; }
    }
    if (active === 'storage' && (name === 'escape' || name === 'esc' || name === 'backspace')) {
      key.preventDefault();
      if (storageStep === 2) { setStorageStep(1); setStorageSource(null); setStorageEntries([]); setStorageEntryKey(null); }
      else if (storageStep === 1) { setStorageStep(0); setStorageSources(undefined); setStorageSource(null); }
      return;
    }
    if (active === 'broadcast') {
      if (name === 'r') { key.preventDefault(); runBroadcast('broadcast.reload', {}, 'Reload JS'); return; }
      if (name === 'k') { key.preventDefault(); runBroadcast('broadcast.shake', {}, 'Shake devices'); return; }
      if (name === 'd') { key.preventDefault(); startPrompt('deepLink'); return; }
      if (name === 't') {
        key.preventDefault();
        const enabled = !darkEnabled;
        setDarkEnabled(enabled);
        runBroadcast('broadcast.darkMode', { enabled }, `Dark mode ${enabled ? 'on' : 'off'}`);
        return;
      }
    }
    if (name === 'up' || name === 'down') {
      if (active === 'devices' && ordered.length > 0) {
        key.preventDefault();
        const index = ordered.findIndex((device) => device.id === selectedDevice?.id);
        const next = Math.max(0, Math.min(ordered.length - 1, (index < 0 ? 0 : index) + (name === 'up' ? -1 : 1)));
        setSelectedId(ordered[next]!.id);
      } else if (active === 'metro' && project && project.scripts.length > 0) {
        key.preventDefault();
        const scripts = project.scripts;
        const index = scripts.findIndex((script) => script.name === selectedScript);
        const next = Math.max(0, Math.min(scripts.length - 1, (index < 0 ? 0 : index) + (name === 'up' ? -1 : 1)));
        setSelectedScript(scripts[next]!.name);
      } else if (active === 'logs' && activeSessionId === NETWORK_SESSION_ID && networkEntries.length > 0) {
        key.preventDefault();
        const rows = networkEntries.slice(-MAX_LOGS);
        const index = rows.findIndex((row) => row.id === selectedRequestId);
        const next = index < 0 ? rows.length - 1 : Math.max(0, Math.min(rows.length - 1, index + (name === 'up' ? -1 : 1)));
        setSelectedRequestId(rows[next]!.id);
        showNetworkBody(rows[next]!);
      } else if (active === 'logs' && sources.length > 0) {
        key.preventDefault();
        setSelectedSourceIndex((current) => Math.max(0, Math.min(sources.length - 1, current + (name === 'up' ? -1 : 1))));
      } else if (active === 'storage') {
        key.preventDefault();
        const dir = name === 'up' ? -1 : 1;
        const move = <T,>(items: T[], current: T | null, keyOf: (item: T) => string, select: (item: T) => void): void => {
          if (items.length === 0) return;
          const index = current === null ? -1 : items.findIndex((item) => keyOf(item) === keyOf(current));
          const next = Math.max(0, Math.min(items.length - 1, (index < 0 ? 0 : index) + dir));
          select(items[next]!);
        };
        if (storageStep === 0) move(storageApps ?? [], storageApps?.find((app) => appKey(app) === storageApp) ?? null, appKey, (item) => setStorageApp(appKey(item)));
        else if (storageStep === 1) move(storageSources ?? [], storageSources?.find((source) => source.id === storageSource) ?? null, (item) => item.id, (item) => setStorageSource(item.id));
        else move(storageEntries, storageEntries.find((entry) => entry.key === storageEntryKey) ?? null, (item) => item.key, (item) => setStorageEntryKey(item.key));
      } else if (active === 'perf' && perfCrashes && perfCrashes.length > 0) {
        key.preventDefault();
        const index = perfCrashes.findIndex((crash) => crash.id === selectedCrashId);
        const next = Math.max(0, Math.min(perfCrashes.length - 1, (index < 0 ? 0 : index) + (name === 'up' ? -1 : 1)));
        setSelectedCrashId(perfCrashes[next]!.id);
      }
      return; // other screens keep focus so their scrollbox handles arrows
    }
    if (name === 'return' || name === 'enter') {
      if (active === 'metro' && selectedScript) { key.preventDefault(); runScript(selectedScript); }
      else if (active === 'logs' && sources[selectedSourceIndex]) { key.preventDefault(); attachSource(sources[selectedSourceIndex]!); }
      else if (active === 'storage') {
        key.preventDefault();
        if (storageStep === 0) {
          const app = storageApps?.find((candidate) => appKey(candidate) === storageApp);
          if (app) openStorageApp(app);
        } else if (storageStep === 1) {
          const source = storageSources?.find((candidate) => candidate.id === storageSource);
          if (source) openStorageSource(source);
        } else {
          const entry = storageEntries.find((candidate) => candidate.key === storageEntryKey);
          if (entry) startStorageEdit(entry);
        }
      } else if (active === 'perf') {
        key.preventDefault();
        const crash = perfCrashes?.find((candidate) => candidate.id === selectedCrashId) ?? perfCrashes?.[0];
        if (crash) showCrashDetail(crash);
      }
      return;
    }
    if (name === 'i') { setActive('environment'); return; }
    if (active === 'logs' && name === 'w') {
      key.preventDefault();
      if (activeSessionId) closeTab(activeSessionId);
      else setNotice({ text: 'No session tab to close', tone: 'muted' });
      return;
    }
    if (active === 'devices' && selectedDevice) {
      const params = { id: selectedDevice.id, platform: selectedDevice.platform };
      if (name === 'b') { invokeDevice('devices.boot', params); return; }
      if (name === 'p') { invokeDevice('devices.shutdown', params); return; }
      if (name === 'f') { startPrompt('installApp'); return; }
      if (name === 'a') { startAppPrompt('runApp'); return; }
      if (name === 'y') { startAppPrompt('stopApp'); return; }
      if (name === 'u') { startPrompt('uninstallApp'); return; }
      if (name === 'z') { startPrompt('deviceDelete'); return; }
      if (name === 'c') { invokeDevice('devices.coldBoot', params); return; }
      if (name === 'e') { startPrompt('deviceErase'); return; }
      if (name === 'v') { invokeDevice('devices.reverse', params); return; }
    }
    if (active === 'devices' && name === 'n') { key.preventDefault(); startPrompt('deviceCreatePlatform'); return; }
    const target = selectedDevice ? selectedDevice.name : 'no device selected';
    switch (name) {
      case 'r': invoke('metro.reload', {}, `JS reload → ${target}`); break;
      case 'd': invoke('metro.devMenu', selectedDevice ? { device: selectedDevice.id, platform: selectedDevice.platform } : {}, `Dev menu → ${target}`); break;
      case 's': invoke('metro.start', { resetCache: false }, 'Metro start requested', () => setMetro({ status: 'running' })); break;
      case 't': invokeBuild('metro.restart', { resetCache: true, cwd: process.cwd() }, 'Metro restarted (cache reset)', () => setMetro({ status: 'running' })); break;
      case 'x': invoke('metro.stop', {}, 'Metro stop requested', () => setMetro({ status: 'stopped' })); break;
      case 'j': invoke('metro.openDevTools', selectedDevice ? { name: selectedDevice.name } : {}, 'Opening DevTools'); break;
      case 'c': clearLogs(); break;
      default: break;
    }
  });

  const target = selectedDevice?.name ?? 'no device selected';
  const displaySources = sources.map((source) =>
    source.id === 'network' && networkStatus ? { ...source, available: networkStatus.available } : source);
  let screen: ReactNode;
  switch (active) {
    case 'logs':
      screen = createElement(LogsScreen, {
        entries,
        sources: displaySources,
        sessions,
        activeSessionId,
        selectedSourceIndex,
        compact: columns < 120,
        networkEntries,
        onSelectTab: (sessionId: string | null) => {
          setActiveSessionId(sessionId);
          if (sessionId) loadSession(sessionId);
        },
        onCloseTab: closeTab,
        onAttachSource: attachSource,
        onSelectSource: setSelectedSourceIndex,
        onNetworkRow: (entry: NetworkEntry) => { setSelectedRequestId(entry.id); showNetworkBody(entry); },
        selectedRequestId,
        requestBody,
        logFilter,
        onEditApp: editApp,
        onDefaultApp: () => filterByApp(),
      });
      break;
    case 'metro':
      screen = createElement(MetroScreen, {
        metro,
        scripts: project?.scripts ?? [],
        selectedScript,
        commandWidth: columns >= 120 ? 64 : 28,
        visibleRows: Math.max(3, (renderer.height || 24) - 19),
        scrollTop: scriptScrollTop,
        scrollRef: scriptsScroll,
        onSelectScript: setSelectedScript,
        onRunScript: runScript,
        onStart: () => invoke('metro.start', { resetCache: false }, 'Metro start requested', () => setMetro({ status: 'running' })),
        onStop: () => invoke('metro.stop', {}, 'Metro stop requested', () => setMetro({ status: 'stopped' })),
        onRestart: () => invokeBuild('metro.restart', { resetCache: true, cwd: process.cwd() }, 'Metro restarted (cache reset)', () => setMetro({ status: 'running' })),
        onReload: () => invoke('metro.reload', {}, `JS reload → ${target}`),
        onMenu: () => invoke('metro.devMenu', selectedDevice ? { device: selectedDevice.id, platform: selectedDevice.platform } : {}, `Dev menu → ${target}`),
        onDevTools: () => invoke('metro.openDevTools', selectedDevice ? { name: selectedDevice.name } : {}, 'Opening DevTools'),
      });
      break;
    case 'environment':
      screen = createElement(EnvironmentScreen, { health });
      break;
    case 'perf':
      screen = createElement(PerfScreen, {
        crashes: perfCrashes,
        selectedCrashId,
        symbolicated,
        fpsApp,
        fpsStarted,
        fpsSamples,
        prompt,
        promptValue,
        onSelectCrash: showCrashDetail,
        onSymbolicate: () => startPrompt('perfSourcemap'),
        onToggleFps: toggleFps,
      });
      break;
    case 'storage':
      screen = createElement(StorageScreen, {
        step: storageStep,
        apps: storageApps,
        devices,
        appId: storageApp,
        sources: storageSources,
        sourceId: storageSource,
        entries: storageEntries,
        entryKey: storageEntryKey,
        prompt,
        promptValue,
        confirmWrite,
        onSelectApp: (app) => { setStorageApp(appKey(app)); openStorageApp(app); },
        onSelectSource: (source) => { setStorageSource(source.id); openStorageSource(source); },
        onSelectEntry: startStorageEdit,
      });
      break;
    case 'broadcast':
      screen = createElement(BroadcastScreen, {
        summary: broadcastSummary,
        darkEnabled,
        prompt,
        promptValue,
        onReload: () => runBroadcast('broadcast.reload', {}, 'Reload JS'),
        onShake: () => runBroadcast('broadcast.shake', {}, 'Shake devices'),
        onDeepLink: () => startPrompt('deepLink'),
        onDarkMode: () => {
          const enabled = !darkEnabled;
          setDarkEnabled(enabled);
          runBroadcast('broadcast.darkMode', { enabled }, `Dark mode ${enabled ? 'on' : 'off'}`);
        },
      });
      break;
    case 'tweaks':
      screen = createElement(TweaksScreen, {
        devices: tweakDevices ?? [],
        selectedId: tweakSelectedId,
        history: tweakHistory,
        event: tweakEvent,
        listWidth: columns >= 120 ? 56 : 22,
        actionWidth: columns >= 120 ? 60 : 26,
        onSelect: (id: string) => {
          setTweakSelectedId(id);
          setNotice({ text: `Selected ${id}`, tone: 'accent' });
        },
        onAction: runTweakAction,
      });
      break;
    case 'plugins':
      screen = createElement(PluginsScreen, { client, colors: C, frame: panel });
      break;
    case 'e2e':
      screen = createElement(E2eScreen, {
        frameworks: e2eFrameworks,
        framework: e2eFramework,
        flows: e2eFlows,
        searchedDirs: e2eSearchedDirs,
        devices,
        flowId: e2eFlowId,
        deviceId: e2eDeviceId,
        platform: e2ePlatform,
        configuration: e2eConfiguration,
        runs: e2eRuns,
        selectedRunId: e2eSelectedRunId,
        compact: columns < 120,
        onFramework: setE2eFramework,
        onFlow: setE2eFlowId,
        onDevice: (id: string) => {
          setE2eDeviceId(id);
          const device = devices.find((candidate) => candidate.id === id);
          if (device) setE2ePlatform(device.platform);
        },
        onPlatform: chooseE2ePlatform,
        onConfigure: () => startPrompt('e2eConfig'),
        onRun: startE2eRun,
        onSelectRun: setE2eSelectedRunId,
        onCancel: cancelE2eRun,
      });
      break;
    default:
      // Keep the device name + platform + state on one line: 27 cols of chrome, 19 of row overhead.
      const actionWidth = columns >= 120 ? 28 : 20;
      const nameWidth = Math.max(10, Math.min(48, columns - 27 - actionWidth - 19));
      screen = createElement(DevicesScreen, {
        groups,
        selectedId: selectedDevice?.id ?? null,
        nameWidth,
        scrollRef: devicesScroll,
        onSelect: (id: string) => {
          setSelectedId(id);
          setNotice({ text: `Selected ${devices.find((device) => device.id === id)?.name ?? ''}`, tone: 'accent' });
        },
        actions: createElement(DeviceActions, {
          device: selectedDevice,
          width: actionWidth,
          compact: columns < 120,
          prompt,
          promptValue,
          createPlatform,
          onBoot: () => { if (selectedDevice) invokeDevice('devices.boot', { id: selectedDevice.id, platform: selectedDevice.platform }); },
          onShutdown: () => { if (selectedDevice) invokeDevice('devices.shutdown', { id: selectedDevice.id, platform: selectedDevice.platform }); },
          onInstall: () => startPrompt('installApp'),
          onRunApp: () => startAppPrompt('runApp'),
          onRunBuildIos: () => runBuild('ios'),
          onRunBuildAndroid: () => runBuild('android'),
          onColdBoot: () => { if (selectedDevice) invokeDevice('devices.coldBoot', { id: selectedDevice.id, platform: selectedDevice.platform }); },
          onErase: () => startPrompt('deviceErase'),
          onStopApp: () => startAppPrompt('stopApp'),
          onUninstallApp: () => startPrompt('uninstallApp'),
          onDelete: () => startPrompt('deviceDelete'),
          onReverse: () => { if (selectedDevice) invokeDevice('devices.reverse', { id: selectedDevice.id, platform: selectedDevice.platform }); },
          onCreate: () => startPrompt('deviceCreatePlatform'),
          onSelectCreatePlatform: (platform: Platform) => { setCreatePlatform(platform); setPromptValue(platform === 'ios' ? 'iOS' : 'Android'); },
          onReload: () => invoke('metro.reload', {}, `JS reload → ${target}`),
          onMenu: () => invoke('metro.devMenu', selectedDevice ? { device: selectedDevice.id, platform: selectedDevice.platform } : {}, `Dev menu → ${target}`),
          onStart: () => invoke('metro.start', { resetCache: false }, 'Metro start requested', () => setMetro({ status: 'running' })),
          onStop: () => invoke('metro.stop', {}, 'Metro stop requested', () => setMetro({ status: 'stopped' })),
        }),
      });
  }

  const counts: Record<Platform, number> = {
    ios: shownDevices.filter((device) => device.platform === 'ios').length,
    android: shownDevices.filter((device) => device.platform === 'android').length,
  };
  const promptLabel = prompt === 'tweakLocation' ? 'Location (lat,lon)'
    : prompt === 'tweakBattery' ? 'Battery 0-100'
      : prompt === 'tweakNetwork' ? `Profile (${NETWORK_PROFILES.join('/')})`
        : prompt === 'tweakPushBundle' ? 'Push bundle id'
          : prompt === 'tweakPushPayload' ? `Push JSON for ${cut(pushBundleId, 20)}`
            : prompt === 'logFilter' ? 'Log regex filter'
              : prompt === 'logApp' ? 'App id (* = all apps)'
                : 'Detox configuration';

  return createElement(
    'box',
    {
      width: '100%',
      height: '100%',
      flexDirection: 'column',
      backgroundColor: C.root,
      paddingX: 1,
      paddingTop: 1,
      gap: 1,
      overflow: 'hidden',
    },
    createElement(Header, { project }),
    project && !project.isReactNative
      ? createElement(
        'box',
        { flexShrink: 0, height: 1, backgroundColor: C.warnBg, paddingX: 2, flexDirection: 'row', alignItems: 'center', gap: 1 },
        t('⚠', { fg: C.warn, bold: true }),
        t('Not a React Native / Expo project — rnctl works best in an RN project.', { fg: C.warn, truncate: true }),
      )
      : null,
    createElement(
      'box',
      { flexGrow: 1, flexBasis: 0, minHeight: 0, flexDirection: 'row', overflow: 'hidden' },
      createElement(SideMenu, {
        active,
        filter,
        counts,
        onScreen: setActive,
        onFilter: setFilter,
      }),
      createElement('box', { width: 1, flexShrink: 0, backgroundColor: C.separator }),
      createElement('box', { flexGrow: 1, flexBasis: 0, minHeight: 0, backgroundColor: C.content, paddingLeft: 1, overflow: 'hidden' }, screen),
    ),
    prompt && (prompt.startsWith('tweak') || prompt === 'e2eConfig' || prompt === 'logFilter' || prompt === 'logApp')
      ? createElement(
        'box',
        { flexShrink: 0, height: 1, backgroundColor: C.selected, paddingX: 2, flexDirection: 'row', gap: 1, overflow: 'hidden' },
        t(promptLabel, { fg: C.accent, shrink: true }),
        t(`${cut(promptValue, Math.max(12, columns - 46))}▌`, { fg: C.text, grow: true, truncate: true }),
        t('↵ ok · esc cancel', { fg: C.muted, dim: true, shrink: true }),
      )
      : null,
    createElement(
      'box',
      {
        flexShrink: 0,
        height: 3,
        backgroundColor: C.surface,
        paddingX: 2,
        flexDirection: 'column',
        justifyContent: 'center',
      },
      t(`${notice.tone === 'bad' ? '✗' : '›'} ${notice.text}`, { fg: C[notice.tone], truncate: true }),
      t(`${active === 'logs' ? '←→/6-0' : '1-9/0/←→'} screens · ↑↓ · R refresh · q quit`, {
        fg: C.muted,
        dim: true,
        truncate: true,
      }),
      t(SCREEN_HINTS[active], {
        fg: C.muted,
        dim: true,
        truncate: true,
      }),
    ),
  );
}

export async function renderDashboard(client?: RpcClient): Promise<void> {
  // A dashboard needs raw-mode input; a piped stdin (CI, scripts) just gets a message.
  if (process.stdin.isTTY !== true) {
    process.stderr.write('rnctl dashboard requires an interactive terminal.\n');
    return;
  }

  let rpc: RpcClient | undefined = client;
  let renderer: CliRenderer | undefined;
  let root: Root | undefined;
  try {
    if (!rpc) rpc = await RpcClient.connect();

    let done!: () => void;
    const closed = new Promise<void>((resolve) => { done = resolve; });
    // Paint the whole canvas near-black; the root box alone can leave gaps in its layout area.
    renderer = await createCliRenderer({ exitOnCtrlC: true, backgroundColor: C.root, onDestroy: () => done() });
    root = createRoot(renderer);
    // If the daemon stops there is nothing left to control; leave the terminal cleanly.
    rpc.onClose(() => renderer?.destroy());
    root.render(createElement(Shell, { client: rpc }));
    await closed;
  } catch (error) {
    process.stderr.write(`rnctl dashboard could not start: ${reasonText(error)}\n`);
  } finally {
    try { root?.unmount(); } catch { /* renderer may already be gone */ }
    try { renderer?.destroy(); } catch { /* already destroyed */ }
    rpc?.close();
  }
}
