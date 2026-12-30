import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { PluginContext, RpcMethod } from '@rnctl/sdk';
import { describe, expect, it, vi } from 'vitest';
import plugin, { parseAndroidApps, parseIosApps, sqlEntries, readMmkvValue, writeMmkvValue } from './index.js';

vi.mock('@huxinhai/mmkv', () => {
  // Shared backing per store so separate open() calls see the same data.
  const stores = new Map<string, Map<string, string>>();
  class FakeMMKV {
    private readonly data: Map<string, string>;
    constructor(id: string, options?: { rootPath?: string }) {
      const key = `${options?.rootPath ?? ''}/${id}`;
      if (!stores.has(key)) stores.set(key, new Map());
      this.data = stores.get(key)!;
    }
    allKeys(): string[] { return [...this.data.keys()]; }
    getString(key: string): string | null { return this.data.get(key) ?? null; }
    setString(key: string, value: string): void { this.data.set(key, value); }
    removeValueForKey(key: string): void { this.data.delete(key); }
    close(): void { /* noop */ }
  }
  return { MMKV: Object.assign(FakeMMKV, { initialize: () => undefined }) };
});

describe('app parsers', () => {
  it('extracts iOS bundle ids and Android packages', () => {
    expect(parseIosApps([
      '\tCFBundleIdentifier = "com.apple.SpringBoard";',
      '\tCFBundleIdentifier = "com.example.app";',
    ].join('\n'))).toEqual(['com.example.app']);
    expect(parseAndroidApps('package:com.example.app\npackage:com.other\n')).toEqual([
      'com.example.app', 'com.other',
    ]);
  });
});

function iosSetup(container: string) {
  const rpcs = new Map<string, RpcMethod>();
  const exec = vi.fn(async (_command: string, args?: string[]) => ({
    stdout: args?.includes('get_app_container') ? `${container}\n` : '', stderr: '', exitCode: 0,
  }));
  const ctx = {
    bus: { on: vi.fn(), off: vi.fn(), emit: vi.fn(), onAny: vi.fn() },
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    processes: { spawn: vi.fn(), exec, stop: vi.fn(), write: vi.fn(), isRunning: vi.fn() },
    registerRpc: (name: string, method: RpcMethod) => { rpcs.set(name, method); },
    registerCommand: vi.fn(),
  } as unknown as PluginContext;
  return { ctx, rpcs, exec };
}

/** Runs `body` on a temporary iOS container with platform pinned to macOS and backups kept inside it. */
async function withContainer(body: (root: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'rnctl-storage-test-'));
  const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
  vi.stubEnv('HOME', join(root, 'home'));
  try {
    await body(root);
  } finally {
    platform.mockRestore();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
}

