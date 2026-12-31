import { redactSecrets } from '@rnctl/sdk';
import type { NetworkEntry } from './index.js';

const SECRET_HEADER = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token)$/i;
const SECRET_PARAM = /token|key|secret|passw|auth|signature|session/i;

function safeUrl(raw: string): { url: string; query: Array<{ name: string; value: string }> } {
  try {
    const url = new URL(raw);
    for (const name of [...url.searchParams.keys()]) {
      if (SECRET_PARAM.test(name)) url.searchParams.set(name, 'redacted');
    }
    url.username = '';
    url.password = '';
    return { url: url.toString(), query: [...url.searchParams].map(([name, value]) => ({ name, value })) };
  } catch {
    return { url: raw, query: [] };
  }
}

const headerList = (headers: Record<string, string>): Array<{ name: string; value: string }> =>
  Object.entries(headers).map(([name, value]) => ({ name, value: SECRET_HEADER.test(name) ? '[redacted]' : redactSecrets(value) }));

/** HAR 1.2 without bodies: enough to share what was requested without sharing what it carried. */
export function toHar(entries: NetworkEntry[], version: string): object {
  return {
    log: {
      version: '1.2',
      creator: { name: 'rnctl', version },
      entries: entries.map((entry) => {
        const { url, query } = safeUrl(entry.url);
        const time = entry.durationMs ?? 0;
        return {
          startedDateTime: new Date(entry.timestamp).toISOString(),
          time,
          request: {
            method: entry.method, url, httpVersion: '', cookies: [], headersSize: -1, bodySize: -1,
            headers: headerList(entry.requestHeaders), queryString: query,
          },
          response: {
            status: entry.status ?? 0, statusText: entry.statusText ?? entry.errorText ?? '', httpVersion: '',
            cookies: [], headers: headerList(entry.responseHeaders), content: { size: 0, mimeType: '' },
            redirectURL: '', headersSize: -1, bodySize: -1,
          },
          cache: {},
          timings: { send: 0, wait: time, receive: 0 },
        };
      }),
    },
  };
}
