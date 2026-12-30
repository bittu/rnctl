import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const packages = fileURLToPath(new URL('../../', import.meta.url));

const sources = (name: string): string => readdirSync(`${packages}${name}/src`, { recursive: true, encoding: 'utf8' })
  .filter((file) => /\.tsx?$/.test(file) && !file.includes('.test.'))
  .map((file) => readFileSync(`${packages}${name}/src/${file}`, 'utf8'))
  .join('\n');

const registered = new Set(readdirSync(packages)
  .filter((name) => name === 'core' || name === 'cli' || name.startsWith('plugin-'))
  .flatMap((name) => [...sources(name).matchAll(/(?:registerRpc|\.register)\(\s*'([\w.-]+)'/g)].map((match) => match[1]!)));

// These two names are chosen at registration time, so the scan above cannot see them.
for (const method of ['metro.runIos', 'metro.runAndroid']) {
  if (sources('plugin-metro').includes(`'${method}'`)) registered.add(method);
}

/** Any quoted `namespace.method` whose namespace some package registers: a call, however it is dispatched. */
const namespaces = [...new Set([...registered].map((method) => method.split('.')[0]))].join('|');
const called = (name: string): string[] => [...new Set(
  [...sources(name).matchAll(new RegExp(`'((?:${namespaces})\\.[a-zA-Z][\\w.]*)'`, 'g'))].map((match) => match[1]!),
)];

describe('dashboard RPC contract', () => {
  it.each(['tui', 'web'])('every method the %s dashboard calls is registered', (dashboard) => {
    const methods = called(dashboard);
    expect(methods.length).toBeGreaterThan(20);
    expect(methods.filter((method) => !registered.has(method))).toEqual([]);
  });
});
