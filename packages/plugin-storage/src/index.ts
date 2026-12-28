import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { definePlugin, z, type PluginContext } from '@rnctl/sdk';

export interface StorageApp {
  id: string;
  platform: 'ios' | 'android';
}

export interface StorageSource {
  id: string;
  kind: 'asyncstorage-json' | 'asyncstorage-sqlite' | 'sqlite' | 'mmkv';
  path: string;
  available: boolean;
  reason?: string;
}

export interface StorageEntry {
  key: string;
  value: string;
}

/** Extracts bundle identifiers from `simctl listapps` plist output. */
export function parseIosApps(output: string): string[] {
  const ids = new Set<string>();
  for (const line of output.split('\n')) {
    const match = line.match(/"?CFBundleIdentifier"?\s*=\s*"([^"]+)"/);
    if (match && !match[1].startsWith('com.apple.')) ids.add(match[1]);
  }
  return [...ids];
}

export function parseAndroidApps(output: string): string[] {
  return output.split('\n')
    .map((line) => line.trim().replace(/^package:/, ''))
    .filter((line) => line.includes('.'));
}

function walkFiles(root: string, suffix: string, max = 200): string[] {
  const found: string[] = [];
  const visit = (dir: string, depth: number): void => {
    if (depth > 5 || found.length >= max || !existsSync(dir)) return;
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      try {
        if (statSync(path).isDirectory()) visit(path, depth + 1);
        else if (path.endsWith(suffix)) found.push(path);
      } catch { /* unreadable entry */ }
    }
  };
  visit(root, 0);
  return found;
}

