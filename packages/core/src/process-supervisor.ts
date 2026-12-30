import { spawn as spawnChild, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import type {
  ExecOptions,
  ExecResult,
  ProcessExit,
  ProcessHandle,
  ProcessOutput,
  Processes,
  SpawnOptions,
} from '@rnctl/sdk';

export type ProcessEmitter = (topic: string, payload: unknown) => void;

const EXEC_TIMEOUT_MS = 5 * 60_000;
const EXEC_MAX_BYTES = 64 * 1024 * 1024;
const WINDOWS = process.platform === 'win32';

/** Lets `adb` and `emulator` resolve even when the Android SDK was never added to PATH. */
export function toolEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  const fallback = process.platform === 'darwin' ? join(homedir(), 'Library', 'Android', 'sdk')
    : WINDOWS ? join(env.LOCALAPPDATA ?? '', 'Android', 'Sdk')
      : join(homedir(), 'Android', 'Sdk');
  const sdk = env.ANDROID_HOME ?? env.ANDROID_SDK_ROOT ?? fallback;
  if (!existsSync(sdk)) return env;
  env.ANDROID_HOME = sdk;
  // Windows spells it `Path`; write back to whichever key exists.
  const key = Object.keys(env).find((name) => name.toUpperCase() === 'PATH') ?? 'PATH';
  env[key] = [env[key], join(sdk, 'platform-tools'), join(sdk, 'emulator')].filter(Boolean).join(delimiter);
  return env;
}

/** Signals the whole process group, so wrappers such as `npx` do not leave grandchildren behind. */
function killTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!WINDOWS && child.pid !== undefined) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch { /* group already gone; fall through to the direct child */ }
  }
  child.kill(signal);
}

const running = (child: ChildProcess): boolean => child.exitCode === null && child.signalCode === null;

/** Owns every spawned child process so the daemon can stop them all on exit. */
export class ProcessSupervisor implements Processes {
  private readonly handles = new Map<string, ChildProcess>();

  constructor(private readonly emit: ProcessEmitter = () => {}) {}

  async spawn(id: string, command: string, args: string[] = [], options: SpawnOptions = {}): Promise<ProcessHandle> {
    if (this.handles.has(id)) {
      throw new Error(`Process "${id}" is already registered`);
    }

    const child = spawnChild(command, args, {
      cwd: options.cwd,
      env: toolEnv(options.env),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: !WINDOWS,
    });
    this.handles.set(id, child);

    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      this.emit('process:stdout', { id, chunk } satisfies ProcessOutput);
    });
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      this.emit('process:stderr', { id, chunk } satisfies ProcessOutput);
    });
    child.stdin?.on('error', () => { /* the child closed its input; surfaced by its exit */ });

    // A missing binary is only reported asynchronously: wait, so callers never see false success.
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', (error) => {
        if (this.handles.get(id) === child) this.handles.delete(id);
        reject(error);
      });
    });
    child.on('error', () => { /* post-spawn errors are followed by `close` */ });
    // `close` fires after the output streams drain, so no trailing lines are lost.
    child.once('close', (code, signal) => {
      if (this.handles.get(id) === child) this.handles.delete(id);
      this.emit('process:exit', { id, code, signal } satisfies ProcessExit);
    });

    return { id, pid: child.pid };
  }

  async exec(command: string, args: string[] = [], options: ExecOptions = {}): Promise<ExecResult> {
    return new Promise((resolve, reject) => {
      const child = spawnChild(command, args, {
        cwd: options.cwd,
        env: toolEnv(options.env),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let size = 0;
      let failure: Error | undefined;
      const abort = (reason: string): void => {
        failure ??= new Error(`${command} ${reason}`);
        child.kill('SIGKILL');
      };
      const timeout = options.timeoutMs ?? EXEC_TIMEOUT_MS;
      const timer = setTimeout(() => abort(`timed out after ${timeout}ms`), timeout);
      const collect = (sink: Buffer[]) => (chunk: Buffer): void => {
        size += chunk.length;
        if (size > EXEC_MAX_BYTES) abort('produced too much output');
        else sink.push(chunk);
      };
      child.stdout?.on('data', collect(stdout));
      child.stderr?.on('data', collect(stderr));
      child.stdin?.on('error', () => { /* command exited without reading input */ });
      child.stdin?.end(options.input);
      child.once('error', (error) => { clearTimeout(timer); reject(error); });
      child.once('close', (code) => {
        clearTimeout(timer);
        if (failure) reject(failure);
        else resolve({ stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString(), exitCode: code ?? -1 });
      });
    });
  }

  async stop(id: string, signal = 'SIGTERM'): Promise<void> {
    const child = this.handles.get(id);
    if (!child) return;
    await this.terminate(child, signal as NodeJS.Signals, 5000);
    if (this.handles.get(id) === child) this.handles.delete(id);
  }

  private async terminate(child: ChildProcess, signal: NodeJS.Signals, graceMs: number): Promise<void> {
    if (!running(child)) return;
    const exited = new Promise<void>((resolve) => { child.once('exit', () => resolve()); });
    killTree(child, signal);
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([exited, new Promise<void>((resolve) => { timer = setTimeout(resolve, graceMs); })]);
    clearTimeout(timer);
    if (running(child)) {
      killTree(child, 'SIGKILL');
      await exited;
    }
  }

  async write(id: string, input: string): Promise<void> {
    const child = this.handles.get(id);
    if (!child?.stdin || child.stdin.destroyed) {
      throw new Error(`Process "${id}" has no open stdin`);
    }
    child.stdin.write(input);
  }

  async isRunning(id: string): Promise<boolean> {
    const child = this.handles.get(id);
    return child !== undefined && running(child);
  }

  get(id: string): ProcessHandle | undefined {
    const child = this.handles.get(id);
    return child ? { id, pid: child.pid } : undefined;
  }

  list(): ProcessHandle[] {
    return [...this.handles.entries()].map(([id, child]) => ({ id, pid: child.pid }));
  }

  /** Terminates every tracked child, escalating to SIGKILL for survivors. */
  async shutdown(graceMs = 5000): Promise<void> {
    const children = [...this.handles.values()];
    await Promise.all(children.map((child) => this.terminate(child, 'SIGTERM', graceMs)));
    this.handles.clear();
  }
}
