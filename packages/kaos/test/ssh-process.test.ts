import { spawn } from 'node:child_process';
import { PassThrough, Readable } from 'node:stream';
import { SshWindowsOutput } from '#/ssh-output';

import { describe, expect, test } from 'vitest';

import { KaosSSHRemoteKillError, SSHProcess } from '#/ssh';

/**
 * Build a minimal fake ssh2 ClientChannel that satisfies SSHProcess's needs:
 *
 * - behaves as a Readable (for stdout) via PassThrough
 * - exposes .stderr as a Readable via a second PassThrough
 * - records .signal() and .close() calls
 * - emits 'close' / 'exit' on-demand
 */
function createFakeChannel(): {
  channel: unknown;
  signalCalls: string[];
  closeCalls: number;
  emitClose: () => void;
  emitExit: (code: number) => void;
} {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const signalCalls: string[] = [];
  let closeCalls = 0;

  // Listeners registered via channel.on(...)
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();

  const channel = Object.assign(stdout, {
    stderr,
    signal(name: string): void {
      signalCalls.push(name);
    },
    close(): void {
      closeCalls++;
    },
    // Override .on to capture lifecycle listeners ('close', 'exit') while
    // still letting the underlying Readable receive 'data'/'end'/'error'.
    on(event: string, cb: (...args: unknown[]) => void): unknown {
      if (event === 'close' || event === 'exit') {
        let arr = listeners.get(event);
        if (!arr) {
          arr = [];
          listeners.set(event, arr);
        }
        arr.push(cb);
        return channel;
      }
      return PassThrough.prototype.on.call(stdout, event, cb);
    },
  });

  function emit(event: string, ...args: unknown[]): void {
    const arr = listeners.get(event);
    if (!arr) return;
    for (const cb of arr) {
      cb(...args);
    }
  }

  return {
    channel,
    signalCalls,
    get closeCalls() {
      return closeCalls;
    },
    emitClose: () => {
      emit('close');
    },
    emitExit: (code: number) => {
      emit('exit', code);
    },
  };
}

function createChildBackedChannel(): { channel: unknown } {
  const child = spawn(process.execPath, [
    '-e',
    [
      "process.on('SIGTERM', () => {",
      "  console.log('cleanup done');",
      '  process.exit(42);',
      '});',
      "console.log('ready');",
      'setInterval(() => {}, 1000);',
    ].join('\n'),
  ]);

  const stdout = new PassThrough();
  child.stdout.pipe(stdout);

  const channel = Object.assign(stdout, {
    stderr: child.stderr,
    signal(name: string): void {
      child.kill(`SIG${name}` as NodeJS.Signals);
    },
    close(): void {
      child.kill('SIGTERM');
    },
    on(event: string, listener: (...args: unknown[]) => void): unknown {
      if (event === 'exit' || event === 'close') {
        child.on(event, listener as (...args: [number | null]) => void);
        return channel;
      }
      return PassThrough.prototype.on.call(stdout, event, listener);
    },
  });

  return { channel };
}

