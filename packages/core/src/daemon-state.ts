import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/** What a client needs to reach the daemon serving one project directory. */
export interface DaemonState {
  port: number;
  token: string;
  pid: number;
  cwd: string;
  version?: string;
}

function canonical(cwd: string): string {
  try {
    return realpathSync(cwd);
  } catch {
    return resolve(cwd);
  }
}

export function daemonDir(): string {
  return join(homedir(), '.rnctl', 'daemons');
}

/** One state file per project, so daemons for different apps never clobber each other. */
export function daemonStatePath(cwd: string = process.cwd()): string {
  const key = createHash('sha256').update(canonical(cwd)).digest('hex').slice(0, 16);
  return join(daemonDir(), `${key}.json`);
}

export function readDaemonState(cwd: string = process.cwd()): DaemonState | undefined {
  try {
    const parsed = JSON.parse(readFileSync(daemonStatePath(cwd), 'utf8')) as Partial<DaemonState>;
    if (typeof parsed.port !== 'number' || typeof parsed.token !== 'string' || typeof parsed.pid !== 'number') return undefined;
    return parsed as DaemonState;
  } catch {
    return undefined;
  }
}

/** The token grants control of the daemon: the file must stay readable by its owner only. */
export function writeDaemonState(state: DaemonState): void {
  mkdirSync(daemonDir(), { recursive: true, mode: 0o700 });
  const target = daemonStatePath(state.cwd);
  const temporary = `${target}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, target);
}

/** Removes the state file only when it still belongs to this process. */
export function removeDaemonState(cwd: string = process.cwd()): void {
  if (readDaemonState(cwd)?.pid !== process.pid) return;
  try { unlinkSync(daemonStatePath(cwd)); } catch { /* already removed */ }
}
