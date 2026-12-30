import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startWebServer } from './web-server.js';

// Artifacts must live under the daemon cwd; the test workspace is the package dir.
let scratch: string | undefined;

afterEach(() => {
  if (scratch) rmSync(scratch, { recursive: true, force: true });
  scratch = undefined;
});

describe('web server', () => {
  it('serves the dashboard and the daemon port', async () => {
    const server = await startWebServer(4321, 'secret');
    try {
      const base = `http://127.0.0.1:${server.port}`;
      const portResponse = await fetch(`${base}/api/daemon`);
      expect(await portResponse.json()).toEqual({ port: 4321 });

      const indexResponse = await fetch(base);
      expect(indexResponse.status).toBe(200);
      expect(await indexResponse.text()).toContain('<!doctype html>');
    } finally {
      await server.stop();
    }
  });

  it('serves project screenshots and blocks paths outside the cwd or non-images', async () => {
    scratch = mkdtempSync(join(process.cwd(), '.rnctl-artifact-test-'));
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    writeFileSync(join(scratch, 'shot.png'), png);
    const server = await startWebServer(4321, 'secret');
    try {
      const base = `http://127.0.0.1:${server.port}`;
      const ok = await fetch(`${base}/api/artifact?path=${encodeURIComponent(join(scratch, 'shot.png'))}&token=secret`);
      expect(ok.status).toBe(200);
      expect(ok.headers.get('content-type')).toBe('image/png');
      expect(Buffer.from(await ok.arrayBuffer()).equals(png)).toBe(true);

      const anonymous = await fetch(`${base}/api/artifact?path=${encodeURIComponent(join(scratch, 'shot.png'))}`);
      expect(anonymous.status).toBe(403);

      const outside = await fetch(`${base}/api/artifact?path=${encodeURIComponent(join(tmpdir(), 'evil.png'))}&token=secret`);
      expect(outside.status).toBe(403);

      const notImage = await fetch(`${base}/api/artifact?path=${encodeURIComponent(join(process.cwd(), 'package.json'))}&token=secret`);
      expect(notImage.status).toBe(403);

      const missing = await fetch(`${base}/api/artifact?path=${encodeURIComponent(join(scratch, 'nope.png'))}&token=secret`);
      expect(missing.status).toBe(404);
    } finally {
      await server.stop();
    }
  });
});
