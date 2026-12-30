import { describe, expect, it } from 'vitest';
import { ProcessSupervisor } from './process-supervisor.js';

const node = process.execPath;
const forever = 'setInterval(() => {}, 1000)';

describe('ProcessSupervisor', () => {
  it('captures stdout, stderr and exit code from exec', async () => {
    const supervisor = new ProcessSupervisor();
    const result = await supervisor.exec(node, [
      '-e',
      "process.stdout.write('out'); process.stderr.write('err');",
    ]);
    expect(result).toEqual({ stdout: 'out', stderr: 'err', exitCode: 0 });
  });

  it('reports non-zero exit codes', async () => {
    const supervisor = new ProcessSupervisor();
    const result = await supervisor.exec(node, ['-e', 'process.exit(3)']);
    expect(result.exitCode).toBe(3);
  });

  it('emits output and exit events for spawned processes', async () => {
    let resolveExit!: () => void;
    const exited = new Promise<void>((resolve) => { resolveExit = resolve; });
    const events: string[] = [];
    const supervisor = new ProcessSupervisor((topic) => {
      events.push(topic);
      if (topic === 'process:exit') resolveExit();
    });

    const handle = await supervisor.spawn('echo', node, ['-e', "process.stdout.write('hi')"]);
    expect(handle.pid).toBeGreaterThan(0);
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 2000))]);

    expect(events).toContain('process:stdout');
    expect(events).toContain('process:exit');
    expect(supervisor.get('echo')).toBeUndefined();
  });

  it('rejects duplicate process ids', async () => {
    const supervisor = new ProcessSupervisor();
    await supervisor.spawn('dup', node, ['-e', forever]);
    await expect(supervisor.spawn('dup', node, ['-e', ''])).rejects.toThrow(/already registered/);
    await supervisor.shutdown(0);
  });

  it('stops a tracked process on demand', async () => {
    const supervisor = new ProcessSupervisor();
    await supervisor.spawn('long', node, ['-e', forever]);
    expect(supervisor.list()).toHaveLength(1);

    await supervisor.stop('long');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(supervisor.get('long')).toBeUndefined();
  });

  it('allows respawning the same id immediately after stop', async () => {
    const supervisor = new ProcessSupervisor();
    await supervisor.spawn('restart-me', node, ['-e', forever]);
    await supervisor.stop('restart-me');

    const respawned = await supervisor.spawn('restart-me', node, ['-e', forever]);
    expect(respawned.pid).toBeGreaterThan(0);
    await supervisor.stop('restart-me');
  });

  it('writes to a spawned process stdin', async () => {
    let resolveOutput!: () => void;
    const output = new Promise<void>((resolve) => { resolveOutput = resolve; });
    let seen = '';
    const supervisor = new ProcessSupervisor((topic, payload) => {
      if (topic === 'process:stdout') {
        seen += (payload as { chunk: string }).chunk;
        resolveOutput();
      }
    });
    await supervisor.spawn('stdin-test', node, ['-e', "process.stdin.on('data', (d) => process.stdout.write(d))"]);
    await supervisor.write('stdin-test', 'ping');
    await Promise.race([output, new Promise((resolve) => setTimeout(resolve, 2000))]);
    expect(seen).toContain('ping');
    await supervisor.shutdown(100);
  });

  it('terminates every tracked process on shutdown', async () => {
    const supervisor = new ProcessSupervisor();
    await supervisor.spawn('a', node, ['-e', forever]);
    await supervisor.spawn('b', node, ['-e', forever]);

    await supervisor.shutdown(100);
    expect(supervisor.list()).toEqual([]);
  });

  it('rejects when the binary does not exist instead of reporting success', async () => {
    const supervisor = new ProcessSupervisor();
    await expect(supervisor.spawn('ghost', 'rnctl-no-such-binary')).rejects.toThrow(/ENOENT/);
    expect(supervisor.list()).toEqual([]);
  });

  it('passes input to exec and enforces a timeout', async () => {
    const supervisor = new ProcessSupervisor();
    const echoed = await supervisor.exec(node, ['-e', 'process.stdin.pipe(process.stdout)'], { input: 'ping' });
    expect(echoed.stdout).toBe('ping');
    await expect(supervisor.exec(node, ['-e', forever], { timeoutMs: 100 })).rejects.toThrow(/timed out/);
  });
});
