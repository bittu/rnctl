import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { redactSecrets, writeExport } from './export-file.js';

describe('exports', () => {
  it('writes into a git-ignored folder', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'rnctl-export-'));
    const path = writeExport(cwd, 'logs', 'log', 'hello');
    expect(readFileSync(path, 'utf8')).toBe('hello');
    expect(readFileSync(join(cwd, '.rnctl', 'exports', '.gitignore'), 'utf8')).toBe('*\n');
    rmSync(cwd, { recursive: true });
  });

  it('removes bearer tokens and JWTs from text', () => {
    expect(redactSecrets('Authorization: Bearer abc123def456')).toBe('Authorization: Bearer [redacted]');
    expect(redactSecrets('token eyJhbGciOiJI.eyJzdWIiOiIx.sig-1 end')).toBe('token [redacted] end');
    expect(redactSecrets('nothing secret here')).toBe('nothing secret here');
  });
});
