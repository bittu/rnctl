import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, posix, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { definePlugin, shellQuote, z, type PluginContext } from '@rnctl/sdk';

export interface StorageApp {
  id: string;
  platform: 'ios' | 'android';
  /** adb serial or simulator UDID the app is installed on. */
  device: string;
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

const KINDS = ['asyncstorage-json', 'asyncstorage-sqlite', 'sqlite', 'mmkv'] as const;
type Kind = StorageSource['kind'];
type Platform = 'ios' | 'android';

/** Files that travel with a store: SQLite keeps recent writes in `-wal`, MMKV its checksum in `.crc`. */
const COMPANIONS: Record<Kind, string[]> = {
  'asyncstorage-json': [],
  'asyncstorage-sqlite': ['-wal'],
  sqlite: ['-wal'],
  mmkv: ['.crc'],
};

/** Decides what a file in an app container is, identically for both platforms. */
export function classifyStore(path: string): Kind | undefined {
  const name = path.split('/').pop() ?? '';
  if (/(-wal|-shm|-journal|\.crc|\.lck|\.lock)$/.test(name)) return undefined;
  if (name === 'manifest.json' && path.includes('RCTAsyncLocalStorage')) return 'asyncstorage-json';
  if (path.includes('/mmkv/')) return name === 'specialCharacter' ? undefined : 'mmkv';
  if (/RKStorage|AsyncStorage|async-storage/i.test(path) && !/\.(json|xml)$/.test(name)) return 'asyncstorage-sqlite';
  if (/\.(db|sqlite|sqlite3)$/.test(name) || /\/databases\/[^/]+$/.test(path)) return 'sqlite';
  return undefined;
}

/** Lists app files, skipping caches, which are large and never hold app state. */
function walkFiles(root: string, max = 500): string[] {
  const found: string[] = [];
  const visit = (dir: string, depth: number): void => {
    if (depth > 6 || found.length >= max || !existsSync(dir)) return;
    for (const entry of readdirSync(dir)) {
      if (entry === 'Caches' || entry === 'tmp' || entry === 'SystemData') continue;
      const path = join(dir, entry);
      try {
        if (statSync(path).isDirectory()) visit(path, depth + 1);
        else found.push(path);
      } catch { /* unreadable entry */ }
    }
  };
  visit(root, 0);
  return found;
}

const TABLES = ['Storage', 'catalystLocalStorage'];

export function sqlEntries(path: string, limit: number): StorageEntry[] {
  const scratch = mkdtempSync(join(tmpdir(), 'rnctl-storage-'));
  try {
    const copy = join(scratch, 'store.sqlite');
    copyFileSync(path, copy);
    if (existsSync(`${path}-wal`)) copyFileSync(`${path}-wal`, `${copy}-wal`);
    // Opened read-write so SQLite can replay the WAL; this is a throwaway copy.
    const db = new DatabaseSync(copy);
    try {
      for (const table of TABLES) {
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
        const rows = db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}" LIMIT ?`).all(limit) as Array<Record<string, unknown>>;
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

/** Inserts or removes one AsyncStorage row, folding the WAL back so a single file holds the result. */
function editSqlite(path: string, key: string, value: string | null): void {
  const db = new DatabaseSync(path);
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>;
    const table = TABLES.find((candidate) => tables.some((item) => item.name === candidate));
    if (!table) throw new Error('This database is not an AsyncStorage store; editing it is not supported');
    if (value === null) {
      db.prepare(`DELETE FROM ${table} WHERE key = ?`).run(key);
    } else {
      const changed = db.prepare(`UPDATE ${table} SET value = ? WHERE key = ?`).run(value, key).changes;
      if (!changed) db.prepare(`INSERT INTO ${table} (key, value) VALUES (?, ?)`).run(key, value);
    }
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } finally {
    db.close();
  }
}

interface MmkvValues {
  getString(key: string): string | null;
  getDouble(key: string, defaultValue?: number): number;
  getBool(key: string, defaultValue?: boolean): boolean;
  setString(key: string, value: string): boolean;
  setDouble(key: string, value: number): boolean;
  setBool(key: string, value: boolean): boolean;
}

/** MMKV stores no types, so numbers and booleans are recognised by not decoding as text. */
export function readMmkvValue(store: MmkvValues, key: string): { type: 'string' | 'number' | 'boolean'; value: string } {
  const text = store.getString(key);
  if (text) return { type: 'string', value: text };
  const number = store.getDouble(key, Number.NaN);
  if (!Number.isNaN(number)) return { type: 'number', value: String(number) };
  if (store.getBool(key, false)) return { type: 'boolean', value: 'true' };
  return { type: 'string', value: '' };
}

/** Keeps a key's type when editing it, so the app's getNumber/getBoolean still work. */
export function writeMmkvValue(store: MmkvValues, key: string, value: string): void {
  const { type } = readMmkvValue(store, key);
  if (type === 'number' && value.trim() !== '' && Number.isFinite(Number(value))) store.setDouble(key, Number(value));
  else if (type === 'boolean' && (value === 'true' || value === 'false')) store.setBool(key, value === 'true');
  else writeMmkvValue(store, key, value);
}

export default definePlugin({
  name: '@rnctl/plugin-storage',
  version: '0.4.0',
  description: 'Inspect and edit AsyncStorage, SQLite and MMKV in app containers',
  async setup(ctx: PluginContext) {
    const androidSerials = async (): Promise<string[]> => {
      const { stdout } = await ctx.processes.exec('adb', ['devices']);
      return stdout.split('\n').slice(1).flatMap((line) => {
        const [serial, state] = line.trim().split(/\s+/);
        return serial && state === 'device' ? [serial] : [];
      });
    };

    const bootedSimulators = async (): Promise<string[]> => {
      const { stdout } = await ctx.processes.exec('xcrun', ['simctl', 'list', 'devices', '-j']);
      const parsed = JSON.parse(stdout) as { devices?: Record<string, Array<{ udid?: string; state?: string }>> };
      return Object.values(parsed.devices ?? {}).flat()
        .flatMap((device) => (device.state === 'Booted' && device.udid ? [device.udid] : []));
    };

    const resolveDevice = async (platform: Platform, device?: string): Promise<string> => {
      if (platform === 'ios') {
        if (process.platform !== 'darwin') throw new Error('iOS storage requires macOS');
        return device ?? 'booted';
      }
      if (device) return device;
      const serials = await androidSerials();
      if (serials.length === 0) throw new Error('No adb device');
      if (serials.length > 1) throw new Error(`Several Android devices are connected; choose one of ${serials.join(', ')}`);
      return serials[0]!;
    };

    const must = async (command: string, args: string[]): Promise<string> => {
      const result = await ctx.processes.exec(command, args);
      if (result.exitCode !== 0) {
        throw new Error((result.stderr || result.stdout).trim().split('\n')[0] || `${command} ${args.join(' ')} failed`);
      }
      return result.stdout;
    };

    /** Runs a command as the app itself; only debuggable builds allow this. */
    const runAs = (device: string, app: string, ...command: string[]): Promise<string> =>
      must('adb', ['-s', device, 'shell', 'run-as', app, ...command]);

    const iosContainer = async (device: string, app: string): Promise<string> => {
      const root = (await must('xcrun', ['simctl', 'get_app_container', device, app, 'data'])).trim();
      if (!root) throw new Error(`${app} is not installed on the simulator`);
      return root;
    };

    /** Refuses any path outside the app's own container, so this API cannot touch other files. */
    const confine = async (platform: Platform, device: string, app: string, source: string): Promise<string> => {
      const denied = new Error('The storage path is outside this app\'s container');
      if (platform === 'ios') {
        const root = realpathSync(await iosContainer(device, app));
        const actual = realpathSync(source);
        if (!actual.startsWith(root + sep)) throw denied;
        return actual;
      }
      const path = posix.normalize(source);
      if (![`/data/data/${app}/`, `/data/user/0/${app}/`].some((root) => path.startsWith(root))) throw denied;
      return path;
    };

    const terminateApp = async (app: string, platform: Platform, device: string): Promise<void> => {
      try {
        if (platform === 'ios') await ctx.processes.exec('xcrun', ['simctl', 'terminate', device, app]);
        else await ctx.processes.exec('adb', ['-s', device, 'shell', 'am', 'force-stop', app]);
      } catch { /* app may not be running */ }
    };

    const remoteExists = async (device: string, app: string, path: string): Promise<boolean> => {
      const result = await ctx.processes.exec('adb', ['-s', device, 'shell', 'run-as', app, 'ls', shellQuote(path)]);
      return result.exitCode === 0;
    };

    /** Copies a store (and its companions) into `scratch`. base64 keeps binary intact through adb. */
    const checkout = async (
      platform: Platform, device: string, app: string, source: string, kind: Kind, scratch: string,
    ): Promise<string> => {
      const local = join(scratch, basename(source));
      for (const suffix of ['', ...COMPANIONS[kind]]) {
        if (platform === 'ios') {
          if (!suffix || existsSync(source + suffix)) copyFileSync(source + suffix, local + suffix);
        } else if (!suffix || await remoteExists(device, app, source + suffix)) {
          const encoded = await runAs(device, app, 'base64', shellQuote(source + suffix));
          writeFileSync(local + suffix, Buffer.from(encoded, 'base64'));
        }
      }
      return local;
    };

    /** Android only: puts edited files back, and drops a WAL that no longer matches the database. */
    const checkin = async (device: string, app: string, source: string, kind: Kind, local: string): Promise<void> => {
      for (const suffix of ['', ...COMPANIONS[kind]]) {
        if (!existsSync(local + suffix)) {
          if (suffix === '-wal') await runAs(device, app, 'rm', '-f', shellQuote(`${source}-wal`), shellQuote(`${source}-shm`));
          continue;
        }
        const staged = `/data/local/tmp/rnctl-${process.pid}-${Date.now()}`;
        try {
          await must('adb', ['-s', device, 'push', local + suffix, staged]);
          await must('adb', ['-s', device, 'shell', 'chmod', '644', staged]);
          await runAs(device, app, 'cp', staged, shellQuote(source + suffix));
        } finally {
          await ctx.processes.exec('adb', ['-s', device, 'shell', 'rm', '-f', staged]);
        }
      }
    };

    const backup = (local: string, kind: Kind): void => {
      const dir = join(homedir(), '.rnctl', 'backups');
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const target = join(dir, `${Date.now()}-${basename(local)}`);
      for (const suffix of ['', ...COMPANIONS[kind]]) {
        if (!existsSync(local + suffix)) continue;
        copyFileSync(local + suffix, target + suffix);
        chmodSync(target + suffix, 0o600);
      }
    };

    // MMKV is opened through the real Tencent core so the on-disk format is never hand-rolled.
    const openMmkv = async (path: string, cryptKey?: string) => {
      const { MMKV } = await import('@huxinhai/mmkv');
      const root = dirname(path);
      MMKV.initialize(root, 4);
      return new MMKV(basename(path), { rootPath: root, cryptKey });
    };

    const readLocal = async (local: string, kind: Kind, limit: number, cryptKey?: string): Promise<StorageEntry[]> => {
      if (kind === 'mmkv') {
        try {
          const store = await openMmkv(local, cryptKey);
          const entries = store.allKeys().slice(0, limit).map((key) => ({ key, value: readMmkvValue(store, key).value }));
          store.close();
          return entries;
        } catch (error) {
          throw new Error(`MMKV store could not be opened — if it is encrypted, supply the key: ${String(error)}`);
        }
      }
      if (kind === 'asyncstorage-json') {
        const parsed = JSON.parse(readFileSync(local, 'utf8')) as Record<string, string | null>;
        return Object.entries(parsed).slice(0, limit)
          // Large values live in separate files and appear as null in the manifest.
          .map(([key, value]) => ({ key, value: value ?? '(stored outside the manifest)' }));
      }
      return sqlEntries(local, limit);
    };

    /** Stops the app, backs the store up, applies one change and writes it back. */
    const mutate = async (
      input: { app: string; platform: Platform; device?: string; source: string; kind: Kind; cryptKey?: string },
      key: string,
      value: string | null,
    ): Promise<void> => {
      const { app, platform, kind, cryptKey } = input;
      const device = await resolveDevice(platform, input.device);
      const source = await confine(platform, device, app, input.source);
      await terminateApp(app, platform, device);
      const scratch = mkdtempSync(join(tmpdir(), 'rnctl-storage-write-'));
      try {
        const copy = await checkout(platform, device, app, source, kind, scratch);
        backup(copy, kind);
        // A simulator's files are local, so edit them in place and let SQLite manage its own WAL.
        const local = platform === 'ios' ? source : copy;
        if (kind === 'mmkv') {
          const store = await openMmkv(local, cryptKey);
          if (value === null) store.removeValueForKey(key);
          else store.setString(key, value);
          store.close();
        } else if (kind === 'asyncstorage-json') {
          const parsed = JSON.parse(readFileSync(local, 'utf8')) as Record<string, string>;
          if (value === null) delete parsed[key];
          else parsed[key] = value;
          writeFileSync(local, JSON.stringify(parsed));
        } else {
          editSqlite(local, key, value);
        }
        if (platform === 'android') await checkin(device, app, source, kind, local);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    };

    ctx.registerRpc('storage.apps', {
      inputSchema: z.object({}),
      handler: async () => {
        // Each device is asked separately, so one that stops answering cannot hide the others.
        const list = async (platform: 'ios' | 'android', device: string): Promise<StorageApp[]> => {
          try {
            const { stdout } = platform === 'ios'
              ? await ctx.processes.exec('xcrun', ['simctl', 'listapps', device], { timeoutMs: 20_000 })
              : await ctx.processes.exec('adb', ['-s', device, 'shell', 'pm', 'list', 'packages', '-3'], { timeoutMs: 15_000 });
            const ids = platform === 'ios' ? parseIosApps(stdout) : parseAndroidApps(stdout);
            return ids.map((id) => ({ id, platform, device }));
          } catch {
            return [];
          }
        };
        const simulators = process.platform === 'darwin' ? await bootedSimulators().catch(() => []) : [];
        const serials = await androidSerials().catch(() => []);
        const apps = (await Promise.all([
          ...simulators.map((device) => list('ios', device)),
          ...serials.map((device) => list('android', device)),
        ])).flat();
        const info = ctx.getRpc?.('project.info');
        const project = await Promise.resolve(info?.handler(info.inputSchema.parse({}))).catch(() => undefined) as
          { appIds?: Record<string, string> } | undefined;
        const own = (app: StorageApp): boolean => {
          const id = project?.appIds?.[app.platform];
          return Boolean(id) && (app.id === id || app.id.startsWith(`${id}.`));
        };
        // The project's own app is what the developer came for, so it leads the list.
        return { apps: apps.sort((left, right) => Number(own(right)) - Number(own(left))) };
      },
    });

    const target = {
      // Both values reach a device shell, so the app id is restricted to identifier characters.
      app: z.string().regex(/^[A-Za-z0-9_.-]+$/),
      platform: z.enum(['ios', 'android']),
      device: z.string().optional(),
    };

    ctx.registerRpc('storage.sources', {
      inputSchema: z.object(target),
      handler: async ({ app, platform, device }) => {
        let files: string[];
        if (platform === 'ios') {
          if (process.platform !== 'darwin') return { sources: [] };
          files = walkFiles(await iosContainer(await resolveDevice(platform, device), app));
        } else {
          const root = `/data/data/${app}`;
          const listing = await runAs(await resolveDevice(platform, device), app,
            'find', root, '-maxdepth', '6', '-type', 'f', '-not', '-path', `'*/cache/*'`);
          files = listing.split('\n').map((line) => line.trim()).filter(Boolean);
        }
        const sources: StorageSource[] = files.flatMap((path) => {
          const kind = classifyStore(path);
          return kind ? [{ id: path, kind, path, available: true }] : [];
        });
        return { sources };
      },
    });

    const store = { ...target, source: z.string(), kind: z.enum(KINDS), cryptKey: z.string().optional() };

    ctx.registerRpc('storage.read', {
      inputSchema: z.object({
        ...store,
        limit: z.number().int().positive().default(100),
        /** Reading works on a copy, so the app is left running unless asked otherwise. */
        terminate: z.boolean().default(false),
      }),
      handler: async ({ app, platform, device, source, kind, limit, terminate, cryptKey }) => {
        const scratch = mkdtempSync(join(tmpdir(), 'rnctl-storage-'));
        try {
          const serial = await resolveDevice(platform, device);
          const path = await confine(platform, serial, app, source);
          if (terminate) await terminateApp(app, platform, serial);
          const local = await checkout(platform, serial, app, path, kind, scratch);
          return { available: true, entries: await readLocal(local, kind, limit, cryptKey) };
        } catch (error) {
          return { available: false, reason: error instanceof Error ? error.message : String(error), entries: [] };
        } finally {
          rmSync(scratch, { recursive: true, force: true });
        }
      },
    });

    ctx.registerRpc('storage.write', {
      inputSchema: z.object({ ...store, key: z.string(), value: z.string(), confirm: z.boolean().default(false) }),
      handler: async ({ key, value, confirm, ...input }) => {
        if (!confirm) return { written: false, reason: 'Confirmation required: pass confirm: true' };
        try {
          await mutate(input, key, value);
          return { written: true, key };
        } catch (error) {
          return { written: false, reason: error instanceof Error ? error.message : String(error) };
        }
      },
    });

    ctx.registerRpc('storage.delete', {
      inputSchema: z.object({ ...store, key: z.string(), confirm: z.boolean().default(false) }),
      handler: async ({ key, confirm, ...input }) => {
        if (!confirm) return { deleted: false, reason: 'Confirmation required: pass confirm: true' };
        try {
          await mutate(input, key, null);
          return { deleted: true, key };
        } catch (error) {
          return { deleted: false, reason: error instanceof Error ? error.message : String(error) };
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
