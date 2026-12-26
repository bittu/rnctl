import type { LogEntry } from '@rnctl/sdk';

const LEVELS: Record<string, number> = { debug: 0, info: 1, warn: 2, error: 3 };

export function parseLevel(level: string | undefined): number | undefined | 'invalid' {
  if (level === undefined) return undefined;
  const parsed = LEVELS[level];
  return parsed === undefined ? 'invalid' : parsed;
}

/** Renders log entries as CLI lines; dedupes by id, drops entries below the minimum level or off-pattern. */
export function createLogRenderer(filter: { min?: number; pattern?: RegExp }): (entry: LogEntry) => string | null {
  const printed = new Set<string>();
  return (entry) => {
    if (printed.has(entry.id)) return null;
    printed.add(entry.id);
    if (filter.min !== undefined && LEVELS[entry.level]! < filter.min) return null;
    if (filter.pattern && !filter.pattern.test(entry.message)) return null;
    const time = new Date(entry.timestamp).toLocaleTimeString('en-GB', { hour12: false });
    const source = entry.source.length > 16 ? `${entry.source.slice(0, 15)}…` : entry.source;
    return `${time} ${entry.level.padEnd(5)} ${source.padEnd(16)} ${entry.message}`;
  };
}
