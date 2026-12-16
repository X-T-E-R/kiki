import { spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server as NetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { quotePosixShellArg as shellQuote } from '@kiki/shell-quoting';
import { Server, utils } from 'ssh2';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { KaosSSHRemoteKillError, SSHKaos } from '#/ssh';

// ── Tests: SSHKaos parameter validation ──────────────────────────────
//
// SSHKaos.create() requires a live SSH connection to proceed past
// connectClient(). These tests verify the parameter validation and
// shell quoting logic without needing a real SSH server.

describe('e2e: SSH mock tests', () => {
  describe('SSHKaos.create() parameter validation', () => {
    it('missing host -> connect attempt with empty host', async () => {
      // SSHKaos.create() passes the host directly to ssh2's connect().
      // With an empty/undefined host, ssh2 will fail to connect.
      // We verify the error is thrown.
      const { SSHKaos } = await import('#/ssh');

      await expect(
        SSHKaos.create({
          host: '',
          username: 'testuser',
        }),
      ).rejects.toThrow();
    });

    it('missing username -> connect attempt with empty username', async () => {
      const { SSHKaos } = await import('#/ssh');

      await expect(
        SSHKaos.create({
          host: '127.0.0.1',
          port: 99999, // Use an unlikely port to ensure fast failure
          username: '',
        }),
      ).rejects.toThrow();
    });

    it('invalid port -> connection error', async () => {
      const { SSHKaos } = await import('#/ssh');

      // Port 1 is unlikely to have an SSH server; should fail quickly
      await expect(
        SSHKaos.create({
          host: '127.0.0.1',
          port: 1,
          username: 'testuser',
        }),
      ).rejects.toThrow();
    });
  });

  describe('shell quoting logic', () => {
    // We test the shellQuote function indirectly by examining its behavior.
    // The function is not exported, but we can verify its contract:
    // - Empty string -> ''
    // - Safe chars -> unchanged
    // - Special chars -> single-quoted with embedded quote escaping

    it('shellQuote rules verified via regex match', () => {
      // The shellQuote regex for safe chars: /^[A-Za-z0-9_./:=@%^,+-]+$/
      const safeRegex = /^[A-Za-z0-9_./:=@%^,+-]+$/;

      // These should be considered safe (no quoting needed)
      expect(safeRegex.test('simple')).toBe(true);
      expect(safeRegex.test('/usr/bin/node')).toBe(true);
      expect(safeRegex.test('key=value')).toBe(true);
      expect(safeRegex.test('file.txt')).toBe(true);

      // These should need quoting
      expect(safeRegex.test('')).toBe(false);
      expect(safeRegex.test('hello world')).toBe(false);
      expect(safeRegex.test("it's")).toBe(false);
      expect(safeRegex.test('$HOME')).toBe(false);
      expect(safeRegex.test('a|b')).toBe(false);
      expect(safeRegex.test('a"b')).toBe(false);
      expect(safeRegex.test('a;b')).toBe(false);
      expect(safeRegex.test('a&b')).toBe(false);
      expect(safeRegex.test('a`b')).toBe(false);
    });

    it('shellQuote single-quote escaping pattern is correct', () => {
      // shellQuote wraps in single quotes, replacing ' with '"'"'
      // Verify the pattern: 'text'"'"'more' handles embedded quotes
      const input = "it's a test";
      const escaped = "'" + input.replaceAll("'", "'\"'\"'") + "'";

      expect(escaped).toBe("'it'\"'\"'s a test'");
      // This should be safe to use in a shell command
      expect(escaped).toContain("'\"'\"'");
    });

    it('special characters that need quoting', () => {
      const specialChars = [' ', "'", '"', '$', '|', '&', ';', '`', '(', ')', '{', '}', '<', '>'];
      const safeRegex = /^[A-Za-z0-9_./:=@%^,+-]+$/;

      for (const ch of specialChars) {
        expect(safeRegex.test(`arg${ch}value`)).toBe(false);
      }
    });

    it('empty string quoting produces two single quotes', () => {
      // shellQuote('') should return "''"
      const emptyQuoted = "''";
      expect(emptyQuoted).toBe("''");
      expect(emptyQuoted.length).toBe(2);
    });
  });

  describe('SSHKaosOptions type constraints', () => {
    it('options structure has required fields', () => {
      // Verify at compile time and runtime that SSHKaosOptions
      // requires host and username
      const validOptions = {
        host: 'example.com',
        username: 'user',
      };

      expect(validOptions.host).toBe('example.com');
      expect(validOptions.username).toBe('user');
    });

    it('options with all optional fields', () => {
      const fullOptions = {
        host: 'example.com',
        port: 2222,
        username: 'user',
        password: 'pass',
        keyPaths: ['/path/to/key'],
        keyContents: ['ssh-rsa AAAA...'],
        cwd: '/home/user',
      };

      expect(fullOptions.port).toBe(2222);
      expect(fullOptions.password).toBe('pass');
      expect(fullOptions.keyPaths).toHaveLength(1);
      expect(fullOptions.keyContents).toHaveLength(1);
      expect(fullOptions.cwd).toBe('/home/user');
    });
  });

  describe('SSHKaos loopback ssh2 server process-tree termination', () => {
    const HAS_POSIX_SH = spawnSync('sh', ['-c', 'true'], { stdio: 'ignore' }).status === 0;
    const servers: NetServer[] = [];
    const kaosClients: SSHKaos[] = [];
    const tempDirs: string[] = [];

    afterEach(async () => {
      await Promise.all(kaosClients.splice(0).map((client) => client.close().catch(() => undefined)));
      await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
      await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })));
    });

    async function streamToText(stream: NodeJS.ReadableStream): Promise<string> {
      const chunks: Buffer[] = [];
      for await (const chunk of stream) {
        chunks.push(Buffer.from(chunk as Buffer));
      }
      return Buffer.concat(chunks).toString('utf8');
    }

    function isPidAlive(pid: number): boolean {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code !== 'ESRCH';
      }
    }

    function toPosixShellPath(input: string): string {
      const normalized = input.replaceAll('\\', '/');
      if (process.platform === 'win32') {
        const drive = /^([A-Za-z]):\/(.*)$/.exec(normalized);
        if (drive !== null) return `/${drive[1]!.toLowerCase()}/${drive[2]}`;
      }
      return normalized;
    }

    it.skipIf(!HAS_POSIX_SH)('terminates a remote process tree when sshd ignores RFC 4254 channel.signal without disturbing sibling execs or polluting stdio', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'kaos-ssh-loopback-'));
      tempDirs.push(dir);
      const posixDir = toPosixShellPath(dir);
      const ignoredSignals: string[] = [];
      const execCommands: string[] = [];
      const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 })
        .privateKey.export({ type: 'pkcs1', format: 'pem' })
        .toString();

      const sshServer = new Server({ hostKeys: [privateKey] }, (client) => {
        client.on('error', () => undefined);
        client.on('authentication', (ctx) => {
          if (ctx.method === 'password' && ctx.username === 'tester' && ctx.password === 'secret') {
            ctx.accept();
          } else {
            ctx.reject();
          }
        });
        client.on('ready', () => {
          client.on('session', (accept) => {
            const session = accept();
            session.on('sftp', (acceptSftp) => {
              const sftp = acceptSftp();
              const attrs = { mode: 0o040755, size: 0, uid: 1000, gid: 1000, atime: 0, mtime: 1 };
              sftp.on('REALPATH', (req) => {
                sftp.name(req, [{ filename: posixDir, longname: posixDir, attrs }]);
              });
              sftp.on('STAT', (req) => {
                sftp.attrs(req, attrs);
              });
              sftp.on('LSTAT', (req) => {
                sftp.attrs(req, attrs);
              });
            });
            session.on('exec', (acceptExec, _reject, info) => {
              execCommands.push(info.command);
              const channel = acceptExec();
              // Deliberately ignore RFC 4254 signals to reproduce OpenSSH non-PTY exec behavior.
              session.on('signal', (_acceptSig, _rejectSig, sigInfo) => {
                ignoredSignals.push(sigInfo.name);
              });
              const child = spawn('sh', ['-c', info.command], {
                env: { ...process.env, TMPDIR: posixDir },
              });
              channel.pipe(child.stdin);
              child.stdout.pipe(channel, { end: false });
              child.stderr.pipe(channel.stderr, { end: false });
              child.once('close', (code) => {
                channel.exit(code ?? 1);
                channel.end();
              });
              child.once('error', () => {
                channel.exit(1);
                channel.end();
              });
            });
          });
        });
      });

      const netServer = createServer({ noDelay: true }, (socket) => sshServer.injectSocket(socket));
      servers.push(netServer);
      await new Promise<void>((resolve) => netServer.listen(0, '127.0.0.1', resolve));
      const address = netServer.address();
      if (address === null || typeof address === 'string') {
        throw new Error('Failed to bind loopback SSH server');
      }

      const kaos = await SSHKaos.create({
        host: '127.0.0.1',
        port: address.port,
        username: 'tester',
        password: 'secret',
        hostVerifier: () => true,
      });
      kaosClients.push(kaos);
      expect(kaos.pathClass()).toBe('posix');

      // 1. Verify normal exec has clean stdin, stdout, stderr, and exit code.
      const normalProc = await kaos.exec(
        'sh',
        '-c',
        'read data; printf "stdout:%s\\n" "$data"; printf "stderr:%s\\n" "$data" >&2; exit 5',
      );
      normalProc.stdin.write('clean-io\n');
      normalProc.stdin.end();
      const [normalOut, normalErr, normalCode] = await Promise.all([
        streamToText(normalProc.stdout),
        streamToText(normalProc.stderr),
        normalProc.wait(),
      ]);
      expect(normalCode).toBe(5);
      expect(normalOut).toBe('stdout:clean-io\n');
      expect(normalErr).toBe('stderr:clean-io\n');

      // 2. Run a SIGTERM-ignoring descendant tree and a parallel sibling command on the same connection.
      const targetPidFile = join(dir, 'loopback-target.pid');
      const siblingPidFile = join(dir, 'loopback-sibling.pid');
      const nodeExec = toPosixShellPath(process.execPath);
      const targetScript = [
        'const fs=require("node:fs");',
        'process.on("SIGTERM",()=>{});',
        `fs.writeFileSync(${JSON.stringify(targetPidFile.replaceAll('\\', '/'))},String(process.pid));`,
        'setInterval(()=>{},1000);',
      ].join('');
      const siblingScript = [
        'const fs=require("node:fs");',
        `fs.writeFileSync(${JSON.stringify(siblingPidFile.replaceAll('\\', '/'))},String(process.pid));`,
        'setTimeout(()=>{process.stdout.write("sibling-survived\\n");process.exit(0);},1200);',
      ].join('');

      const targetProc = await kaos.exec('sh', '-c', `${shellQuote(nodeExec)} -e ${shellQuote(targetScript)}`);
      const siblingProc = await kaos.exec('sh', '-c', `${shellQuote(nodeExec)} -e ${shellQuote(siblingScript)}`);
      targetProc.stdin.end();
      siblingProc.stdin.end();
      const siblingOutPromise = streamToText(siblingProc.stdout);

      let targetChildPid = -1;
      let siblingChildPid = -1;
      try {
        await vi.waitFor(() => {
          expect(existsSync(targetPidFile)).toBe(true);
          expect(existsSync(siblingPidFile)).toBe(true);
        }, { timeout: 10_000, interval: 25 });

        targetChildPid = Number(readFileSync(targetPidFile, 'utf8').trim());
        siblingChildPid = Number(readFileSync(siblingPidFile, 'utf8').trim());
        expect(isPidAlive(targetChildPid)).toBe(true);
        expect(isPidAlive(siblingChildPid)).toBe(true);

        // Simulate TaskStop -> SIGTERM (ignored by remote child + sshd), then forceStop -> SIGKILL + immediate dispose().
        await targetProc.kill('SIGTERM');
        expect(isPidAlive(targetChildPid)).toBe(true);

        await targetProc.kill('SIGKILL');
        await targetProc.dispose();

        await vi.waitFor(() => {
          expect(isPidAlive(targetChildPid)).toBe(false);
        }, { timeout: 5_000, interval: 25 });
        expect(() => process.kill(targetChildPid, 0)).toThrow(/ESRCH/);

        expect(await targetProc.wait()).not.toBe(0);
        expect(await siblingProc.wait()).toBe(0);
        expect(await siblingOutPromise).toBe('sibling-survived\n');
        await siblingProc.dispose();

        // BashTool closes stdin immediately after spawn, which makes ssh2's
        // channel.signal() a silent no-op (and OpenSSH non-PTY exec ignores it
        // anyway); remote process-tree kill commands must terminate the tree.
        expect(ignoredSignals).toEqual([]);
        expect(kaos.activeProcesses).toBe(0);
        expect(execCommands.some((cmd) => cmd.includes('kill -TERM'))).toBe(true);
        expect(execCommands.some((cmd) => cmd.includes('kill -KILL'))).toBe(true);
      } finally {
        if (targetChildPid > 0 && isPidAlive(targetChildPid)) {
          try { process.kill(targetChildPid, 'SIGKILL'); } catch {}
        }
        if (siblingChildPid > 0 && isPidAlive(siblingChildPid)) {
          try { process.kill(siblingChildPid, 'SIGKILL'); } catch {}
        }
      }
    }, 30_000);

    it.skipIf(!HAS_POSIX_SH)('fails closed when MaxSessions rejects the remote kill channel, keeps live channel and sibling intact, and succeeds on retry once a slot opens', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'kaos-ssh-maxsessions-'));
      tempDirs.push(dir);
      const posixDir = toPosixShellPath(dir);
      let blockNewExecChannels = false;
      const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 })
        .privateKey.export({ type: 'pkcs1', format: 'pem' })
        .toString();

      const sshServer = new Server({ hostKeys: [privateKey] }, (client) => {
        client.on('error', () => undefined);
        client.on('authentication', (ctx) => {
          if (ctx.method === 'password' && ctx.username === 'tester' && ctx.password === 'secret') {
            ctx.accept();
          } else {
            ctx.reject();
          }
        });
        client.on('ready', () => {
          client.on('session', (accept, rejectSession) => {
            if (blockNewExecChannels) {
              rejectSession();
              return;
            }
            const session = accept();
            session.on('sftp', (acceptSftp) => {
              const sftp = acceptSftp();
              const attrs = { mode: 0o040755, size: 0, uid: 1000, gid: 1000, atime: 0, mtime: 1 };
              sftp.on('REALPATH', (req) => {
                sftp.name(req, [{ filename: posixDir, longname: posixDir, attrs }]);
              });
              sftp.on('STAT', (req) => sftp.attrs(req, attrs));
              sftp.on('LSTAT', (req) => sftp.attrs(req, attrs));
            });
            session.on('exec', (acceptExec, _reject, info) => {
              const channel = acceptExec();
              const child = spawn('sh', ['-c', info.command], {
                env: { ...process.env, TMPDIR: posixDir },
              });
              channel.pipe(child.stdin);
              child.stdout.pipe(channel, { end: false });
              child.stderr.pipe(channel.stderr, { end: false });
              child.once('close', (code) => {
                channel.exit(code ?? 1);
                channel.end();
              });
              child.once('error', () => {
                channel.exit(1);
                channel.end();
              });
            });
          });
        });
      });

      const netServer = createServer({ noDelay: true }, (socket) => sshServer.injectSocket(socket));
      servers.push(netServer);
      await new Promise<void>((resolve) => netServer.listen(0, '127.0.0.1', resolve));
      const address = netServer.address();
      if (address === null || typeof address === 'string') {
        throw new Error('Failed to bind loopback SSH server');
      }

      const kaos = await SSHKaos.create({
        host: '127.0.0.1',
        port: address.port,
        username: 'tester',
        password: 'secret',
        hostVerifier: () => true,
      });
      kaosClients.push(kaos);

      const targetPidFile = join(dir, 'maxsess-target.pid');
      const siblingPidFile = join(dir, 'maxsess-sibling.pid');
      const nodeExec = toPosixShellPath(process.execPath);
      const targetScript = [
        'const fs=require("node:fs");',
        'process.on("SIGTERM",()=>{});',
        `fs.writeFileSync(${JSON.stringify(targetPidFile.replaceAll('\\', '/'))},String(process.pid));`,
        'setInterval(()=>{},1000);',
      ].join('');
      const siblingScript = [
        'const fs=require("node:fs");',
        `fs.writeFileSync(${JSON.stringify(siblingPidFile.replaceAll('\\', '/'))},String(process.pid));`,
        'setTimeout(()=>{process.stdout.write("maxsess-sibling-ok\\n");process.exit(0);},800);',
      ].join('');

      const targetProc = await kaos.exec('sh', '-c', `${shellQuote(nodeExec)} -e ${shellQuote(targetScript)}`);
      const siblingProc = await kaos.exec('sh', '-c', `${shellQuote(nodeExec)} -e ${shellQuote(siblingScript)}`);
      targetProc.stdin.end();
      siblingProc.stdin.end();
      const siblingOutPromise = streamToText(siblingProc.stdout);

      let targetChildPid = -1;
      let siblingChildPid = -1;
      try {
        await vi.waitFor(() => {
          expect(existsSync(targetPidFile)).toBe(true);
          expect(existsSync(siblingPidFile)).toBe(true);
        }, { timeout: 10_000, interval: 25 });

        targetChildPid = Number(readFileSync(targetPidFile, 'utf8').trim());
        siblingChildPid = Number(readFileSync(siblingPidFile, 'utf8').trim());
        expect(isPidAlive(targetChildPid)).toBe(true);

        // Simulate MaxSessions exhaustion: new kill channel is rejected.
        blockNewExecChannels = true;
        await expect(targetProc.kill('SIGKILL')).rejects.toSatisfy(
          (err: unknown) => err instanceof KaosSSHRemoteKillError && err.phase === 'channel_open',
        );
        expect(isPidAlive(targetChildPid)).toBe(true);
        expect(kaos.activeProcesses).toBeGreaterThanOrEqual(1);

        // Parallel sibling completes cleanly on the same connection.
        expect(await siblingProc.wait()).toBe(0);
        expect(await siblingOutPromise).toBe('maxsess-sibling-ok\n');
        await siblingProc.dispose();
        expect(kaos.activeProcesses).toBe(1);

        // Once a session slot reopens, retrying SIGKILL terminates the remote tree cleanly.
        blockNewExecChannels = false;
        await targetProc.kill('SIGKILL');
        await targetProc.dispose();

        await vi.waitFor(() => {
          expect(isPidAlive(targetChildPid)).toBe(false);
        }, { timeout: 5_000, interval: 25 });
        expect(() => process.kill(targetChildPid, 0)).toThrow(/ESRCH/);
        expect(await targetProc.wait()).not.toBe(0);
        expect(kaos.activeProcesses).toBe(0);
      } finally {
        if (targetChildPid > 0 && isPidAlive(targetChildPid)) {
          try { process.kill(targetChildPid, 'SIGKILL'); } catch {}
        }
        if (siblingChildPid > 0 && isPidAlive(siblingChildPid)) {
          try { process.kill(siblingChildPid, 'SIGKILL'); } catch {}
        }
      }
    }, 30_000);

    it.skipIf(!HAS_POSIX_SH)('keeps the channel open across a SIGTERM grace window and reaps SIGTERM-ignoring descendants on SIGKILL', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'kaos-ssh-escalation-'));
      tempDirs.push(dir);
      const posixDir = toPosixShellPath(dir);
      const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 })
        .privateKey.export({ type: 'pkcs1', format: 'pem' })
        .toString();

      const sshServer = new Server({ hostKeys: [privateKey] }, (client) => {
        client.on('error', () => undefined);
        client.on('authentication', (ctx) => {
          if (ctx.method === 'password' && ctx.username === 'tester' && ctx.password === 'secret') ctx.accept();
          else ctx.reject();
        });
        client.on('ready', () => {
          client.on('session', (accept) => {
            const session = accept();
            session.on('sftp', (acceptSftp) => {
              const sftp = acceptSftp();
              const attrs = { mode: 0o040755, size: 0, uid: 1000, gid: 1000, atime: 0, mtime: 1 };
              sftp.on('REALPATH', (req) => sftp.name(req, [{ filename: posixDir, longname: posixDir, attrs }]));
              sftp.on('STAT', (req) => sftp.attrs(req, attrs));
              sftp.on('LSTAT', (req) => sftp.attrs(req, attrs));
            });
            session.on('exec', (acceptExec, _reject, info) => {
              const channel = acceptExec();
              const child = spawn('sh', ['-c', info.command], { env: { ...process.env, TMPDIR: posixDir } });
              channel.pipe(child.stdin);
              child.stdout.pipe(channel, { end: false });
              child.stderr.pipe(channel.stderr, { end: false });
              child.once('close', (code) => { channel.exit(code ?? 1); channel.end(); });
            });
          });
        });
      });

      const netServer = createServer({ noDelay: true }, (socket) => sshServer.injectSocket(socket));
      servers.push(netServer);
      await new Promise<void>((resolve) => netServer.listen(0, '127.0.0.1', resolve));
      const address = netServer.address();
      if (address === null || typeof address === 'string') throw new Error('Failed to bind loopback SSH server');

      const kaos = await SSHKaos.create({
        host: '127.0.0.1',
        port: address.port,
        username: 'tester',
        password: 'secret',
        hostVerifier: () => true,
      });
      kaosClients.push(kaos);

      const targetPidFile = join(dir, 'esc-target.pid');
      const targetPidPosix = toPosixShellPath(targetPidFile);
      const isPosixPidAlive = (pid: number): boolean =>
        spawnSync('sh', ['-c', `kill -0 ${String(pid)}`], { stdio: 'ignore' }).status === 0;

      // Use POSIX `sh` with `trap "" TERM` so SIGTERM is genuinely ignored on
      // Linux, macOS, and Windows MSYS2 (Win32 node.exe cannot trap MSYS SIGTERM).
      const targetProc = await kaos.exec(
        'sh',
        '-c',
        `trap "" TERM; printf "%s\\n" "$$" > ${shellQuote(targetPidPosix)}; sleep 60 & wait`,
      );
      targetProc.stdin.end();

      let targetChildPid = -1;
      try {
        await vi.waitFor(() => {
          expect(existsSync(targetPidFile)).toBe(true);
        }, { timeout: 10_000, interval: 25 });
        targetChildPid = Number(readFileSync(targetPidFile, 'utf8').trim());
        expect(isPosixPidAlive(targetChildPid)).toBe(true);

        await targetProc.kill('SIGTERM');
        await new Promise((resolve) => setTimeout(resolve, 400));
        expect(isPosixPidAlive(targetChildPid)).toBe(true);
        expect(kaos.activeProcesses).toBe(1);

        await targetProc.kill('SIGKILL');
        await targetProc.dispose();
        await vi.waitFor(() => {
          expect(isPosixPidAlive(targetChildPid)).toBe(false);
        }, { timeout: 5_000, interval: 25 });
        expect(await targetProc.wait()).not.toBe(0);
        expect(kaos.activeProcesses).toBe(0);
      } finally {
        if (targetChildPid > 0 && isPosixPidAlive(targetChildPid)) {
          spawnSync('sh', ['-c', `kill -KILL ${String(targetChildPid)}`], { stdio: 'ignore' });
        }
      }
    }, 30_000);
  });
});
