import type { NetworkEntry } from './rpc';
import { describe, expect, it } from 'vitest';
import { toCurl } from './ui';

const entry = (overrides: Partial<NetworkEntry> = {}): NetworkEntry => ({
  id: '1',
  timestamp: 0,
  requestId: '1',
  method: 'GET',
  url: 'https://api.example.com/items',
  requestHeaders: {},
  responseHeaders: {},
  ...overrides,
});

describe('toCurl', () => {
  it('builds a GET command with quoted headers', () => {
    expect(toCurl(entry({ requestHeaders: { Accept: 'application/json' } })))
      .toBe("curl 'https://api.example.com/items' -H 'Accept: application/json'");
  });

  it('adds -X for non-GET methods', () => {
    expect(toCurl(entry({ method: 'POST' }))).toBe("curl -X POST 'https://api.example.com/items'");
  });

  it('drops sensitive headers', () => {
    const command = toCurl(entry({
      requestHeaders: { Authorization: 'Bearer secret', Cookie: 'sid=1', Accept: '*/*' },
    }));
    expect(command).toBe("curl 'https://api.example.com/items' -H 'Accept: */*'");
    expect(command).not.toContain('secret');
    expect(command).not.toContain('sid=1');
  });

  it('escapes single quotes', () => {
    expect(toCurl(entry({ url: "https://x.test/a'b" }))).toBe("curl 'https://x.test/a'\\''b'");
  });
});
