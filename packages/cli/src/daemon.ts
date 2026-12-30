import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { daemonDir, readDaemonState, RpcClient } from '@rnctl/core';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

export const daemonLogPath = (): string => join(daemonDir(), 'daemon.log');

/** Returns a client for this project's live daemon, or undefined when there is none. */
export async function connectExisting(): Promise<RpcClient | undefined> {
  const state = readDaemonState();
  if (!state) return undefined;
  try {
    return await RpcClient.connect(state);
  } catch {
    return undefined; // stale state file from a daemon that was killed
  }
}

/** Only one caller may spawn a daemon at a time; a lock older than 30s is treated as abandoned. */
function tryLock(path: string): boolean {
  try {
    closeSync(openSync(path, 'wx'));
    return true;
  } catch {
    try {
      if (Date.now() - statSync(path).mtimeMs > 30_000) unlinkSync(path);
    } catch { /* released meanwhile */ }
    return false;
  }
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Asks the daemon to stop and returns only once it, and everything it started, is gone. */
export async function stopDaemon(client: RpcClient): Promise<void> {
  const pid = readDaemonState()?.pid;
  await client.call('daemon.stop').catch(() => undefined);
  client.close();
  const deadline = Date.now() + 30_000;
  while (pid !== undefined && alive(pid)) {
    if (Date.now() > deadline) throw new Error(`The rnctl daemon (pid ${pid}) is still shutting down`);
    await sleep(100);
  }
}

function spawnDaemon(): void {
  mkdirSync(daemonDir(), { recursive: true, mode: 0o700 });
  const log = openSync(daemonLogPath(), 'a', 0o600);
  const child = spawn(process.execPath, [...process.execArgv, process.argv[1]!, 'daemon'], {
    cwd: process.cwd(),
    detached: true,
    stdio: ['ignore', log, log],
    windowsHide: true,
  });
  child.unref();
  closeSync(log);
}

/**
 * Connects to the project's background daemon, starting it first if needed. A daemon left over
 * from a different rnctl version is restarted so client and server never disagree.
 */
export async function ensureDaemon(version: string): Promise<RpcClient> {
  const existing = await connectExisting();
  if (existing) {
    if (readDaemonState()?.version === version) return existing;
    await stopDaemon(existing);
  }

  mkdirSync(daemonDir(), { recursive: true, mode: 0o700 });
  const lock = join(daemonDir(), 'spawn.lock');
  const deadline = Date.now() + 20_000;
  let owner = false;
  try {
    while (Date.now() < deadline) {
      const client = await connectExisting();
      if (client) return client;
      if (!owner && tryLock(lock)) {
        owner = true;
        spawnDaemon();
      }
      await sleep(100);
    }
    throw new Error(`The rnctl daemon did not start. See ${daemonLogPath()}`);
  } finally {
    if (owner) {
      try { unlinkSync(lock); } catch { /* already released */ }
    }
  }
}