describe('SSHProcess.kill()', () => {
  test('kill("SIGTERM") sends "TERM" to channel.signal (strips SIG prefix)', async () => {
    const fake = createFakeChannel();
    const proc = new SSHProcess(fake.channel as never);

    await proc.kill('SIGTERM');

    expect(fake.signalCalls).toEqual(['TERM']);
    expect(fake.closeCalls).toBe(0);
  });

  test('kill("SIGINT") sends "INT"', async () => {
    const fake = createFakeChannel();
    const proc = new SSHProcess(fake.channel as never);

    await proc.kill('SIGINT');

    expect(fake.signalCalls).toEqual(['INT']);
  });

  test('kill("SIGKILL") sends "KILL"', async () => {
    const fake = createFakeChannel();
    const proc = new SSHProcess(fake.channel as never);

    await proc.kill('SIGKILL');

    expect(fake.signalCalls).toEqual(['KILL']);
  });

  test('kill() with no signal defaults to "TERM"', async () => {
    const fake = createFakeChannel();
    const proc = new SSHProcess(fake.channel as never);

    await proc.kill();

    expect(fake.signalCalls).toEqual(['TERM']);
  });

  test('kill() with a signal that does not start with "SIG" is passed through unchanged', async () => {
    const fake = createFakeChannel();
    const proc = new SSHProcess(fake.channel as never);

    // Cast through unknown because NodeJS.Signals is a string-literal type.
    await proc.kill('USR1' as unknown as NodeJS.Signals);

    expect(fake.signalCalls).toEqual(['USR1']);
  });

  test('wait() resolves with the exit code emitted before close', async () => {
    const fake = createFakeChannel();
    const proc = new SSHProcess(fake.channel as never);

    // Fire exit first, then close.
    fake.emitExit(42);
    fake.emitClose();

    const code = await proc.wait();
    expect(code).toBe(42);
    expect(proc.exitCode).toBe(42);
  });

  test('wait() resolves with 1 (abnormal) when close arrives without exit', async () => {
    const fake = createFakeChannel();
    const proc = new SSHProcess(fake.channel as never);

    fake.emitClose();

    const code = await proc.wait();
    expect(code).toBe(1);
    expect(proc.exitCode).toBe(1);
  });

  test.skipIf(process.platform === 'win32')('kill(SIGTERM) preserves cleanup output and the real exit status', async () => {
    const { channel } = createChildBackedChannel();
    const proc = new SSHProcess(channel as never);
    const stdoutChunks: Buffer[] = [];

    proc.stdout.on('data', (chunk: Buffer) => {
      stdoutChunks.push(Buffer.from(chunk));
    });
    const stdoutEnded = new Promise<void>((resolve) => {
      proc.stdout.on('end', () => {
        resolve();
      });
    });

    const firstChunk = await new Promise<Buffer>((resolve) => {
      proc.stdout.once('data', (chunk: Buffer) => {
        resolve(chunk);
      });
    });
    expect(firstChunk.toString()).toContain('ready');

    await proc.kill('SIGTERM');

    const exitCode = await proc.wait();
    await Promise.race([
      stdoutEnded,
      new Promise<void>((resolve) => {
        setTimeout(resolve, 250);
      }),
    ]);
    const stdout = Buffer.concat(stdoutChunks).toString('utf-8');

    expect(exitCode).toBe(42);
    expect(proc.exitCode).toBe(42);
    expect(stdout).toContain('ready');
    expect(stdout).toContain('cleanup done');
  }, 10000);

  test('kill() falls back to channel.close() and destroy() when remote ignores signal', async () => {
    const fake = createFakeChannel();
    const proc = new SSHProcess(fake.channel as never, undefined, 25);

    await proc.kill('SIGTERM');
    expect(fake.signalCalls).toEqual(['TERM']);
    expect(fake.closeCalls).toBe(0);

    const exitCode = await proc.wait();
    expect(fake.closeCalls).toBe(1);
    expect(exitCode).toBe(1);
    expect(proc.exitCode).toBe(1);
  });

  test('kill(SIGTERM) and kill(SIGKILL) invoke remoteKill when remote ignores channel.signal', async () => {
    const fake = createFakeChannel();
    const remoteSignals: string[] = [];
    const proc = new SSHProcess(fake.channel as never, undefined, 25, async (sig) => {
      remoteSignals.push(sig);
      if (sig === 'KILL') {
        fake.emitExit(137);
        fake.emitClose();
      }
    });

    await proc.kill('SIGTERM');
    expect(fake.signalCalls).toEqual(['TERM']);
    expect(remoteSignals).toEqual(['TERM']);
    expect(proc.exitCode).toBeNull();

    await proc.kill('SIGKILL');
    expect(fake.signalCalls).toEqual(['TERM', 'KILL']);
    expect(remoteSignals).toEqual(['TERM', 'KILL']);
    expect(await proc.wait()).toBe(137);
    expect(fake.closeCalls).toBe(0);
  });

  test('kill(SIGKILL) awaits remoteKill and channel.close() even when dispose() is called immediately', async () => {
    const fake = createFakeChannel();
    let releaseRemoteKill!: () => void;
    let remoteKillFinished = false;
    const remoteKillStarted = new Promise<void>((resolve) => {
      releaseRemoteKill = resolve;
    });
    let resolveGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      resolveGate = resolve;
    });

    const proc = new SSHProcess(fake.channel as never, undefined, 25, async () => {
      releaseRemoteKill();
      await gate;
      remoteKillFinished = true;
    });

    const killPromise = proc.kill('SIGKILL');
    await remoteKillStarted;
    const disposePromise = proc.dispose();

    expect(remoteKillFinished).toBe(false);
    expect(fake.closeCalls).toBe(0);

    resolveGate();
    await Promise.all([killPromise, disposePromise]);

    expect(remoteKillFinished).toBe(true);
    expect(fake.signalCalls).toEqual(['KILL']);
    expect(fake.closeCalls).toBe(1);
    expect(await proc.wait()).toBe(1);
  });

  test('kill(SIGKILL) still runs remoteKill once when the channel closed before SIGKILL arrived', async () => {
    const fake = createFakeChannel();
    const remoteSignals: string[] = [];
    const proc = new SSHProcess(fake.channel as never, undefined, 25, async (sig) => {
      remoteSignals.push(sig);
    });

    fake.emitExit(143);
    fake.emitClose();
    expect(await proc.wait()).toBe(143);

    await proc.kill('SIGKILL');
    await proc.kill('SIGKILL');

    expect(remoteSignals).toEqual(['KILL']);
  });

  test('kill(SIGTERM) with remoteKill does not arm the blind channel-close fallback timer when remote ignores SIGTERM', async () => {
    const fake = createFakeChannel();
    const remoteSignals: string[] = [];
    const proc = new SSHProcess(fake.channel as never, undefined, 25, async (sig) => {
      remoteSignals.push(sig);
    });

    await proc.kill('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(remoteSignals).toEqual(['TERM']);
    expect(fake.closeCalls).toBe(0);
    expect(proc.exitCode).toBeNull();
  });

  test('kill(SIGKILL) fails closed on Channel open failure without closing the live channel, and succeeds on later retry', async () => {
    const fake = createFakeChannel();
    let attempts = 0;
    const proc = new SSHProcess(fake.channel as never, undefined, 25, async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new KaosSSHRemoteKillError('Channel open failure: open failed', 'channel_open');
      }
      fake.emitExit(137);
      fake.emitClose();
    });

    await expect(proc.kill('SIGKILL')).rejects.toMatchObject({
      name: 'KaosSSHRemoteKillError',
      phase: 'channel_open',
    });
    expect(attempts).toBe(1);
    expect(fake.closeCalls).toBe(0);
    expect(proc.exitCode).toBeNull();

    await proc.kill('SIGKILL');
    expect(attempts).toBe(2);
    expect(fake.closeCalls).toBe(0);
    expect(await proc.wait()).toBe(137);
  });

  test('kill(SIGKILL) propagates non-zero remoteKill exit error without latching hard-kill completion or closing the channel', async () => {
    const fake = createFakeChannel();
    let attempts = 0;
    const proc = new SSHProcess(fake.channel as never, undefined, 25, async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new KaosSSHRemoteKillError('Remote kill command failed with exit code 17', 'exit', { exitCode: 17 });
      }
      fake.emitExit(137);
      fake.emitClose();
    });

    await expect(proc.kill('SIGKILL')).rejects.toMatchObject({
      name: 'KaosSSHRemoteKillError',
      phase: 'exit',
      exitCode: 17,
    });
    expect(fake.closeCalls).toBe(0);
    expect(proc.exitCode).toBeNull();

    await proc.kill('SIGKILL');
    expect(attempts).toBe(2);
    expect(await proc.wait()).toBe(137);
  });

  test('kill(SIGKILL) fails closed on tracking_missing while target is live, and accepts it after remote exit', async () => {
    const fake = createFakeChannel();
    const proc = new SSHProcess(fake.channel as never, undefined, 25, async () => {
      throw new KaosSSHRemoteKillError(
        'Remote kill command failed with exit code 3: KIKI_TREE_MISSING',
        'tracking_missing',
        { exitCode: 3 },
      );
    });

    await expect(proc.kill('SIGKILL')).rejects.toMatchObject({
      name: 'KaosSSHRemoteKillError',
      phase: 'tracking_missing',
      exitCode: 3,
    });
    expect(fake.closeCalls).toBe(0);
    expect(proc.exitCode).toBeNull();

    fake.emitExit(0);
    fake.emitClose();
    expect(await proc.wait()).toBe(0);

    await expect(proc.kill('SIGKILL')).resolves.toBeUndefined();
  });
});

