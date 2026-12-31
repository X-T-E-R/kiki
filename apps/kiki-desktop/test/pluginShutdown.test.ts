import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { DaemonSupervisor } from '#/main/daemonSupervisor';

const core = join(import.meta.dirname, '../../../packages/agent-core-v2');
const entry = join(import.meta.dirname, 'fixtures/pluginShutdownOwner.mjs');
const tsx = pathToFileURL(createRequire(join(core, 'package.json')).resolve('tsx')).href;
const ready = z.object({ runner: z.number(), daemon: z.number(), port: z.number() });

function alive(pid: number) {
  try { return process.kill(pid, 0); }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return false;
    throw error;
  }
}

it.runIf(process.platform === 'win32').each(['quit', 'restart'] as const)('default managed %s reaps a blocked export but keeps the independent lease', async action => {
  const home = await mkdtemp(join(tmpdir(), 'desktop-plugin-'));
  const output = join(home, 'output');
  let lease: Socket | undefined;
  let received = '';
  const server = createServer(socket => {
    lease = socket;
    socket.setEncoding('utf8').on('data', data => { received += data; });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing lease port');
  const daemon = `
    const socket = require('node:net').connect(${address.port}, '127.0.0.1', () => socket.write('attached'));
    socket.resume();
    process.stdin.resume().once('end', () => socket.write(':eof'));
    setTimeout(() => process.exit(1), 20000).unref();
  `;
  const worker = `
    const fs = require('node:fs');
    fs.writeFileSync('output', process.pid + '\\n');
    setInterval(() => fs.appendFileSync('output', 'x'), 35);
    setTimeout(() => process.exit(1), 20000).unref();
  `;
  await writeFile(join(home, 'entry.mjs'), `
    import { spawn } from 'node:child_process';
    const options = { detached: true, windowsHide: true };
    export const slots = {
      'E5:prompt-context': () => {
        const daemon = spawn(process.execPath, ['-e', ${JSON.stringify(daemon)}], { ...options, stdio: ['pipe', 'ignore', 'ignore'] });
        return { runner: process.pid, daemon: daemon.pid };
      },
      'E12:server-gui-slots': async () => {
        spawn(process.execPath, ['-e', ${JSON.stringify(worker)}], { ...options, stdio: 'ignore' });
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);
        await new Promise(() => {});
      },
    };
    export async function deactivate() { await new Promise(() => {}); }
  `);
  const owner = spawn(process.execPath, ['--import', tsx, entry, home, action], {
    cwd: core, env: { ...process.env, KIKI_HOME: home, KIMI_CODE_HOME: home }, windowsHide: true, stdio: 'inherit',
  });
  const pid = owner.pid!;
  let workerPid: number | undefined;
  try {
    await vi.waitFor(async () => {
      expect(received).toBe('attached');
      expect(await readFile(output, 'utf8')).toContain('xxx');
    }, { timeout: 15000 });
    const { runner, daemon, port } = ready.parse(JSON.parse(await readFile(join(home, 'ready'), 'utf8')));
    workerPid = Number((await readFile(output, 'utf8')).split('\n')[0]);
    const pids = [pid, runner, workerPid, daemon];
    expect(pids.map(alive)).toEqual([true, true, true, true]);
    const serverId = 'managed-test';
    const startedAt = Date.now();
    await mkdir(join(home, 'server/instances'), { recursive: true });
    await writeFile(join(home, 'server/instances/own.json'), JSON.stringify({ pid, port, serverId, startedAt }));
    const backend = { config: { url: `http://127.0.0.1:${port}`, token: 'test' }, serverId, homeId: 'main', managed: true, pid, startedAt };
    const state = { server_id: serverId, home_id: 'main', managed: true, draining: false, work_pending: [] };
    const supervisor = new DaemonSupervisor({ homeDir: home, nodeBinary: process.execPath, serverEntry: entry });
    const result = await supervisor.stopManagedDaemonForHome(home, { action, interruptWork: true, preProbed: { resolved: { backend, state } } });
    expect(result.stopped).toBe(true);
    expect.soft(pids.map(alive)).toEqual([false, false, false, true]);
    const atReturn = await readFile(output, 'utf8');
    await delay(500);
    expect.soft(await readFile(output, 'utf8')).toBe(atReturn);
    expect(received).toBe('attached:eof');
    expect(alive(daemon)).toBe(true);
    lease!.end();
    await vi.waitFor(() => expect(alive(daemon)).toBe(false));
    expect(JSON.parse(await readFile(join(home, 'outcome'), 'utf8'))).toEqual({ code: 'os.process.kill_failed', cleanup: false });
  } finally {
    if (owner.exitCode === null && owner.signalCode === null) owner.kill();
    if (workerPid && alive(workerPid)) process.kill(workerPid, 'SIGKILL');
    lease?.destroy();
    server.close();
    await rm(home, { recursive: true, force: true, maxRetries: 6 });
  }
}, 30000);
