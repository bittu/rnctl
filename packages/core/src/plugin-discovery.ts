import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { extname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { RnctlPlugin } from '@rnctl/sdk';

const LOCAL_EXTENSIONS = new Set(['.ts', '.mts', '.mjs', '.js']);
const CONFIG_FILES = ['rnctl.config.ts', 'rnctl.config.mts', 'rnctl.config.mjs', 'rnctl.config.js'];

const ownSdk = import.meta.resolve('@rnctl/sdk');

// Project plugins import the SDK, which the app itself rarely installs; fall back to rnctl's copy.
registerHooks({
  resolve(specifier, context, next) {
    try {
      const resolved = next(specifier, context);
      // Local TypeScript plugins are ES modules even when the app's package.json does not say so.
      return /\/(\.rnctl\/plugins\/[^/]+|rnctl\.config)\.ts$/.test(resolved.url)
        ? { ...resolved, format: 'module-typescript' }
        : resolved;
    } catch (error) {
      if (specifier === '@rnctl/sdk') return { url: ownSdk, shortCircuit: true };
      throw error;
    }
  },
});

function isPlugin(value: unknown): value is RnctlPlugin {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<RnctlPlugin>;
  return typeof candidate.name === 'string' && typeof candidate.setup === 'function';
}

async function loadModule(target: string, warn = false): Promise<RnctlPlugin[]> {
  try {
    let file = target;
    if (statSync(target).isDirectory()) {
      const pkg = JSON.parse(readFileSync(join(target, 'package.json'), 'utf8')) as { main?: string };
      file = join(target, pkg.main ?? 'index.js');
    }
    const module = await import(pathToFileURL(file).href) as { default?: unknown };
    return isPlugin(module.default) ? [module.default] : [];
  } catch (error) {
    if (warn) console.warn(`[rnctl] could not load plugin ${target}: ${String(error)}`);
    return [];
  }
}

async function loadLocal(cwd: string): Promise<RnctlPlugin[]> {
  let entries: string[];
  try {
    entries = readdirSync(join(cwd, '.rnctl', 'plugins'));
  } catch {
    return [];
  }
  const found: RnctlPlugin[] = [];
  for (const name of entries.sort()) {
    if (!LOCAL_EXTENSIONS.has(extname(name))) continue;
    found.push(...await loadModule(join(cwd, '.rnctl', 'plugins', name), true));
  }
  return found;
}

async function loadConfig(cwd: string): Promise<RnctlPlugin[]> {
  const file = CONFIG_FILES.map((name) => join(cwd, name)).find(existsSync);
  if (!file) return [];
  let exported: unknown;
  try {
    exported = (await import(pathToFileURL(file).href) as { default?: unknown }).default;
  } catch (error) {
    console.warn(`[rnctl] could not load ${file}: ${String(error)}`);
    return [];
  }
  const entries: unknown[] = Array.isArray(exported) ? exported
    : exported && typeof exported === 'object' && Array.isArray((exported as { plugins?: unknown }).plugins)
      ? (exported as { plugins: unknown[] }).plugins
      : [];
  const found: RnctlPlugin[] = [];
  for (const entry of entries) {
    if (isPlugin(entry)) { found.push(entry); continue; }
    if (typeof entry !== 'string') continue;
    const target = entry.startsWith('.') || entry.startsWith('/')
      ? resolve(cwd, entry)
      : join(cwd, 'node_modules', entry);
    found.push(...await loadModule(target, true));
  }
  return found;
}

/** Discovers plugins from node_modules, ./.rnctl/plugins/* and rnctl.config.* in a project. */
export async function discoverPlugins(cwd: string = process.cwd()): Promise<RnctlPlugin[]> {
  const modules = join(cwd, 'node_modules');
  let entries: string[];
  try {
    entries = readdirSync(modules);
  } catch {
    entries = [];
  }

  const found: RnctlPlugin[] = [];
  for (const entry of entries) {
    if (entry.startsWith('rnctl-plugin-')) {
      found.push(...await loadModule(join(modules, entry)));
      continue;
    }
    if (!entry.startsWith('@')) continue;
    let scoped: string[];
    try {
      scoped = readdirSync(join(modules, entry));
    } catch {
      continue;
    }
    for (const name of scoped) {
      if (name.startsWith('rnctl-plugin-')) found.push(...await loadModule(join(modules, entry, name)));
    }
  }

  found.push(...await loadLocal(cwd));
  found.push(...await loadConfig(cwd));

  const seen = new Set<string>();
  return found.filter((plugin) => !seen.has(plugin.name) && Boolean(seen.add(plugin.name)));
}
