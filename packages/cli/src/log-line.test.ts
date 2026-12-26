import type { LogEntry } from '@rnctl/sdk';
import { describe, expect, it } from 'vitest';
import { createLogRenderer, parseLevel } from './log-line.js';

const entry = (overrides: Partial<LogEntry> = {}): LogEntry => ({
  id: '1',
  timestamp: Date.UTC(2026, 0, 1, 12, 34, 56),
  source: 'metro',
  level: 'info',
  message: 'hello',
  ...overrides,
});

describe('parseLevel', () => {
  it('maps known levels and rejects unknown ones', () => {
    expect(parseLevel(undefined)).toBeUndefined();
    expect(parseLevel('warn')).toBe(2);
    expect(parseLevel('verbose')).toBe('invalid');
  });
});

describe('createLogRenderer', () => {
  it('formats entries as timestamped lines with padded level and source', () => {
    const render = createLogRenderer({});
    expect(render(entry())).toMatch(/12:34:56 info  metro            hello/);
  });

  it('dedupes by id', () => {
    const render = createLogRenderer({});
    expect(render(entry())).not.toBeNull();
    expect(render(entry())).toBeNull();
  });

  it('enforces minimum level', () => {
    const render = createLogRenderer({ min: 2 });
    expect(render(entry({ level: 'info' }))).toBeNull();
    expect(render(entry({ id: '2', level: 'error' }))).not.toBeNull();
  });

  it('filters by message pattern', () => {
    const render = createLogRenderer({ pattern: /boom/ });
    expect(render(entry({ message: 'all good' }))).toBeNull();
    expect(render(entry({ id: '2', message: 'boom!' }))).not.toBeNull();
  });

  it('truncates long source names', () => {
    const render = createLogRenderer({});
    expect(render(entry({ source: 'logcat:android-12' }))).toMatch(/logcat:android-…/);
  });
});
