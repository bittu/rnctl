import { timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isLoopbackUrl } from '@rnctl/core';

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.map': 'application/json',
};

// E2E screenshots and recordings live under the project; only media inside the daemon cwd may be served.
const MEDIA_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
};

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cross-origin-resource-policy': 'same-origin',
};

export interface WebServer {
  readonly port: number;
  stop(): Promise<void>;
}

function matches(presented: string, expected: string): boolean {
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Serves the bundled web dashboard and tells the browser which port the daemon uses. */
export async function startWebServer(rpcPort: number, token: string): Promise<WebServer> {
  const bundled = fileURLToPath(new URL('./web/dist/', import.meta.url));
  const source = fileURLToPath(new URL('../dist/web/dist/', import.meta.url));
  const webRoot = resolve(existsSync(bundled) ? bundled : source);
  const server: Server = createServer((request, response) => {
    void (async () => {
      const reply = (status: number, type: string, body: string | Buffer): void => {
        response.writeHead(status, { 'content-type': type, ...SECURITY_HEADERS });
        response.end(body);
      };
      try {
        // Refuses DNS-rebinding: only a loopback Host name may talk to this server.
        if (!isLoopbackUrl(`http://${request.headers.host ?? ''}`)) return reply(403, 'text/plain', 'Forbidden');
        const url = new URL(request.url ?? '/', 'http://localhost');
        if (url.pathname === '/api/daemon') return reply(200, 'application/json', JSON.stringify({ port: rpcPort }));
        if (url.pathname === '/api/artifact') {
          const requested = resolve(url.searchParams.get('path') ?? '');
          const contentType = MEDIA_TYPES[extname(requested).toLowerCase()];
          if (!contentType || !matches(url.searchParams.get('token') ?? '', token)) return reply(403, 'text/plain', 'Forbidden');
          if (!requested.startsWith(process.cwd() + sep)) return reply(403, 'text/plain', 'Forbidden');
          // Then compare real paths, so a symlink inside the project cannot point outside it.
          const actual = await realpath(requested);
          if (!actual.startsWith(await realpath(process.cwd()) + sep)) return reply(403, 'text/plain', 'Forbidden');
          return reply(200, contentType, await readFile(actual));
        }

        const relative = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname).replace(/^\/+/, '');
        const filePath = join(webRoot, relative);
        if (!filePath.startsWith(webRoot + sep)) return reply(403, 'text/plain', 'Forbidden');
        return reply(200, CONTENT_TYPES[extname(filePath)] ?? 'application/octet-stream', await readFile(filePath));
      } catch {
        reply(404, 'text/plain', 'Not found');
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  return {
    port,
    async stop() {
      await new Promise<void>((resolve) => { server.close(() => resolve()); });
    },
  };
}