describe('Windows SSH output', () => {
  test('preserves split UTF-8 and renders multiline CLIXML errors without progress records', async () => {
    const bytes = Buffer.from('中文\n#< CLIXML\r\n<Objs>\n<Obj S="progress"><MS>noise</MS></Obj>\n<S S="Error">错误 &amp; detail_x000D__x000A_</S>\n</Objs>\nplain\n');
    const stream = Readable.from([bytes.subarray(0, 1), bytes.subarray(1, 4), bytes.subarray(4)]).pipe(new SshWindowsOutput(936));
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk as Buffer));
    expect(Buffer.concat(chunks).toString('utf8')).toBe('中文\n错误 & detail\r\nplain\n');
  });

  test.each(['Warning', 'warning'])('retains formatted text and %s records around fragmented progress CLIXML', async (streamName) => {
    const formatted = '\r\nPath\r\n----\r\nE:\\scratch\r\nexample.txt\r\n';
    const bytes = Buffer.from(`${formatted}#< CLIXML\r\n<Objs><Obj S="progress"><MS>noise</MS></Obj><S S="${streamName}">example-warning_x000D__x000A_</S></Objs>\r\ntail`);
    const stream = Readable.from(Array.from(bytes, (byte) => Buffer.from([byte]))).pipe(new SshWindowsOutput(936));
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk as Buffer));
    expect(Buffer.concat(chunks).toString('utf8')).toBe(`${formatted}example-warning\r\ntail`);
  });
});
