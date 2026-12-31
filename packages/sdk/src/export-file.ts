import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Writes a file for the user to share, in a folder that keeps itself out of version control. */
export function writeExport(cwd: string, prefix: string, extension: string, content: string): string {
  const dir = join(cwd, '.rnctl', 'exports');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, '.gitignore'), '*\n');
  const path = join(dir, `${prefix}-${new Date().toISOString().replace(/[:.]/g, '-')}.${extension}`);
  writeFileSync(path, content, { mode: 0o600 });
  return path;
}

const TOKEN = /\b(Bearer\s+)[\w.~+/=-]{8,}|\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]+/gi;

/** Removes the obvious credentials from free text. It cannot recognise every secret. */
export function redactSecrets(text: string): string {
  return text.replace(TOKEN, (_match, bearer: string | undefined) => `${bearer ?? ''}[redacted]`);
}
