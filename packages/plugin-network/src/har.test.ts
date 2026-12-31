import { describe, expect, it } from 'vitest';
import { toHar } from './har.js';

describe('toHar', () => {
  it('keeps the request and hides credentials', () => {
    const har = JSON.stringify(toHar([{
      id: '1', requestId: 'r', timestamp: 0, method: 'GET', status: 200, durationMs: 12,
      url: 'https://user:pw@api.test/items?page=2&access_token=abc',
      requestHeaders: { Authorization: 'Bearer abcdefgh123', Accept: 'application/json' },
      responseHeaders: { 'Set-Cookie': 'sid=1' },
    }], '1.0.0'));
    expect(har).toContain('https://api.test/items?page=2&access_token=redacted');
    expect(har).toContain('application/json');
    for (const secret of ['abcdefgh123', 'sid=1', 'user:pw', 'abc"']) expect(har).not.toContain(secret);
  });
});