export function sqlEntries(path: string, limit: number): StorageEntry[] {
  const scratch = mkdtempSync(join(tmpdir(), 'rnctl-storage-'));
  try {
    const copy = join(scratch, 'store.sqlite');
    copyFileSync(path, copy);
    const db = new DatabaseSync(copy, { readOnly: true });
    try {
      for (const table of ['Storage', 'catalystLocalStorage']) {
        try {
          const rows = db.prepare(`SELECT key, value FROM ${table} LIMIT ?`).all(limit) as Array<{ key: string; value: string }>;
          return rows.map((row) => ({ key: String(row.key), value: String(row.value) }));
        } catch { /* try next known table */ }
      }
      // Generic SQLite stores: surface every user table so arbitrary .db files are readable.
      const tables = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
      ).all() as Array<{ name: string }>;
      const entries: StorageEntry[] = [];
      for (const { name } of tables) {
        const rows = db.prepare(`SELECT * FROM "${name}" LIMIT ?`).all(limit) as Array<Record<string, unknown>>;
        for (const row of rows) {
          const columns = Object.keys(row);
          entries.push({ key: `${name}.${columns[0] ?? 'row'}`, value: JSON.stringify(row) });
          if (entries.length >= limit) break;
        }
        if (entries.length >= limit) break;
      }
      return entries;
    } finally {
      db.close();
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export default definePlugin({
  name: '@rnctl/plugin-storage',
  version: '0.3.1',
  description: 'Read AsyncStorage and SQLite from app containers',
  async setup(ctx: PluginContext) {
    // shortcut: MMKV and write-back are unsupported; encrypted MMKV needs an app-provided key.
    const firstDevice = async (): Promise<string | undefined> => {
      const { stdout } = await ctx.processes.exec('adb', ['devices', '-l']);
      return stdout.split('\n').slice(1).map((line) => line.trim().split(/\s+/)[0]).find(Boolean);
    };

    const terminateApp = async (app: string, platform: 'ios' | 'android', device?: string): Promise<void> => {
      try {
        if (platform === 'ios' && process.platform === 'darwin') {
          await ctx.processes.exec('xcrun', ['simctl', 'terminate', 'booted', app]);
        } else if (platform === 'android' && device) {
          await ctx.processes.exec('adb', ['-s', device, 'shell', 'am', 'force-stop', app]);
        }
      } catch { /* app may not be running */ }
    };

    const backup = (path: string): string => {
      const dir = join(homedir(), '.rnctl', 'backups');
      mkdirSync(dir, { recursive: true });
      const target = join(dir, `${Date.now()}-${path.split(/[\\/]/).pop() ?? 'store'}`);
      copyFileSync(path, target);
      return target;
    };

    ctx.registerRpc('storage.apps', {
      inputSchema: z.object({}),
      handler: async () => {
        const apps: StorageApp[] = [];
        if (process.platform === 'darwin') {
          try {
            const { stdout } = await ctx.processes.exec('xcrun', ['simctl', 'listapps', 'booted']);
            apps.push(...parseIosApps(stdout).map((id) => ({ id, platform: 'ios' as const })));
          } catch { /* no booted simulator */ }
        }
        try {
          const { stdout } = await ctx.processes.exec('adb', ['shell', 'pm', 'list', 'packages', '-3']);
          apps.push(...parseAndroidApps(stdout).map((id) => ({ id, platform: 'android' as const })));
        } catch { /* no adb device */ }
        return { apps };
      },
    });

    ctx.registerRpc('storage.sources', {
      inputSchema: z.object({ app: z.string(), platform: z.enum(['ios', 'android']) }),
      handler: async ({ app, platform }) => {
        const sources: StorageSource[] = [];
        if (platform === 'ios') {
          if (process.platform !== 'darwin') return { sources };
          const { stdout } = await ctx.processes.exec('xcrun', ['simctl', 'get_app_container', 'booted', app, 'data']);
          const root = stdout.trim();
          const legacy = join(root, 'Library', 'Application Support', app, 'RCTAsyncLocalStorage_V1', 'manifest.json');
          if (existsSync(legacy)) sources.push({ id: legacy, kind: 'asyncstorage-json', path: legacy, available: true });
          for (const path of walkFiles(join(root, 'Library', 'Application Support', 'async-storage'), '.sqlite')) {
            sources.push({ id: path, kind: 'asyncstorage-sqlite', path, available: true });
          }
          for (const path of walkFiles(join(root, 'Documents', 'mmkv'), '.default')) {
            sources.push({ id: path, kind: 'mmkv', path, available: true });
          }
          for (const path of walkFiles(join(root, 'Documents'), '.db')) {
            sources.push({ id: path, kind: 'sqlite', path, available: true });
          }
          return { sources };
        }

        const device = await firstDevice();
        if (!device) return { sources };
        const { stdout } = await ctx.processes.exec('adb', ['-s', device, 'shell', 'run-as', app, 'ls', '-R', `/data/data/${app}`]);
        // `ls -R` prints directory headers ending in ':' followed by that directory's entries.
        const remote: string[] = [];
        let directory = '';
        for (const raw of stdout.split('\n')) {
          const line = raw.trim();
          if (!line) continue;
          if (line.endsWith(':')) { directory = line.slice(0, -1); continue; }
          if (line === '.' || line === '..') continue;
          remote.push(join(directory, line));
        }
        for (const path of remote) {
          if (path.endsWith('AsyncStorage') || path.endsWith('RKStorage')) {
            sources.push({ id: path, kind: 'asyncstorage-sqlite', path, available: true });
          } else if (path.includes('async-storage') && path.endsWith('.sqlite')) {
            sources.push({ id: path, kind: 'asyncstorage-sqlite', path, available: true });
          } else if (path.includes('/mmkv/')) {
            sources.push({ id: path, kind: 'mmkv', path, available: true });
          } else if (path.endsWith('.db')) {
            sources.push({ id: path, kind: 'sqlite', path, available: true });
          }
        }
        return { sources };
      },
    });

    // MMKV is opened through the real Tencent core so the on-disk format is never hand-rolled.
    const openMmkv = async (path: string, cryptKey?: string) => {
      const { MMKV } = await import('@huxinhai/mmkv');
      const root = dirname(path);
      MMKV.initialize(root, 4);
      return new MMKV(basename(path), { rootPath: root, cryptKey });
    };

    ctx.registerRpc('storage.read', {
      inputSchema: z.object({
        app: z.string(),
        platform: z.enum(['ios', 'android']),
        source: z.string(),
        kind: z.enum(['asyncstorage-json', 'asyncstorage-sqlite', 'sqlite', 'mmkv']),
        limit: z.number().int().positive().default(100),
        terminate: z.boolean().default(true),
        cryptKey: z.string().optional(),
      }),
      handler: async ({ app, platform, source, kind, limit, terminate, cryptKey }) => {
        if (kind === 'mmkv') {
          try {
            const store = await openMmkv(source, cryptKey);
            const entries = store.allKeys().slice(0, limit).map((key) => ({ key, value: store.getString(key) ?? '' }));
            store.close();
            return { available: true, entries };
          } catch (error) {
            return {
              available: false,
              reason: `MMKV store could not be opened — if it is encrypted, supply the key: ${String(error)}`,
              entries: [],
            };
          }
        }
        try {
          if (terminate) await terminateApp(app, platform, platform === 'android' ? await firstDevice() : undefined);
          if (kind === 'asyncstorage-json') {
            const parsed = JSON.parse(readFileSync(source, 'utf8')) as Record<string, string>;
            return {
              available: true,
              entries: Object.entries(parsed).slice(0, limit).map(([key, value]) => ({ key, value })),
            };
          }
          if (platform === 'ios') {
            return { available: true, entries: sqlEntries(source, limit) };
          }
          const device = await firstDevice();
          if (!device) return { available: false, reason: 'No adb device', entries: [] };
          const scratch = mkdtempSync(join(tmpdir(), 'rnctl-storage-'));
          try {
            const staged = `/sdcard/rnctl-storage-${Date.now()}`;
            const copy = await ctx.processes.exec('adb', ['-s', device, 'shell', 'run-as', app, 'cp', source, staged]);
            if (copy.exitCode !== 0) {
              return { available: false, reason: (copy.stderr || copy.stdout).trim() || 'run-as cp failed', entries: [] };
            }
            const local = join(scratch, 'store.sqlite');
            const pulled = await ctx.processes.exec('adb', ['-s', device, 'pull', staged, local]);
            await ctx.processes.exec('adb', ['-s', device, 'shell', 'rm', '-f', staged]);
            if (pulled.exitCode !== 0 || !existsSync(local)) {
              return { available: false, reason: (pulled.stderr || pulled.stdout).trim() || 'adb pull failed', entries: [] };
            }
            return { available: true, entries: sqlEntries(local, limit) };
          } finally {
            rmSync(scratch, { recursive: true, force: true });
          }
        } catch (error) {
          return { available: false, reason: String(error), entries: [] };
        }
      },
    });

    ctx.registerRpc('storage.write', {
      inputSchema: z.object({
        app: z.string(),
        platform: z.enum(['ios', 'android']),
        source: z.string(),
        kind: z.enum(['asyncstorage-json', 'asyncstorage-sqlite', 'sqlite', 'mmkv']),
        key: z.string(),
        value: z.string(),
        confirm: z.boolean().default(false),
        cryptKey: z.string().optional(),
      }),
      handler: async ({ app, platform, source, kind, key, value, confirm, cryptKey }) => {
        if (!confirm) return { written: false, reason: 'Confirmation required: pass confirm: true' };
        if (kind === 'mmkv') {
          try {
            const store = await openMmkv(source, cryptKey);
            store.setString(key, value);
            store.close();
            return { written: true };
          } catch (error) {
            return { written: false, reason: `MMKV store could not be opened — if it is encrypted, supply the key: ${String(error)}` };
          }
        }

        const scratch = mkdtempSync(join(tmpdir(), 'rnctl-storage-write-'));
        const local = join(scratch, 'store');
        try {
          const device = platform === 'android' ? await firstDevice() : undefined;
          if (platform === 'android' && !device) return { written: false, reason: 'No adb device' };
          await terminateApp(app, platform, device);

          if (platform === 'android') {
            const staged = `/sdcard/rnctl-storage-write-${Date.now()}`;
            await ctx.processes.exec('adb', ['-s', device!, 'shell', 'run-as', app, 'cp', source, staged]);
            await ctx.processes.exec('adb', ['-s', device!, 'pull', staged, local]);
            const pulled = `${local}.pulled`;
            copyFileSync(local, pulled);
            await ctx.processes.exec('adb', ['-s', device!, 'shell', 'rm', '-f', staged]);
          } else {
            copyFileSync(source, local);
          }
          backup(platform === 'ios' ? source : local);

          if (kind === 'asyncstorage-json') {
            const parsed = JSON.parse(readFileSync(local, 'utf8')) as Record<string, string>;
            parsed[key] = value;
            writeFileSync(local, JSON.stringify(parsed));
          } else {
            const db = new DatabaseSync(local);
            try {
              const table = ['Storage', 'catalystLocalStorage'].find((name) => {
                try {
                  db.prepare(`SELECT 1 FROM ${name} LIMIT 1`).get();
                  return true;
                } catch {
                  return false;
                }
              });
              if (!table) return { written: false, reason: 'Unknown SQLite schema' };
              db.prepare(`INSERT INTO ${table} (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
                .run(key, value);
            } finally {
              db.close();
            }
          }

          if (platform === 'android') {
            const staged = `/sdcard/rnctl-storage-write-${Date.now()}-out`;
            await ctx.processes.exec('adb', ['-s', device!, 'push', local, staged]);
            await ctx.processes.exec('adb', ['-s', device!, 'shell', 'run-as', app, 'cp', staged, source]);
            await ctx.processes.exec('adb', ['-s', device!, 'shell', 'rm', '-f', staged]);
          } else {
            copyFileSync(local, source);
          }
          return { written: true, key };
        } catch (error) {
          return { written: false, reason: String(error) };
        } finally {
          rmSync(scratch, { recursive: true, force: true });
        }
      },
    });

    ctx.registerRpc('storage.delete', {
      inputSchema: z.object({
        app: z.string(),
        platform: z.enum(['ios', 'android']),
        source: z.string(),
        kind: z.enum(['asyncstorage-json', 'asyncstorage-sqlite', 'sqlite', 'mmkv']),
        key: z.string(),
        confirm: z.boolean().default(false),
        cryptKey: z.string().optional(),
      }),
      handler: async ({ source, kind, key, confirm, cryptKey }) => {
        if (!confirm) return { deleted: false, reason: 'Confirmation required: pass confirm: true' };
        try {
          if (kind === 'mmkv') {
            const store = await openMmkv(source, cryptKey);
            store.removeValueForKey(key);
            store.close();
            return { deleted: true, key };
          }
          if (kind === 'asyncstorage-json') {
            const parsed = JSON.parse(readFileSync(source, 'utf8')) as Record<string, string>;
            delete parsed[key];
            writeFileSync(source, JSON.stringify(parsed));
            return { deleted: true, key };
          }
          return { deleted: false, reason: 'Delete is supported for MMKV and AsyncStorage JSON only' };
        } catch (error) {
          return { deleted: false, reason: String(error) };
        }
      },
    });

    ctx.registerRpc('storage.clear', {
      inputSchema: z.object({ app: z.string(), source: z.string() }),
      handler: async () => ({
        available: false,
        reason: 'Clearing a whole store is not supported; use storage.write to change a key',
      }),
    });
  },
});