describe('plugin-storage', () => {
  it('reads the legacy AsyncStorage manifest from an iOS container', async () => {
    const root = mkdtempSync(join(tmpdir(), 'rnctl-storage-test-'));
    try {
      const manifestDir = join(root, 'Library', 'Application Support', 'com.example.app', 'RCTAsyncLocalStorage_V1');
      mkdirSync(manifestDir, { recursive: true });
      writeFileSync(join(manifestDir, 'manifest.json'), JSON.stringify({ token: 'abc', theme: 'dark' }));

      const rpcs = new Map<string, RpcMethod>();
      const exec = vi.fn(async (command: string) => {
        if (command === 'xcrun') return { stdout: `${root}\n`, stderr: '', exitCode: 0 };
        return { stdout: '', stderr: '', exitCode: 0 };
      });
      const ctx = {
        bus: { on: vi.fn(), off: vi.fn(), emit: vi.fn(), onAny: vi.fn() },
        logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        processes: { spawn: vi.fn(), exec, stop: vi.fn(), write: vi.fn(), isRunning: vi.fn() },
        registerRpc: (name: string, method: RpcMethod) => { rpcs.set(name, method); },
        registerCommand: vi.fn(),
      } as unknown as PluginContext;

      await plugin.setup(ctx);
      const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
      try {
        const sources = await rpcs.get('storage.sources')!.handler({ app: 'com.example.app', platform: 'ios' }) as {
          sources: Array<{ kind: string; path: string; available: boolean }>;
        };
        const manifest = sources.sources.find((source) => source.kind === 'asyncstorage-json');
        expect(manifest?.available).toBe(true);

        const result = await rpcs.get('storage.read')!.handler({
          app: 'com.example.app',
          platform: 'ios',
          source: manifest!.path,
          kind: 'asyncstorage-json',
          limit: 10,
          terminate: false,
        }) as { entries: Array<{ key: string; value: string }> };
        expect(result.entries).toEqual([
          { key: 'token', value: 'abc' },
          { key: 'theme', value: 'dark' },
        ]);
      } finally {
        platformSpy.mockRestore();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('writes and deletes a confirmed key in an iOS AsyncStorage manifest', () => withContainer(async (root) => {
    const path = join(root, 'manifest.json');
    writeFileSync(path, JSON.stringify({ existing: 'yes' }));
    const { ctx, rpcs, exec } = iosSetup(root);
    await plugin.setup(ctx);
    const base = { app: 'com.example.app', platform: 'ios' as const, source: path, kind: 'asyncstorage-json' as const };
    expect(await rpcs.get('storage.write')!.handler({ ...base, key: 'token', value: 'abc', confirm: true }))
      .toMatchObject({ written: true });
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ existing: 'yes', token: 'abc' });
    expect(exec).toHaveBeenCalledWith('xcrun', ['simctl', 'terminate', 'booted', 'com.example.app']);
    expect(await rpcs.get('storage.delete')!.handler({ ...base, key: 'token', confirm: true })).toMatchObject({ deleted: true });
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ existing: 'yes' });
  }));

  it('refuses paths outside the app container', () => withContainer(async (root) => {
    const container = join(root, 'container');
    mkdirSync(container);
    const outside = join(root, 'secret.json');
    writeFileSync(outside, '{"token":"abc"}');
    const { ctx, rpcs } = iosSetup(container);
    await plugin.setup(ctx);
    const base = { app: 'com.example.app', platform: 'ios' as const, source: outside, kind: 'asyncstorage-json' as const };
    const reason = expect.stringContaining('outside');
    expect(await rpcs.get('storage.read')!.handler({ ...base, limit: 5, terminate: false })).toMatchObject({ available: false, reason });
    expect(await rpcs.get('storage.write')!.handler({ ...base, key: 'k', value: 'v', confirm: true })).toMatchObject({ written: false, reason });
    expect(await rpcs.get('storage.delete')!.handler({ ...base, key: 'token', confirm: true })).toMatchObject({ deleted: false, reason });
    expect(readFileSync(outside, 'utf8')).toBe('{"token":"abc"}');
  }));

  it('sees rows still in the WAL and keeps them when editing', () => withContainer(async (root) => {
    const path = join(root, 'RKStorage');
    const app = new DatabaseSync(path);
    app.exec('PRAGMA journal_mode=WAL; CREATE TABLE Storage(key TEXT PRIMARY KEY, value TEXT)');
    app.exec("PRAGMA wal_checkpoint(TRUNCATE); INSERT INTO Storage VALUES('fresh','1')");
    try {
      expect(sqlEntries(path, 10)).toEqual([{ key: 'fresh', value: '1' }]);
      const { ctx, rpcs } = iosSetup(root);
      await plugin.setup(ctx);
      await rpcs.get('storage.write')!.handler({
        app: 'com.example.app', platform: 'ios', source: path, kind: 'asyncstorage-sqlite', key: 'added', value: '2', confirm: true,
      });
      expect(sqlEntries(path, 10).map((entry) => entry.key).sort()).toEqual(['added', 'fresh']);
    } finally {
      app.close();
    }
  }));

  it('lists Android stores and surfaces read failures', async () => {
    const rpcs = new Map<string, RpcMethod>();
    const exec = vi.fn(async (command: string, args?: string[]) => {
      if (command === 'adb' && args?.[0] === 'devices') {
        return { stdout: 'List of devices attached\nemulator-5554\tdevice\n', stderr: '', exitCode: 0 };
      }
      if (args?.includes('find')) {
        return { stdout: '/data/data/com.example.app/databases/probe.db\n', stderr: '', exitCode: 0 };
      }
      if (args?.includes('base64')) return { stdout: '', stderr: 'run-as: package not debuggable', exitCode: 1 };
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    const ctx = {
      bus: { on: vi.fn(), off: vi.fn(), emit: vi.fn(), onAny: vi.fn() },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      processes: { spawn: vi.fn(), exec, stop: vi.fn(), write: vi.fn(), isRunning: vi.fn() },
      registerRpc: (name: string, method: RpcMethod) => { rpcs.set(name, method); },
      registerCommand: vi.fn(),
    } as unknown as PluginContext;
    await plugin.setup(ctx);

    const sources = await rpcs.get('storage.sources')!.handler({ app: 'com.example.app', platform: 'android' }) as {
      sources: Array<{ kind: string; path: string; available: boolean }>;
    };
    expect(sources.sources.map((source) => source.path)).toContain('/data/data/com.example.app/databases/probe.db');

    const read = await rpcs.get('storage.read')!.handler({
      app: 'com.example.app', platform: 'android',
      source: '/data/data/com.example.app/databases/probe.db', kind: 'sqlite', limit: 10, terminate: false,
    }) as { available: boolean; reason?: string };
    expect(read.available).toBe(false);
    expect(read.reason).toContain('not debuggable');
  });

  it('reads arbitrary user tables from a generic SQLite file', () => {
    const root = mkdtempSync(join(tmpdir(), 'rnctl-sqlite-'));
    try {
      const path = join(root, 'items.db');
      const db = new DatabaseSync(path);
      db.exec('CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT)');
      db.exec("INSERT INTO items(name) VALUES('alpha'),('beta')");
      db.close();

      const entries = sqlEntries(path, 10);
      expect(entries).toHaveLength(2);
      expect(entries[0]).toEqual({ key: 'items.id', value: JSON.stringify({ id: 1, name: 'alpha' }) });
      expect(entries[1]?.key).toBe('items.id');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('performs MMKV CRUD through the storage RPCs', () => withContainer(async (root) => {
    const source = join(root, 'default');
    writeFileSync(source, '');
    const { ctx, rpcs } = iosSetup(root);
    await plugin.setup(ctx);
    const base = { app: 'com.example.app', platform: 'ios' as const, source, kind: 'mmkv' as const };

    expect(await rpcs.get('storage.write')!.handler({ ...base, key: 'a', value: '1', confirm: true })).toMatchObject({ written: true });
    expect(await rpcs.get('storage.delete')!.handler({ ...base, key: 'a', confirm: true })).toMatchObject({ deleted: true });
  }));

  it('requires confirmation before MMKV delete', async () => {
    const rpcs = new Map<string, RpcMethod>();
    const ctx = {
      bus: { on: vi.fn(), off: vi.fn(), emit: vi.fn(), onAny: vi.fn() },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      processes: { spawn: vi.fn(), exec: vi.fn(), stop: vi.fn(), write: vi.fn(), isRunning: vi.fn() },
      registerRpc: (name: string, method: RpcMethod) => { rpcs.set(name, method); },
      registerCommand: vi.fn(),
    } as unknown as PluginContext;
    await plugin.setup(ctx);
    const del = await rpcs.get('storage.delete')!.handler({
      app: 'a', platform: 'ios', source: '/tmp/mmkv/default', kind: 'mmkv', key: 'k',
    });
    expect(del).toMatchObject({ deleted: false, reason: expect.stringContaining('Confirmation') });
  });

  it('reports MMKV and full clear as unavailable', async () => {
    const rpcs = new Map<string, RpcMethod>();
    const ctx = {
      bus: { on: vi.fn(), off: vi.fn(), emit: vi.fn(), onAny: vi.fn() },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      processes: { spawn: vi.fn(), exec: vi.fn(), stop: vi.fn(), write: vi.fn(), isRunning: vi.fn() },
      registerRpc: (name: string, method: RpcMethod) => { rpcs.set(name, method); },
      registerCommand: vi.fn(),
    } as unknown as PluginContext;
    await plugin.setup(ctx);
    expect(await rpcs.get('storage.write')!.handler({
      app: 'a', platform: 'ios', source: 's', kind: 'asyncstorage-json', key: 'k', value: 'v', confirm: false,
    })).toMatchObject({ written: false, reason: expect.stringContaining('Confirmation') });
    const cleared = await rpcs.get('storage.clear')!.handler({ app: 'a', source: 's' }) as { available: boolean };
    expect(cleared.available).toBe(false);
  });
});

describe('MMKV value types', () => {
  it('reads numbers and booleans and keeps their type when edited', async () => {
    const { MMKV } = await vi.importActual<typeof import('@huxinhai/mmkv')>('@huxinhai/mmkv');
    const root = mkdtempSync(join(tmpdir(), 'rnctl-mmkv-types-'));
    try {
      MMKV.initialize(root, 4);
      const store = new MMKV('types', { rootPath: root });
      store.setDouble('count', 7);
      store.setBool('on', true);
      store.setString('name', 'x');
      expect(readMmkvValue(store, 'count')).toEqual({ type: 'number', value: '7' });
      expect(readMmkvValue(store, 'on')).toEqual({ type: 'boolean', value: 'true' });
      expect(readMmkvValue(store, 'name')).toEqual({ type: 'string', value: 'x' });
      writeMmkvValue(store, 'count', '9');
      expect(store.getDouble('count', 0)).toBe(9);
      store.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
