import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';

import { quotePosixShellArg as shellQuote } from '@kiki/shell-quoting';
import { descendantsOfType, parse, type SyntaxNode } from '@kiki/tree-sitter-bash';
import { KaosFileExistsError, KaosValueError } from '#/errors';
import {
  KaosConnectionError,
  KaosFileNotFoundError,
  KaosPermissionError,
  KaosSSHError,
  quotePowerShellSingle,
  SSHKaos,
} from '#/ssh';
import {
  buildPosixKillCommand,
  buildWindowsKillScript,
  createProcessTreeToken,
  parsePosixRememberedTree,
  wrapPosixTrackedCommand,
  wrapWindowsTrackedScript,
} from '#/ssh-process-tree';
import type { StatResult } from '#/types';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, test, vi } from 'vitest';

// Environment variable configuration for SSH connection
const SSH_SMOKE = process.env['KAOS_SSH_SMOKE'] === '1';
const SSH_HOST = process.env['KAOS_SSH_HOST'] ?? '127.0.0.1';
const SSH_PORT = Number(process.env['KAOS_SSH_PORT'] ?? '22');
const SSH_USERNAME = process.env['KAOS_SSH_USERNAME'];
const SSH_PASSWORD = process.env['KAOS_SSH_PASSWORD'];
const SSH_KEY_PATHS = process.env['KAOS_SSH_KEY_PATHS']?.split(',').filter(Boolean);
const SSH_KEY_CONTENTS = process.env['KAOS_SSH_KEY_CONTENTS']?.split('|||').filter(Boolean);

// S_IFMT mask and file type constants
const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;
const S_IFREG = 0o100000;

function uninitializedSsh(): SSHKaos {
  const instance = Object.create(SSHKaos.prototype) as SSHKaos;
  (instance as unknown as { _osEnv: { osKind: string; osArch: string; osVersion: string; shellName: string; shellPath: string } })._osEnv = {
    osKind: 'POSIX', osArch: 'unknown', osVersion: 'unknown', shellName: 'sh', shellPath: '/bin/sh',
  };
  return instance;
}

async function streamToBuffer(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.from(chunk as Buffer));
  }
  return Buffer.concat(chunks);
}

// Explicit opt-in smoke: set KAOS_SSH_SMOKE=1 plus SSH credentials.
describe.skipIf(process.platform === 'win32' || !SSH_SMOKE)('SSHKaos smoke', () => {
  let sshKaos: SSHKaos;
  let remoteBase = '';

  beforeAll(async () => {
    if (SSH_USERNAME === undefined) {
      throw new Error('KAOS_SSH_SMOKE=1 requires KAOS_SSH_USERNAME');
    }

    // Dynamic import to avoid compilation errors when ssh2 is not available
    const { SSHKaos: SSHKaosClass } = await import('#/ssh');
    sshKaos = await SSHKaosClass.create({
      host: SSH_HOST,
      port: SSH_PORT,
      username: SSH_USERNAME,
      password: SSH_PASSWORD,
      keyPaths: SSH_KEY_PATHS,
      keyContents: SSH_KEY_CONTENTS,
    });
  });

  beforeEach(async () => {
    // Create an isolated remote directory for each test
    const uuid = Math.random().toString(36).slice(2);
    remoteBase = `${sshKaos.gethome()}/.kaos_test_${process.pid}_${uuid}`;
    await sshKaos.mkdir(remoteBase, { parents: true, existOk: true });
    await sshKaos.chdir(remoteBase);
  });

  afterEach(async () => {
    // Cleanup the remote directory best-effort, but always restore cwd.
    if (remoteBase.length > 0) {
      try {
        const proc = await sshKaos.exec('rm', '-rf', remoteBase);
        await proc.wait();
      } finally {
        remoteBase = '';
        await sshKaos.chdir(sshKaos.gethome());
      }
    }
  });

  afterAll(async () => {
    if (sshKaos) await sshKaos.close();
  });

  test('pathClass, home, and cwd', () => {
    const home = sshKaos.gethome();
    const cwd = sshKaos.getcwd();

    expect(sshKaos.pathClass()).toBe('posix');
    expect(home.length).toBeGreaterThan(0);
    expect(cwd.length).toBeGreaterThan(0);
    // Home should be absolute
    expect(home.startsWith('/')).toBe(true);
    // cwd should be absolute
    expect(cwd.startsWith('/')).toBe(true);
  });

  test('cwd defaults to home immediately after connect', () => {
    // A freshly connected session sets cwd to the remote home directory,
    // so the two must be string-equal before any chdir.
    expect(sshKaos.getcwd()).toBe(sshKaos.gethome());
  });

  test('chdir updates real path', async () => {
    await sshKaos.chdir(remoteBase);
    expect(sshKaos.getcwd()).toBe(remoteBase);

    await sshKaos.mkdir(remoteBase + '/child', { existOk: true });
    await sshKaos.chdir('child');
    expect(sshKaos.getcwd()).toBe(remoteBase + '/child');

    await sshKaos.chdir('..');
    expect(sshKaos.getcwd()).toBe(remoteBase);
  });

  test('exec respects cwd', async () => {
    await sshKaos.chdir(remoteBase);

    const proc = await sshKaos.exec('pwd');
    const out = (await streamToBuffer(proc.stdout)).toString().trim();
    const code = await proc.wait();

    expect(code).toBe(0);
    expect(out).toBe(remoteBase);
  });

  test('exec wait before read', async () => {
    const proc = await sshKaos.exec('echo', 'output');

    const exitCode = await proc.wait();
    const output = (await streamToBuffer(proc.stdout)).toString().trim();

    expect(exitCode).toBe(0);
    expect(output).toBe('output');
  });

  test('mkdir respects existOk', async () => {
    const nestedDir = remoteBase + '/deep/level';

    await sshKaos.mkdir(nestedDir, { parents: true, existOk: false });

    // Python test_mkdir_respects_exist_ok pins `pytest.raises(FileExistsError)`
    // — match that strength by asserting the specific KaosFileExistsError class
    // rather than any throwable.
    await expect(sshKaos.mkdir(nestedDir, { existOk: false })).rejects.toBeInstanceOf(
      KaosFileExistsError,
    );

    await sshKaos.mkdir(nestedDir, { parents: true, existOk: true });
  });

  test('stat reports directory and file metadata', async () => {
    const dirStat = await sshKaos.stat(remoteBase, { followSymlinks: false });
    expect((dirStat.stMode & S_IFMT) === S_IFDIR).toBe(true);

    const filePath = remoteBase + '/payload.txt';
    const payload = 'metadata';
    await sshKaos.writeText(filePath, payload);

    const fileStat = await sshKaos.stat(filePath);
    expect((fileStat.stMode & S_IFMT) === S_IFREG).toBe(true);
    expect(fileStat.stSize).toBe(payload.length);
    expect(fileStat.stNlink).toBeGreaterThanOrEqual(0);
  });

  test('file roundtrip via SSH', async () => {
    await sshKaos.chdir(remoteBase);

    const textPath = remoteBase + '/text.txt';
    const bytesPath = remoteBase + '/blob.bin';

    const textPayload = 'Hello SSH\n';
    const appended = 'More data\n';
    const written = await sshKaos.writeText(textPath, textPayload);
    expect(written).toBe(textPayload.length);

    const appendedLen = await sshKaos.writeText(textPath, appended, { mode: 'a' });
    expect(appendedLen).toBe(appended.length);

    const fullText = await sshKaos.readText(textPath);
    expect(fullText).toBe(textPayload + appended);

    const lines: string[] = [];
    for await (const line of sshKaos.readLines(textPath)) {
      lines.push(line);
    }
    expect(lines).toEqual(['Hello SSH', 'More data']);

    const bytesPayload = Buffer.from(Array.from({ length: 32 }, (_, i) => i));
    const bytesWritten = await sshKaos.writeBytes(bytesPath, bytesPayload);
    expect(bytesWritten).toBe(bytesPayload.length);

    const roundtrip = await sshKaos.readBytes(bytesPath);
    expect(Buffer.compare(roundtrip, bytesPayload)).toBe(0);

    expect(sshKaos.getcwd()).toBe(remoteBase);
  });

  test('iterdir lists child entries', async () => {
    await sshKaos.writeText(remoteBase + '/file1.txt', '1');
    await sshKaos.writeText(remoteBase + '/file2.log', '2');
    await sshKaos.mkdir(remoteBase + '/subdir', { existOk: true });

    const entries: string[] = [];
    for await (const entry of sshKaos.iterdir(remoteBase)) {
      entries.push(entry);
    }
    const names = new Set(entries.map((e) => e.split('/').pop()!));

    expect(names).toEqual(new Set(['file1.txt', 'file2.log', 'subdir']));
  });

  test('glob is case sensitive', async () => {
    await sshKaos.writeText(remoteBase + '/file.log', 'lowercase');
    await sshKaos.writeText(remoteBase + '/FILE.LOG', 'uppercase');

    const matches = new Set<string>();
    for await (const path of sshKaos.glob(remoteBase, '*.log')) {
      matches.add(path);
    }
    expect(matches.has(remoteBase + '/file.log')).toBe(true);
    expect(matches.has(remoteBase + '/FILE.LOG')).toBe(false);

    await expect(async () => {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      for await (const _ of sshKaos.glob(remoteBase, '*.log', { caseSensitive: false })) {
        // should throw before yielding
      }
    }).rejects.toThrow('Case insensitive glob is not supported');
  });

  test('exec streams stdout and stderr', async () => {
    const proc = await sshKaos.exec('sh', '-c', "printf 'out\\n' && printf 'err\\n' 1>&2");

    const [stdoutData, stderrData] = await Promise.all([
      streamToBuffer(proc.stdout),
      streamToBuffer(proc.stderr),
    ]);
    const exitCode = await proc.wait();

    expect(exitCode).toBe(0);
    expect(proc.exitCode).toBe(0);
    expect(stdoutData.toString().trim()).toBe('out');
    expect(stderrData.toString().trim()).toBe('err');
  });

  // NOTE: these execWithEnv tests require the remote sshd to accept the
  // injected variable names via its `AcceptEnv` directive (or an equivalent
  // mechanism). Stock OpenSSH only whitelists LANG/LC_*; if the test server
  // is not configured to accept KAOS_TEST_*, these tests will fail — which
  // is exactly the signal we want (it reveals the silent env-drop bug that
  // the Python version has).
  test('execWithEnv delivers a single env var to the remote process', async () => {
    const proc = await sshKaos.execWithEnv(['sh', '-c', 'printf "%s" "${KAOS_TEST_MARKER}"'], {
      KAOS_TEST_MARKER: 'beacon42',
    });
    const out = (await streamToBuffer(proc.stdout)).toString();
    const code = await proc.wait();

    expect(code).toBe(0);
    expect(out).toBe('beacon42');
  });

  test('execWithEnv delivers multiple env vars', async () => {
    const proc = await sshKaos.execWithEnv(
      ['sh', '-c', 'printf "%s|%s" "${KAOS_TEST_A}" "${KAOS_TEST_B}"'],
      { KAOS_TEST_A: 'hello', KAOS_TEST_B: 'world' },
    );
    const out = (await streamToBuffer(proc.stdout)).toString();
    const code = await proc.wait();

    expect(code).toBe(0);
    expect(out).toBe('hello|world');
  });

  test('execWithEnv preserves values with shell metacharacters', async () => {
    // Single quotes, dollar signs, backticks, pipes, ampersands, redirects,
    // double quotes, and a backslash — anything an unsafe impl might mangle.
    const value = `it's $HOME \`id\`; | & < > " \\`;
    const proc = await sshKaos.execWithEnv(['sh', '-c', 'printf "%s" "${KAOS_TEST_VALUE}"'], {
      KAOS_TEST_VALUE: value,
    });
    const out = (await streamToBuffer(proc.stdout)).toString();
    const code = await proc.wait();

    expect(code).toBe(0);
    expect(out).toBe(value);
  });

  test('exec rejects empty command', async () => {
    await expect((sshKaos.exec as (...args: string[]) => Promise<unknown>)()).rejects.toThrow();
  });

  test('process kill updates returncode', async () => {
    const proc = await sshKaos.exec('sh', '-c', 'echo ready; sleep 30');

    // Read the first line to know the process has started
    const firstChunk = await new Promise<Buffer>((resolve) => {
      proc.stdout.once('data', (chunk: Buffer) => {
        resolve(chunk);
      });
    });
    expect(firstChunk.toString().trim()).toBe('ready');
    expect(proc.exitCode).toBeNull();

    await proc.kill();
    const exitCode = await proc.wait();

    expect(exitCode).not.toBe(0);
    expect(proc.exitCode).toBe(exitCode);
    expect(proc.pid).toBe(-1);
  });
});

// These tests don't need a live SSH connection — they exercise the
// argument-validation guards that run before any network I/O. We invoke the
// methods through the prototype so no real instance is constructed.
describe('SSHKaos argument validation', () => {
  it('exec() throws with the correct class name when args is empty', () => {
    const fakeThis = {} as SSHKaos;
    expect(() => SSHKaos.prototype.exec.call(fakeThis)).toThrow(KaosValueError);
    expect(() => SSHKaos.prototype.exec.call(fakeThis)).toThrow(/SSHKaos\.exec\(\)/);
  });

  it('execWithEnv() throws with the correct class name when args is empty', () => {
    const fakeThis = {} as SSHKaos;
    expect(() => SSHKaos.prototype.execWithEnv.call(fakeThis, [])).toThrow(KaosValueError);
    expect(() => SSHKaos.prototype.execWithEnv.call(fakeThis, [])).toThrow(
      /SSHKaos\.execWithEnv\(\)/,
    );
  });

  // glob() is an async generator, so the caseSensitive=false guard fires on
  // the first pull rather than at call-time. We verify both the error class
  // (KaosValueError) and the fact that it rejects before touching SFTP.
  it('glob(caseSensitive: false) rejects with KaosValueError', async () => {
    const instance = uninitializedSsh();
    const internal = instance as unknown as { _cwd: string; _sftp: unknown };
    internal._cwd = '/tmp';
    internal._sftp = {};

    const gen = instance.glob('/some/path', '*', { caseSensitive: false });
    await expect(gen.next()).rejects.toBeInstanceOf(KaosValueError);
  });
});

// chdir should refuse to treat a regular file (or anything that isn't a
// directory) as the new working directory. Without this guard, `sftp.realpath`
// happily returns file paths and later relative reads/writes/execs would
// resolve against a file — silently wrong. We exercise this by constructing
// a fake SFTP that returns a file stat so the test needs no live SSH.
describe('SSHKaos.chdir directory validation', () => {
  // Minimal SFTPWrapper stub with only the methods chdir needs.
  function makeFakeSftp(target: string, isDir: boolean): unknown {
    return {
      realpath(_path: string, cb: (err: Error | null | undefined, absPath: string) => void): void {
        cb(null, target);
      },
      stat(
        _path: string,
        cb: (err: Error | null | undefined, stats: Record<string, unknown>) => void,
      ): void {
        cb(null, {
          mode: isDir ? 0o040755 : 0o100644,
          size: 0,
          uid: 0,
          gid: 0,
          atime: 0,
          mtime: 0,
          isDirectory: () => isDir,
          isFile: () => !isDir,
          isSymbolicLink: () => false,
          isSocket: () => false,
          isCharacterDevice: () => false,
          isBlockDevice: () => false,
          isFIFO: () => false,
        });
      },
    };
  }

  function makeFakeInstance(sftp: unknown, cwd: string): SSHKaos {
    // Bypass the real constructor (which requires a live ssh2 client) and
    // populate just the private fields that chdir touches.
    const instance = uninitializedSsh();
    const internal = instance as unknown as { _sftp: unknown; _cwd: string };
    internal._sftp = sftp;
    internal._cwd = cwd;
    return instance;
  }

  it('rejects a target that resolves to a regular file', async () => {
    const target = '/tmp/not-a-dir.txt';
    const sftp = makeFakeSftp(target, /*isDir=*/ false);
    const kaos = makeFakeInstance(sftp, '/tmp');

    await expect(kaos.chdir(target)).rejects.toThrow(KaosValueError);
    await expect(kaos.chdir(target)).rejects.toThrow(/not a directory/);
    // cwd must remain unchanged on failure.
    expect(kaos.getcwd()).toBe('/tmp');
  });

  it('accepts a target that resolves to a directory', async () => {
    const target = '/tmp/real-dir';
    const sftp = makeFakeSftp(target, /*isDir=*/ true);
    const kaos = makeFakeInstance(sftp, '/tmp');

    await kaos.chdir(target);
    expect(kaos.getcwd()).toBe(target);
  });
});

// These tests pin the SFTPError → KaosError mapping contract. They use a
// fake SFTPWrapper that invokes callbacks with errors carrying the standard
// SFTP status codes (NO_SUCH_FILE=2, PERMISSION_DENIED=3), so they run in
// CI without needing a live SSH connection.
//
// The mapping lives in the promisified SFTP helpers in ssh.ts, so every
// SSHKaos method that touches SFTP automatically throws a KaosSSHError
// subclass (KaosFileNotFoundError / KaosPermissionError / …) instead of
// the raw ssh2 error.
describe('SSHKaos SFTP error mapping', () => {
  const NO_SUCH_FILE = 2;
  const PERMISSION_DENIED = 3;

  interface FailingMethods {
    stat?: boolean;
    lstat?: boolean;
    readFile?: boolean;
    writeFile?: boolean;
    appendFile?: boolean;
    mkdir?: boolean;
    readdir?: boolean;
  }

  function makeSftpError(errorCode: number): Error {
    const err = new Error('simulated SFTP error');
    (err as unknown as { code: number }).code = errorCode;
    return err;
  }

  // Minimal SFTPWrapper stub. For each I/O method, when `failing[method]` is
  // true the callback is invoked with an error carrying `code`; otherwise
  // a harmless default is returned. Only the methods that SSHKaos actually
  // calls need to be stubbed.
  function makeFakeSftp(errorCode: number, failing: FailingMethods): unknown {
    const dirStats = {
      mode: 0o040755,
      size: 0,
      uid: 0,
      gid: 0,
      atime: 0,
      mtime: 0,
      isDirectory: (): boolean => true,
      isFile: (): boolean => false,
      isSymbolicLink: (): boolean => false,
      isSocket: (): boolean => false,
      isCharacterDevice: (): boolean => false,
      isBlockDevice: (): boolean => false,
      isFIFO: (): boolean => false,
    };

    return {
      realpath(path: string, cb: (err: Error | null, abs: string) => void): void {
        cb(null, path);
      },
      stat(_path: string, cb: (err: Error | null, stats?: unknown) => void): void {
        if (failing.stat === true) {
          cb(makeSftpError(errorCode));
          return;
        }
        cb(null, dirStats);
      },
      lstat(_path: string, cb: (err: Error | null, stats?: unknown) => void): void {
        if (failing.lstat === true) {
          cb(makeSftpError(errorCode));
          return;
        }
        cb(null, dirStats);
      },
      readFile(_path: string, cb: (err: Error | null, data?: Buffer) => void): void {
        if (failing.readFile === true) {
          cb(makeSftpError(errorCode));
          return;
        }
        cb(null, Buffer.alloc(0));
      },
      writeFile(_path: string, _data: unknown, cb: (err: Error | null) => void): void {
        if (failing.writeFile === true) {
          cb(makeSftpError(errorCode));
          return;
        }
        cb(null);
      },
      appendFile(_path: string, _data: unknown, cb: (err: Error | null) => void): void {
        if (failing.appendFile === true) {
          cb(makeSftpError(errorCode));
          return;
        }
        cb(null);
      },
      mkdir(_path: string, cb: (err: Error | null) => void): void {
        if (failing.mkdir === true) {
          cb(makeSftpError(errorCode));
          return;
        }
        cb(null);
      },
      readdir(_path: string, cb: (err: Error | null, list?: unknown[]) => void): void {
        if (failing.readdir === true) {
          cb(makeSftpError(errorCode));
          return;
        }
        cb(null, []);
      },
      // exists() always reports the file is absent so plain mkdir takes the
      // create path (where `failing.mkdir` decides the outcome).
      exists(_path: string, cb: (exists: boolean) => void): void {
        cb(false);
      },
    };
  }

  function makeFakeKaos(sftp: unknown): SSHKaos {
    const instance = uninitializedSsh();
    const internal = instance as unknown as { _sftp: unknown; _cwd: string; _home: string };
    internal._sftp = sftp;
    internal._cwd = '/';
    internal._home = '/';
    return instance;
  }

  // ── stat(): the one method that already wraps errors. ────────────────

  it('stat() maps NO_SUCH_FILE → KaosFileNotFoundError', async () => {
    const kaos = makeFakeKaos(makeFakeSftp(NO_SUCH_FILE, { stat: true }));
    await expect(kaos.stat('/missing')).rejects.toBeInstanceOf(KaosFileNotFoundError);
  });

  it('stat() maps PERMISSION_DENIED → KaosPermissionError', async () => {
    const kaos = makeFakeKaos(makeFakeSftp(PERMISSION_DENIED, { stat: true }));
    await expect(kaos.stat('/forbidden')).rejects.toBeInstanceOf(KaosPermissionError);
  });

  it('stat({ followSymlinks: false }) wraps lstat errors the same way', async () => {
    const kaos = makeFakeKaos(makeFakeSftp(NO_SUCH_FILE, { lstat: true }));
    await expect(kaos.stat('/missing', { followSymlinks: false })).rejects.toBeInstanceOf(
      KaosFileNotFoundError,
    );
  });

  it('stat() wraps unmapped failures as the base KaosSSHError', async () => {
    // FAILURE=4 is not specifically mapped → generic KaosSSHError.
    const kaos = makeFakeKaos(makeFakeSftp(4, { stat: true }));
    await expect(kaos.stat('/x')).rejects.toBeInstanceOf(KaosSSHError);
  });

  it('stat() maps NO_CONNECTION → KaosConnectionError', async () => {
    // SFTP STATUS_CODE.NO_CONNECTION = 6
    const kaos = makeFakeKaos(makeFakeSftp(6, { stat: true }));
    await expect(kaos.stat('/x')).rejects.toBeInstanceOf(KaosConnectionError);
  });

  it('stat() maps CONNECTION_LOST → KaosConnectionError', async () => {
    // SFTP STATUS_CODE.CONNECTION_LOST = 7
    const kaos = makeFakeKaos(makeFakeSftp(7, { stat: true }));
    await expect(kaos.stat('/x')).rejects.toBeInstanceOf(KaosConnectionError);
  });

  it('stat() wraps errors without a numeric code as generic KaosSSHError', async () => {
    // An error object whose `.code` is not a number (or absent entirely)
    // must still be wrapped — the mapSftpError fallback should kick in.
    const sftp = {
      realpath(p: string, cb: (err: Error | null, abs: string) => void): void {
        cb(null, p);
      },
      stat(_p: string, cb: (err: Error | null) => void): void {
        // Error with no .code field
        cb(new Error('no code here'));
      },
    };
    const kaos = makeFakeKaos(sftp);
    const err = await kaos.stat('/x').catch((error: unknown) => error);
    expect(err).toBeInstanceOf(KaosSSHError);
    expect((err as KaosSSHError).message).toContain('no code here');
  });

  it('stat() wraps non-Error rejections by stringifying them', async () => {
    // The helper's getErrorMessage fallback handles non-Error values by
    // calling String(error). Reject with a plain string and verify the
    // wrap still produces a KaosSSHError with the string in the message.
    const sftp = {
      realpath(p: string, cb: (err: Error | null, abs: string) => void): void {
        cb(null, p);
      },
      stat(_p: string, cb: (err: unknown) => void): void {
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
        cb('raw-string-rejection');
      },
    };
    const kaos = makeFakeKaos(sftp);
    const err = await kaos.stat('/x').catch((error: unknown) => error);
    expect(err).toBeInstanceOf(KaosSSHError);
    expect((err as KaosSSHError).message).toContain('raw-string-rejection');
  });

  it('chdir() propagates a realpath failure as a KaosSSHError', async () => {
    // sftpRealpath now runs through mapSftpError too — pin that contract.
    const sftp = {
      realpath(_p: string, cb: (err: Error) => void): void {
        const err = new Error('realpath broke');
        (err as unknown as { code: number }).code = 2;
        cb(err);
      },
      stat(_p: string, _cb: unknown): void {
        throw new Error('should not be called');
      },
    };
    const instance = uninitializedSsh();
    const internal = instance as unknown as { _sftp: unknown; _cwd: string };
    internal._sftp = sftp;
    internal._cwd = '/';
    await expect(instance.chdir('/missing')).rejects.toBeInstanceOf(KaosFileNotFoundError);
  });

  // ── Other I/O methods: mapping is pushed into the promisified helpers
  // in ssh.ts so every method gets the same wrapping for free. ─────────

  it('readText() maps NO_SUCH_FILE → KaosFileNotFoundError', async () => {
    const kaos = makeFakeKaos(makeFakeSftp(NO_SUCH_FILE, { readFile: true }));
    await expect(kaos.readText('/missing')).rejects.toBeInstanceOf(KaosFileNotFoundError);
  });

  it('readBytes() maps NO_SUCH_FILE → KaosFileNotFoundError', async () => {
    const kaos = makeFakeKaos(makeFakeSftp(NO_SUCH_FILE, { readFile: true }));
    await expect(kaos.readBytes('/missing')).rejects.toBeInstanceOf(KaosFileNotFoundError);
  });

  it('writeText() maps PERMISSION_DENIED → KaosPermissionError', async () => {
    const kaos = makeFakeKaos(makeFakeSftp(PERMISSION_DENIED, { writeFile: true }));
    await expect(kaos.writeText('/forbidden', 'data')).rejects.toBeInstanceOf(KaosPermissionError);
  });

  it('writeText(append) maps PERMISSION_DENIED → KaosPermissionError', async () => {
    const kaos = makeFakeKaos(makeFakeSftp(PERMISSION_DENIED, { appendFile: true }));
    await expect(kaos.writeText('/forbidden', 'data', { mode: 'a' })).rejects.toBeInstanceOf(
      KaosPermissionError,
    );
  });

  it('writeBytes() maps PERMISSION_DENIED → KaosPermissionError', async () => {
    const kaos = makeFakeKaos(makeFakeSftp(PERMISSION_DENIED, { writeFile: true }));
    await expect(kaos.writeBytes('/forbidden', Buffer.from('x'))).rejects.toBeInstanceOf(
      KaosPermissionError,
    );
  });

  it('mkdir() maps PERMISSION_DENIED → KaosPermissionError', async () => {
    const kaos = makeFakeKaos(makeFakeSftp(PERMISSION_DENIED, { mkdir: true }));
    await expect(kaos.mkdir('/forbidden')).rejects.toBeInstanceOf(KaosPermissionError);
  });

  it('iterdir() maps NO_SUCH_FILE → KaosFileNotFoundError', async () => {
    const kaos = makeFakeKaos(makeFakeSftp(NO_SUCH_FILE, { readdir: true }));
    const gen = kaos.iterdir('/missing');
    await expect(gen.next()).rejects.toBeInstanceOf(KaosFileNotFoundError);
  });
});

// These tests exercise the pure command-building logic behind execWithEnv
// without needing a live SSH connection. The actual end-to-end delivery of
// env vars is validated by the smoke tests above when KAOS_SSH_SMOKE=1.
describe('SSHKaos._buildExecCommand', () => {
  // Bracket access so we can reach the private static helper from tests
  // without changing its visibility in the public API.
  const build = (
    SSHKaos as unknown as {
      _buildExecCommand: (args: string[], cwd: string, env?: Record<string, string>) => string;
    }
  )._buildExecCommand;

  it('cd prefix + bare command when no env is supplied', () => {
    expect(build(['ls', '-la'], '/home/user')).toBe('cd /home/user && ls -la');
  });

  it('injects inline assignments before the command', () => {
    expect(build(['echo', 'x'], '/home/user', { FOO: 'bar' })).toBe(
      'cd /home/user && FOO=bar echo x',
    );
  });

  it('injects multiple env vars in declaration order', () => {
    const out = build(['sh', '-c', 'echo $A $B'], '/home/user', { A: '1', B: '2' });
    expect(out).toBe("cd /home/user && A=1 B=2 sh -c 'echo $A $B'");
  });

  it('quotes values containing shell metacharacters', () => {
    // Single quote in value → shellQuote escapes via the '"'"' trick.
    expect(build(['cmd'], '/home/user', { V: "it's" })).toBe(`cd /home/user && V='it'"'"'s' cmd`);
    // Dollar sign, backticks, pipe, ampersand → single-quoted wholesale.
    expect(build(['cmd'], '/home/user', { V: '$HOME `id` | &' })).toBe(
      `cd /home/user && V='$HOME \`id\` | &' cmd`,
    );
  });

  it('quotes an empty value as empty single quotes', () => {
    expect(build(['cmd'], '/home/user', { V: '' })).toBe("cd /home/user && V='' cmd");
  });

  it('rejects env var names that are not valid POSIX identifiers', () => {
    expect(() => build(['cmd'], '/home/user', { '1BAD': 'x' })).toThrow(KaosValueError);
    expect(() => build(['cmd'], '/home/user', { 'WITH SPACE': 'x' })).toThrow(KaosValueError);
    expect(() => build(['cmd'], '/home/user', { 'WITH=EQUALS': 'x' })).toThrow(KaosValueError);
    expect(() => build(['cmd'], '/home/user', { '': 'x' })).toThrow(KaosValueError);
  });

  it('accepts underscored and mixed-case identifiers', () => {
    expect(build(['cmd'], '/home/user', { _UNDER: '1', camelCase: '2' })).toBe(
      'cd /home/user && _UNDER=1 camelCase=2 cmd',
    );
  });

  it('skips the cd prefix when cwd is the empty string', () => {
    expect(build(['cmd', 'arg'], '', { FOO: 'bar' })).toBe('FOO=bar cmd arg');
  });

  it('quotes cwd paths with spaces and special characters', () => {
    expect(build(['cmd'], "/home/u ser's dir")).toBe(`cd '/home/u ser'"'"'s dir' && cmd`);
  });

  it('omits the assignment section entirely when env is an empty object', () => {
    // Matches the behavior of plain exec() — no leading space, no KEY=...
    expect(build(['cmd', 'arg'], '/home/user', {})).toBe('cd /home/user && cmd arg');
  });

  test('quotePowerShellSingle doubles ASCII and Unicode curly single quotes to block injection', () => {
    expect(quotePowerShellSingle('Bob\u2019s Folder')).toBe("'Bob\u2019\u2019s Folder'");
    expect(quotePowerShellSingle('a\u2018b\u2019c\u201Ad\u201Be\'f')).toBe(
      "'a\u2018\u2018b\u2019\u2019c\u201A\u201Ad\u201B\u201Be''f'",
    );
    const buildWinScript = (SSHKaos as unknown as {
      _buildWindowsScript: (script: string, cwd: string, env?: Record<string, string>) => string;
    })._buildWindowsScript;
    const buildWinExec = (SSHKaos as unknown as {
      _buildWindowsExecCommand: (args: string[], cwd: string, env?: Record<string, string>) => string;
    })._buildWindowsExecCommand;
    const payload = 'Bob\u2019; Write-Output INJECTED; \u2018';
    const scriptOut = buildWinScript('Write-Output ok', `C:\\Users\\${payload}`, { SAFE_ENV: payload });
    expect(scriptOut).toContain(`Set-Location -LiteralPath 'C:\\Users\\Bob\u2019\u2019; Write-Output INJECTED; \u2018\u2018'`);
    expect(scriptOut).toContain(`$env:SAFE_ENV='Bob\u2019\u2019; Write-Output INJECTED; \u2018\u2018'`);
    const execOut = buildWinExec(['cmd.exe', '/c', payload], '');
    expect(execOut).toContain(`'Bob\u2019\u2019; Write-Output INJECTED; \u2018\u2018'`);
  });
});

describe.skipIf(process.platform !== 'win32')('Windows SSH script formatting', () => {
  const build = (SSHKaos as unknown as {
    _buildWindowsScript: (script: string, cwd: string, env?: Record<string, string>) => string;
  })._buildWindowsScript;

  async function run(script: string, cwd = process.cwd(), env?: Record<string, string>) {
    const source = `$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); ${build(script, cwd, env)}`;
    const child = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(source, 'utf16le').toString('base64')]);
    const result = new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    child.stdin.end();
    const [stdout, stderr, code] = await Promise.all([streamToBuffer(child.stdout), streamToBuffer(child.stderr), result]);
    return { stdout: stdout.toString('utf8'), stderr: stderr.toString('utf8'), code };
  }

  it('prevents curly-quote PowerShell injection in env and args while preserving Bob’s Folder', async () => {
    const injection = 'Bob\u2019; Write-Output INJECTED-FROM-ENV; \u2018';
    const result = await run('[Console]::Out.Write($env:KIKI_TEST_CURLY)', process.cwd(), {
      KIKI_TEST_CURLY: injection,
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(injection);
    expect(result.stdout).not.toContain('\nINJECTED-FROM-ENV');

    const folderResult = await run('[Console]::Out.Write($env:KIKI_TEST_FOLDER)', process.cwd(), {
      KIKI_TEST_FOLDER: 'Bob\u2019s Folder',
    });
    expect(folderResult.code).toBe(0);
    expect(folderResult.stdout).toBe('Bob\u2019s Folder');
  });

  it.each(['\\', '/'])('renders PathInfo and subsequent pipeline text with %s cwd separators', async (separator) => {
    const cwd = process.cwd().replaceAll('\\', separator);
    const result = await run("Get-Location; 'alpha', 'beta' | Select-Object -First 1", cwd);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain(win32.normalize(cwd));
    expect(result.stdout).toContain('alpha');
    expect(result.stdout).not.toContain('beta');
  });

  it.each([
    "[pscustomobject]@{ Name='example-item'; Value=42 }",
    "[pscustomobject]@{ Name='example-item'; Value=42 } | Format-Table",
  ])('renders arbitrary objects and explicit formatting followed by text: %s', async (object) => {
    const result = await run(`${object}; 'tail'`);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('example-item');
    expect(result.stdout).toContain('42');
    expect(result.stdout).toContain('tail');
  });

  it.each([
    ['exit 7', 7, ''],
    ['& cmd.exe /d /c "exit 9"', 9, ''],
    ['throw "example-failure"', 1, 'example-failure'],
  ])('flushes formatted output and preserves stderr/status on %s', async (ending, code, stderr) => {
    const result = await run(`Get-Location; 'tail'; ${ending}`);
    expect(result.code).toBe(code);
    expect(result.stdout).toContain(win32.normalize(process.cwd()));
    expect(result.stdout).toContain('tail');
    if (stderr === '') expect(result.stderr).toBe('');
    else expect(result.stderr).toContain(stderr);
  });
});

// These tests drive the SSHKaos read/stat/glob/iterdir happy paths via
// fake SFTP wrappers, so they run in CI without a live SSH server. Without
// them the smoke block is the only route to those code paths, which means
// CI only sees the error branches.
describe('SSHKaos mock success paths', () => {
  interface TreeNode {
    type: 'dir' | 'file';
    children?: Record<string, TreeNode>;
    content?: Buffer;
    // Permission bits only — forces buildStMode to derive the type bits
    // from the is* helpers (the "mode without type bits" branch) when true.
    stripTypeBits?: boolean;
  }

  function makeStats(node: TreeNode): unknown {
    const isDir = node.type === 'dir';
    // Either include type bits (0o040000/0o100000) or strip them to force
    // the buildStMode helper to derive them via isDirectory()/isFile().
    const baseMode = isDir ? 0o040755 : 0o100644;
    const mode = node.stripTypeBits === true ? baseMode & 0o7777 : baseMode;
    return {
      mode,
      size: node.content ? node.content.length : 0,
      uid: 1000,
      gid: 1000,
      atime: 100,
      mtime: 200,
      isDirectory: () => isDir,
      isFile: () => !isDir,
      isSymbolicLink: () => false,
      isSocket: () => false,
      isCharacterDevice: () => false,
      isBlockDevice: () => false,
      isFIFO: () => false,
    };
  }

  function lookup(root: TreeNode, path: string): TreeNode | undefined {
    if (path === '/') return root;
    const parts = path.split('/').filter(Boolean);
    let current: TreeNode | undefined = root;
    for (const part of parts) {
      if (!current?.children?.[part]) return undefined;
      current = current.children[part];
    }
    return current;
  }

  // Fake SFTP that exposes a tree and implements the handful of callbacks
  // SSHKaos actually calls. Anything not needed is left unimplemented.
  function makeTreeSftp(root: TreeNode): unknown {
    return {
      realpath(path: string, cb: (err: Error | null, abs: string) => void): void {
        cb(null, path);
      },
      stat(path: string, cb: (err: Error | null, stats?: unknown) => void): void {
        const node = lookup(root, path);
        if (!node) {
          const err = new Error(`no such file: ${path}`);
          (err as unknown as { code: number }).code = 2;
          cb(err);
          return;
        }
        cb(null, makeStats(node));
      },
      lstat(path: string, cb: (err: Error | null, stats?: unknown) => void): void {
        const node = lookup(root, path);
        if (!node) {
          const err = new Error(`no such file: ${path}`);
          (err as unknown as { code: number }).code = 2;
          cb(err);
          return;
        }
        cb(null, makeStats(node));
      },
      readdir(path: string, cb: (err: Error | null, list?: unknown[]) => void): void {
        const node = lookup(root, path);
        if (!node || node.type !== 'dir' || !node.children) {
          const err = new Error(`not a directory: ${path}`);
          (err as unknown as { code: number }).code = 2;
          cb(err);
          return;
        }
        cb(
          null,
          Object.entries(node.children).map(([filename, child]) => ({
            filename,
            attrs: makeStats(child),
          })),
        );
      },
      readFile(path: string, cb: (err: Error | null, data?: Buffer) => void): void {
        const node = lookup(root, path);
        if (!node || node.type !== 'file') {
          const err = new Error(`no such file: ${path}`);
          (err as unknown as { code: number }).code = 2;
          cb(err);
          return;
        }
        cb(null, node.content ?? Buffer.alloc(0));
      },
    };
  }

  function makeFakeKaos(sftp: unknown, cwd = '/'): SSHKaos {
    const instance = uninitializedSsh();
    const internal = instance as unknown as { _sftp: unknown; _cwd: string; _home: string };
    internal._sftp = sftp;
    internal._cwd = cwd;
    internal._home = '/home/tester';
    return instance;
  }

  // ── path helpers ────────────────────────────────────────────────────

  it('normpath delegates to posix.normalize', () => {
    // No I/O — just the pure path function. Pins that normpath collapses
    // `..` segments.
    const kaos = makeFakeKaos(makeTreeSftp({ type: 'dir', children: {} }));
    expect(kaos.normpath('/a/b/../c')).toBe('/a/c');
  });

  // ── stat + buildStMode variants ─────────────────────────────────────

  it('stat() returns a StatResult with file-type bits preserved', async () => {
    const root: TreeNode = {
      type: 'dir',
      children: {
        'file.txt': { type: 'file', content: Buffer.from('hi') },
      },
    };
    const kaos = makeFakeKaos(makeTreeSftp(root));

    const fileStat: StatResult = await kaos.stat('/file.txt');
    expect((fileStat.stMode & 0o170000) === 0o100000).toBe(true);
    expect(fileStat.stSize).toBe(2);
    expect(fileStat.stUid).toBe(1000);
  });

  it('stat() derives type bits from is* helpers when mode lacks them', async () => {
    // mode = 0o755 has zero in the S_IFMT bits, so buildStMode must fall
    // back to isDirectory()/isFile() to fill them in.
    const root: TreeNode = {
      type: 'dir',
      stripTypeBits: true,
      children: {
        'bare.txt': { type: 'file', stripTypeBits: true, content: Buffer.from('x') },
      },
    };
    const kaos = makeFakeKaos(makeTreeSftp(root));

    const dirStat = await kaos.stat('/');
    expect((dirStat.stMode & 0o170000) === 0o040000).toBe(true);

    const fileStat = await kaos.stat('/bare.txt');
    expect((fileStat.stMode & 0o170000) === 0o100000).toBe(true);
  });

  it('stat({ followSymlinks: false }) uses the lstat branch', async () => {
    // No actual symlinks — just verify the alternate code path is taken
    // (lstat callback is wired up, it returns stats without throwing).
    const root: TreeNode = {
      type: 'dir',
      children: { 'a.txt': { type: 'file', content: Buffer.from('hi') } },
    };
    const kaos = makeFakeKaos(makeTreeSftp(root));
    const result = await kaos.stat('/a.txt', { followSymlinks: false });
    expect(result.stSize).toBe(2);
  });

  // ── iterdir ────────────────────────────────────────────────────────

  it('iterdir yields directory entries', async () => {
    const root: TreeNode = {
      type: 'dir',
      children: {
        tree: {
          type: 'dir',
          children: {
            'a.txt': { type: 'file', content: Buffer.from('a') },
            'b.txt': { type: 'file', content: Buffer.from('b') },
            sub: { type: 'dir', children: {} },
          },
        },
      },
    };
    const kaos = makeFakeKaos(makeTreeSftp(root));

    const entries: string[] = [];
    for await (const entry of kaos.iterdir('/tree')) {
      entries.push(entry);
    }
    expect(new Set(entries)).toEqual(new Set(['/tree/a.txt', '/tree/b.txt', '/tree/sub']));
  });

  // ── glob ────────────────────────────────────────────────────────────

  it('glob matches flat patterns against the directory', async () => {
    const root: TreeNode = {
      type: 'dir',
      children: {
        tree: {
          type: 'dir',
          children: {
            'root.txt': { type: 'file', content: Buffer.from('r') },
            'root.log': { type: 'file', content: Buffer.from('l') },
          },
        },
      },
    };
    const kaos = makeFakeKaos(makeTreeSftp(root));

    const matches: string[] = [];
    for await (const m of kaos.glob('/tree', '*.txt')) {
      matches.push(m);
    }
    expect(matches).toEqual(['/tree/root.txt']);
  });

  it('glob recurses with **/pattern to match nested files', async () => {
    const root: TreeNode = {
      type: 'dir',
      children: {
        tree: {
          type: 'dir',
          children: {
            'root.txt': { type: 'file', content: Buffer.from('r') },
            sub: {
              type: 'dir',
              children: {
                'nested.txt': { type: 'file', content: Buffer.from('n') },
                deep: {
                  type: 'dir',
                  children: {
                    'deeper.txt': { type: 'file', content: Buffer.from('d') },
                  },
                },
              },
            },
          },
        },
      },
    };
    const kaos = makeFakeKaos(makeTreeSftp(root));

    const matches: string[] = [];
    for await (const m of kaos.glob('/tree', '**/*.txt')) {
      matches.push(m);
    }
    const names = new Set(matches);
    expect(names).toEqual(
      new Set(['/tree/root.txt', '/tree/sub/nested.txt', '/tree/sub/deep/deeper.txt']),
    );
    // Pin the de-dup invariant — no single file should appear twice.
    expect(matches.length).toBe(new Set(matches).size);
  });

  it('glob with bare ** yields basePath and every nested entry', async () => {
    const root: TreeNode = {
      type: 'dir',
      children: {
        tree: {
          type: 'dir',
          children: {
            'root.txt': { type: 'file', content: Buffer.from('r') },
            sub: {
              type: 'dir',
              children: {
                'nested.txt': { type: 'file', content: Buffer.from('n') },
              },
            },
          },
        },
      },
    };
    const kaos = makeFakeKaos(makeTreeSftp(root));

    const matches: string[] = [];
    for await (const m of kaos.glob('/tree', '**')) {
      matches.push(m);
    }
    const set = new Set(matches);
    expect(set.has('/tree')).toBe(true);
    expect(set.has('/tree/root.txt')).toBe(true);
    expect(set.has('/tree/sub')).toBe(true);
    expect(set.has('/tree/sub/nested.txt')).toBe(true);
  });

  it('glob with a nested literal path recurses only into the named dir', async () => {
    // Pattern `sub/*.txt` → literal `sub` segment, then `*.txt` inside it.
    // Exercises the non-`**` recursive branch.
    const root: TreeNode = {
      type: 'dir',
      children: {
        tree: {
          type: 'dir',
          children: {
            'root.txt': { type: 'file', content: Buffer.from('r') },
            sub: {
              type: 'dir',
              children: {
                'a.txt': { type: 'file', content: Buffer.from('a') },
                'b.log': { type: 'file', content: Buffer.from('b') },
              },
            },
          },
        },
      },
    };
    const kaos = makeFakeKaos(makeTreeSftp(root));

    const matches: string[] = [];
    for await (const m of kaos.glob('/tree', 'sub/*.txt')) {
      matches.push(m);
    }
    expect(matches).toEqual(['/tree/sub/a.txt']);
  });

  it('glob reports unreadable directories', async () => {
    const sftp = {
      realpath(p: string, cb: (err: Error | null, abs: string) => void): void {
        cb(null, p);
      },
      readdir(_p: string, cb: (err: Error | null, list?: unknown[]) => void): void {
        const err = new Error('permission denied');
        (err as unknown as { code: number }).code = 3;
        cb(err);
      },
    };
    const kaos = makeFakeKaos(sftp);

    await expect(kaos.glob('/locked', '*.txt').next()).rejects.toThrow(KaosPermissionError);
  });

  // ── readLines empty-file early return ─────────────────────────────

  it('readLines yields nothing for an empty file', async () => {
    // `readText` returns an empty string, so the generator must take the
    // early-return branch instead of walking `splitlines()`.
    const root: TreeNode = {
      type: 'dir',
      children: { 'empty.txt': { type: 'file', content: Buffer.alloc(0) } },
    };
    const kaos = makeFakeKaos(makeTreeSftp(root));

    const lines: string[] = [];
    for await (const line of kaos.readLines('/empty.txt')) {
      lines.push(line);
    }
    expect(lines).toEqual([]);
  });

  it('readText preserves valid U+FFFD while ignoring invalid utf-8 bytes', async () => {
    const data = Buffer.concat([
      Buffer.from('A\uFFFDB', 'utf-8'),
      Buffer.from([0xff]),
      Buffer.from('C', 'utf-8'),
    ]);
    const root: TreeNode = {
      type: 'dir',
      children: { 'mixed.txt': { type: 'file', content: data } },
    };
    const kaos = makeFakeKaos(makeTreeSftp(root));

    await expect(kaos.readText('/mixed.txt', { errors: 'ignore' })).resolves.toBe('A\uFFFDBC');
  });

  // ── . / .. filter coverage ────────────────────────────────────────

  it('iterdir at root "/" does not produce double-slash paths', async () => {
    // Regression: `basePath + '/' + entry.filename` produced `//foo` when
    // basePath was the filesystem root. Now uses `posix.join` to collapse.
    const root: TreeNode = {
      type: 'dir',
      children: {
        'a.txt': { type: 'file', content: Buffer.from('a') },
        sub: { type: 'dir', children: {} },
      },
    };
    const kaos = makeFakeKaos(makeTreeSftp(root), '/');

    const entries: string[] = [];
    for await (const entry of kaos.iterdir('/')) {
      entries.push(entry);
    }
    expect(new Set(entries)).toEqual(new Set(['/a.txt', '/sub']));
    expect(entries.every((e) => !e.includes('//'))).toBe(true);
  });

  it('glob at root "/" does not produce double-slash paths', async () => {
    const root: TreeNode = {
      type: 'dir',
      children: {
        'file.txt': { type: 'file', content: Buffer.from('x') },
      },
    };
    const kaos = makeFakeKaos(makeTreeSftp(root), '/');

    const matches: string[] = [];
    for await (const m of kaos.glob('/', '*.txt')) {
      matches.push(m);
    }
    expect(matches).toEqual(['/file.txt']);
    expect(matches.every((p) => !p.includes('//'))).toBe(true);
  });

  it('iterdir filters out "." and ".." entries from readdir output', async () => {
    // Some SFTP servers include `.` / `..` in readdir results, so the
    // filter in SSHKaos.iterdir must skip them unconditionally. Inject
    // those entries into the fake to exercise the filter branch.
    const sftp = {
      realpath(p: string, cb: (err: Error | null, abs: string) => void): void {
        cb(null, p);
      },
      readdir(_p: string, cb: (err: Error | null, list?: unknown[]) => void): void {
        cb(null, [
          { filename: '.', attrs: { isDirectory: (): boolean => true } },
          { filename: '..', attrs: { isDirectory: (): boolean => true } },
          { filename: 'real.txt', attrs: { isDirectory: (): boolean => false } },
        ]);
      },
    };
    const kaos = makeFakeKaos(sftp, '/tree');

    const entries: string[] = [];
    for await (const e of kaos.iterdir('/tree')) {
      entries.push(e);
    }
    // Only the real entry survives — the `.` / `..` are silently dropped.
    expect(entries).toEqual(['/tree/real.txt']);
  });

  it('glob filters "." and ".." entries in both the ** and literal branches', async () => {
    // Same fake readdir in two walks: one with `**` (covers the `**`
    // branch filter) and one with a literal pattern (covers the non-`**`
    // branch filter).
    const sftp = {
      realpath(p: string, cb: (err: Error | null, abs: string) => void): void {
        cb(null, p);
      },
      readdir(_p: string, cb: (err: Error | null, list?: unknown[]) => void): void {
        cb(null, [
          {
            filename: '.',
            attrs: {
              isDirectory: (): boolean => true,
              isFile: (): boolean => false,
            },
          },
          {
            filename: '..',
            attrs: {
              isDirectory: (): boolean => true,
              isFile: (): boolean => false,
            },
          },
          {
            filename: 'keeper.txt',
            attrs: {
              isDirectory: (): boolean => false,
              isFile: (): boolean => true,
            },
          },
        ]);
      },
    };
    const kaos = makeFakeKaos(sftp, '/tree');

    const viaStar: string[] = [];
    for await (const m of kaos.glob('/tree', '*.txt')) viaStar.push(m);
    expect(viaStar).toEqual(['/tree/keeper.txt']);

    const viaStarStar: string[] = [];
    for await (const m of kaos.glob('/tree', '**')) viaStarStar.push(m);
    // The recursion into `.` / `..` must be skipped — we should see only
    // the base dir and the keeper file, never an infinite loop.
    expect(new Set(viaStarStar)).toEqual(new Set(['/tree', '/tree/keeper.txt']));
  });

  // ── glob error handling in the ** branch ──────────────────────────

  it('glob ** reports readdir failures after yielding its base path', async () => {
    const sftp = {
      realpath(p: string, cb: (err: Error | null, abs: string) => void): void {
        cb(null, p);
      },
      readdir(_p: string, cb: (err: Error | null, list?: unknown[]) => void): void {
        const err = new Error('denied');
        (err as unknown as { code: number }).code = 3;
        cb(err);
      },
    };
    const kaos = makeFakeKaos(sftp, '/tree');

    const matches = kaos.glob('/tree', '**');
    expect(await matches.next()).toMatchObject({ value: '/tree', done: false });
    await expect(matches.next()).rejects.toThrow(KaosPermissionError);
  });

  // ── readBytes ──────────────────────────────────────────────────────

  it('readBytes(n) returns only the first n bytes of the file', async () => {
    const content = Buffer.from('0123456789');
    const root: TreeNode = {
      type: 'dir',
      children: { 'data.bin': { type: 'file', content } },
    };
    const kaos = makeFakeKaos(makeTreeSftp(root));

    const full = await kaos.readBytes('/data.bin');
    expect(Buffer.compare(full, content)).toBe(0);

    const first4 = await kaos.readBytes('/data.bin', 4);
    expect(first4.toString()).toBe('0123');
  });

  // ── execWithEnv body ───────────────────────────────────────────────

  it('execWithEnv calls clientExec with the env-prefixed command', async () => {
    // We only exercise the _execInternal path via execWithEnv here — the
    // command-building detail is already covered by the _buildExecCommand
    // describe block. This test just pins that execWithEnv() with a valid
    // non-empty args array routes through the internal helper.
    const commands: string[] = [];
    const activity = { count: 0 };
    const fakeClient = {
      exec(cmd: string, _a: unknown, _b?: unknown): void {
        expect(activity.count).toBe(1);
        commands.push(cmd);
        // Mimic a channel that never emits — we just want to observe the
        // command string, not wait for real I/O.
        throw new Error('stop');
      },
    };
    const instance = uninitializedSsh();
    const internal = instance as unknown as {
      _client: unknown;
      _cwd: string;
      _home: string;
      _envLayers: readonly Record<string, string>[];
      _activity: { count: number };
    };
    internal._activity = activity;
    internal._client = fakeClient;
    internal._cwd = '/home/tester';
    internal._home = '/home/tester';
    internal._envLayers = [];

    await expect(instance.execWithEnv(['echo', 'hi'], { FOO: 'bar' })).rejects.toThrow('stop');
    expect(instance.activeProcesses).toBe(0);

    expect(commands).toHaveLength(1);
    expect(commands[0]).toContain('.kiki-ssh-');
    expect(commands[0]).toContain('mkdir -m 0700');
    expect(commands[0]).toContain("'cd /home/tester && FOO=bar echo hi'");
  });
});

// These tests pin the non-race mkdir error branches in SSHKaos — the
// "path already exists but is a file" and "parents=true with a final
// directory already present under existOk=false" cases. All driven via
// fake SFTP wrappers so no live server is required.
describe('SSHKaos mkdir existOk edge cases', () => {
  function makeFakeKaos(sftp: unknown): SSHKaos {
    const instance = uninitializedSsh();
    const internal = instance as unknown as { _sftp: unknown; _cwd: string };
    internal._sftp = sftp;
    internal._cwd = '/';
    return instance;
  }

  function makeFileStats(): unknown {
    return {
      mode: 0o100644,
      size: 0,
      uid: 0,
      gid: 0,
      atime: 0,
      mtime: 0,
      isDirectory: (): boolean => false,
      isFile: (): boolean => true,
      isSymbolicLink: (): boolean => false,
      isSocket: (): boolean => false,
      isCharacterDevice: (): boolean => false,
      isBlockDevice: (): boolean => false,
      isFIFO: (): boolean => false,
    };
  }

  function makeDirStats(): unknown {
    return {
      mode: 0o040755,
      size: 0,
      uid: 0,
      gid: 0,
      atime: 0,
      mtime: 0,
      isDirectory: (): boolean => true,
      isFile: (): boolean => false,
      isSymbolicLink: (): boolean => false,
      isSocket: (): boolean => false,
      isCharacterDevice: (): boolean => false,
      isBlockDevice: (): boolean => false,
      isFIFO: (): boolean => false,
    };
  }

  it('mkdir (non-parents) rejects when existOk=true but path is a file', async () => {
    // simple mkdir branch: exists=true + existOk=true + not a directory
    // must throw instead of silently accepting the file collision.
    const sftp = {
      realpath(p: string, cb: (err: Error | null, abs: string) => void): void {
        cb(null, p);
      },
      exists(_p: string, cb: (exists: boolean) => void): void {
        cb(true);
      },
      stat(_p: string, cb: (err: Error | null, stats: unknown) => void): void {
        cb(null, makeFileStats());
      },
    };
    const kaos = makeFakeKaos(sftp);
    await expect(kaos.mkdir('/existing-file', { existOk: true })).rejects.toBeInstanceOf(
      KaosFileExistsError,
    );
  });

  it('mkdir(parents=true) rejects when the final path exists and existOk=false', async () => {
    // Recursive branch: walks to the final component, finds it already
    // exists (as a directory, even), and since existOk=false the call
    // must surface a KaosFileExistsError instead of silently succeeding.
    const sftp = {
      realpath(p: string, cb: (err: Error | null, abs: string) => void): void {
        cb(null, p);
      },
      exists(_p: string, cb: (exists: boolean) => void): void {
        cb(true);
      },
      stat(_p: string, cb: (err: Error | null, stats: unknown) => void): void {
        cb(null, makeDirStats());
      },
    };
    const kaos = makeFakeKaos(sftp);
    await expect(kaos.mkdir('/a/b/c', { parents: true, existOk: false })).rejects.toBeInstanceOf(
      KaosFileExistsError,
    );
  });

  it('mkdir(parents=true) rejects when an intermediate path is a regular file', async () => {
    // Recursive branch: during the walk, an intermediate component
    // already exists but is a regular file (not a directory). That must
    // be a hard failure regardless of existOk, because the next sftpMkdir
    // would otherwise fail with a confusing ENOTDIR.
    const sftp = {
      realpath(p: string, cb: (err: Error | null, abs: string) => void): void {
        cb(null, p);
      },
      exists(_p: string, cb: (exists: boolean) => void): void {
        cb(true);
      },
      stat(_p: string, cb: (err: Error | null, stats: unknown) => void): void {
        cb(null, makeFileStats());
      },
    };
    const kaos = makeFakeKaos(sftp);
    await expect(kaos.mkdir('/a/b/c', { parents: true, existOk: true })).rejects.toBeInstanceOf(
      KaosFileExistsError,
    );
  });
});

describe('SSHKaos.close lifecycle', () => {
  class FakeClient extends EventEmitter {
    closed = false;

    end(): void {
      queueMicrotask(() => {
        this.closed = true;
        this.emit('close');
      });
    }

    exec(
      _command: string,
      optionsOrCallback:
        | ((err: Error | undefined, channel: never) => void)
        | Record<string, unknown>,
      maybeCallback?: (err: Error | undefined, channel: never) => void,
    ): void {
      const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback;
      if (callback === undefined) {
        return;
      }
      if (this.closed) {
        callback(new Error('channel closed'), undefined as never);
        return;
      }
      callback(undefined, undefined as never);
    }
  }

  function createCloseableKaos(): SSHKaos {
    const instance = uninitializedSsh();
    const internals = instance as unknown as {
      _client: FakeClient;
      _cwd: string;
      _home: string;
      _sftp: { end(): void };
      _envLayers: readonly Record<string, string>[];
      _activity: { count: number };
    };
    internals._activity = { count: 0 };
    internals._client = new FakeClient();
    internals._cwd = '/tmp';
    internals._home = '/tmp';
    internals._envLayers = [];
    internals._sftp = {
      end(): void {
        // no-op
      },
    };
    return instance;
  }

  it('awaits the close event before allowing follow-up execs to observe the closed state', async () => {
    const kaos = createCloseableKaos();

    await kaos.close();

    await expect(kaos.exec('pwd')).rejects.toThrow(/channel closed/);
    expect(kaos.activeProcesses).toBe(0);
  });

  it('normalizes MSYS /c/ and /cygdrive/d/ paths on Windows SSH hosts', () => {
    const instance = uninitializedSsh();
    const internals = instance as unknown as {
      _osEnv: { osKind: string };
      _home: string;
      _cwd: string;
    };
    internals._osEnv = { osKind: 'Windows' };
    internals._home = 'C:/Users/admin';
    internals._cwd = 'C:/Users/admin';
    expect(instance.normpath('/c/kiki-e2e/space dir/file.txt')).toBe('C:/kiki-e2e/space dir/file.txt');
    expect(instance.normpath('/C:/kiki-e2e/file.txt')).toBe('C:/kiki-e2e/file.txt');
    expect(instance.normpath('/cygdrive/d/work/notes.md')).toBe('D:/work/notes.md');
  });

  it('bounds SSHKaos.close() at 5_000ms and calls client.destroy() on a half-open transport', async () => {
    vi.useFakeTimers();
    try {
      const client = Object.assign(new EventEmitter(), {
        end: vi.fn(),
        destroy: vi.fn(),
      });
      const instance = uninitializedSsh();
      const internals = instance as unknown as {
        _client: typeof client;
        _sftp: { end(): void };
        _activity: { count: number; closed: boolean };
      };
      internals._client = client;
      internals._sftp = { end: vi.fn() };
      internals._activity = { count: 0, closed: false };

      let resolved = false;
      const closing = instance.close().then(() => { resolved = true; });
      await vi.advanceTimersByTimeAsync(4_999);
      expect(resolved).toBe(false);
      expect(client.destroy).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      await closing;
      expect(resolved).toBe(true);
      expect(client.destroy).toHaveBeenCalledOnce();
      expect(internals._activity.closed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects hanging SFTP and exec callbacks on operation timeout and AbortSignal', async () => {
    const client = Object.assign(new EventEmitter(), {
      exec: vi.fn((_command: string, _cb: unknown) => {}),
      end: vi.fn(),
      destroy: vi.fn(),
    });
    const sftp = {
      stat: vi.fn((_path: string, _cb: unknown) => {}),
      exists: vi.fn((_path: string, _cb: unknown) => {}),
      end: vi.fn(),
    };
    const instance = uninitializedSsh();
    const internals = instance as unknown as {
      _client: typeof client;
      _sftp: typeof sftp;
      _home: string;
      _cwd: string;
      _envLayers: readonly Record<string, string>[];
      _activity: { count: number; closed: boolean };
      _operationTimeoutMs: number;
    };
    internals._client = client;
    internals._sftp = sftp;
    internals._home = '/home/tester';
    internals._cwd = '/home/tester';
    internals._envLayers = [];
    internals._activity = { count: 0, closed: false };
    internals._operationTimeoutMs = 40;

    const controller = new AbortController();
    const abortedStat = instance.stat('/home/tester/file.txt', { signal: controller.signal, timeoutMs: 5_000 });
    controller.abort(new Error('cancelled by caller'));
    await expect(abortedStat).rejects.toThrow('cancelled by caller');
    expect(client.destroy).not.toHaveBeenCalled();

    const abortedExec = instance.execWithEnv(['echo', 'hi'], undefined, { signal: controller.signal, timeoutMs: 5_000 });
    await expect(abortedExec).rejects.toThrow('cancelled by caller');
    expect(instance.activeProcesses).toBe(0);

    await expect(instance.stat('/home/tester/stuck.txt')).rejects.toBeInstanceOf(KaosConnectionError);
    expect(client.destroy).toHaveBeenCalled();

    client.destroy.mockClear();
    await expect(instance.exec('sleep', '999')).rejects.toBeInstanceOf(KaosConnectionError);
    expect(client.destroy).toHaveBeenCalledOnce();
    expect(instance.activeProcesses).toBe(0);
  });

  it('absorbs premature close during _probe without floating an unhandledRejection', async () => {
    const { PassThrough } = await import('node:stream');
    const rejections: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { rejections.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const client = Object.assign(new EventEmitter(), {
        exec: vi.fn((_command: string, cb: (err: Error | undefined, channel: unknown) => void) => {
          const channel = Object.assign(new PassThrough(), {
            stderr: new PassThrough(),
            signal: vi.fn(),
          });
          cb(undefined, channel);
          setTimeout(() => {
            channel.destroy();
            channel.emit('close', 1);
          }, 10);
        }),
        end: vi.fn(),
        destroy: vi.fn(),
      });
      const instance = uninitializedSsh();
      const internals = instance as unknown as {
        _client: typeof client;
        _sftp: { end(): void };
        _home: string;
        _cwd: string;
        _envLayers: readonly Record<string, string>[];
        _activity: { count: number; closed: boolean };
        _probe(command: string): Promise<string | undefined>;
      };
      internals._client = client;
      internals._sftp = { end: vi.fn() };
      internals._home = '/home/tester';
      internals._cwd = '/home/tester';
      internals._envLayers = [];
      internals._activity = { count: 0, closed: false };

      await expect(internals._probe('uname -s')).resolves.toBeUndefined();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(rejections).toEqual([]);
      expect(instance.activeProcesses).toBe(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

const HAS_POSIX_SH = spawnSync('sh', ['-c', 'true'], { stdio: 'ignore' }).status === 0;
const HAS_POSIX_PROC = HAS_POSIX_SH
  && spawnSync('sh', ['-c', 'test -r "/proc/$$/stat"'], { stdio: 'ignore' }).status === 0;

const QUOTED_STRING_NODES = new Set(['raw_string', 'string', 'ansi_c_string', 'translated_string']);

function hasUnquotedClosingParen(node: SyntaxNode): boolean {
  if (QUOTED_STRING_NODES.has(node.type)) return false;
  if (node.children.length === 0) return node.text.includes(')');
  return node.children.some((child) => hasUnquotedClosingParen(child));
}

function unquoteShellCScript(command: string): string {
  const parsed = parse(command, { timeoutMs: Infinity });
  expect(parsed.ok, `parse aborted for: ${command}`).toBe(true);
  if (!parsed.ok) throw new Error('parse aborted');
  expect(parsed.hasError, `syntax error in outer command: ${command}`).toBe(false);
  const cmdNode = descendantsOfType(parsed.rootNode, 'command').find((cmd) =>
    cmd.namedChildren.some((arg) => arg.type === 'word' && arg.text === '-c'),
  );
  expect(cmdNode, `expected sh -c command in: ${command}`).toBeDefined();
  const args = cmdNode!.namedChildren;
  const cFlagIdx = args.findIndex((arg) => arg.type === 'word' && arg.text === '-c');
  const scriptArg = args[cFlagIdx + 1];
  expect(scriptArg, `missing -c script arg in: ${command}`).toBeDefined();
  if (HAS_POSIX_SH) {
    const res = spawnSync('sh', ['-c', `set -- ${scriptArg!.text}; printf '%s' "$1"`], { encoding: 'utf8' });
    expect(res.status, `sh unquote failed: ${res.stderr}`).toBe(0);
    return res.stdout;
  }
  const parts = scriptArg!.type === 'concatenation' ? scriptArg!.namedChildren : [scriptArg!];
  return parts
    .map((part) => (part.type === 'raw_string' || part.type === 'string' ? part.text.slice(1, -1) : part.text))
    .join('');
}

function assertBash42PosixAstInvariants(script: string, label: string): SyntaxNode {
  const parsed = parse(script, { timeoutMs: Infinity });
  expect(parsed.ok, `${label}: bash parser aborted`).toBe(true);
  if (!parsed.ok) throw new Error(`${label}: bash parser aborted`);
  expect(parsed.hasError, `${label}: syntax tree has errors`).toBe(false);

  const comsubs = descendantsOfType(parsed.rootNode, 'command_substitution');
  for (const comsub of comsubs) {
    const nestedCases = descendantsOfType(comsub, 'case_statement');
    expect(nestedCases, `${label}: command substitution must not contain case_statement: ${comsub.text}`).toEqual([]);
  }

  for (const expansion of descendantsOfType(parsed.rootNode, 'expansion')) {
    const unquotedParens = expansion.namedChildren.filter((child) => hasUnquotedClosingParen(child));
    expect(unquotedParens, `${label}: unquoted ')' inside expansion: ${expansion.text}`).toEqual([]);
  }

  for (const item of descendantsOfType(parsed.rootNode, 'case_item')) {
    const closeParenIdx = item.children.findIndex((child) => !child.isNamed && child.type === ')');
    expect(closeParenIdx, `${label}: malformed case_item: ${item.text}`).toBeGreaterThan(-1);
    const bodyNodes = item.children.slice(closeParenIdx + 1).filter((child) => child.isNamed);
    expect(bodyNodes.length, `${label}: bare empty case arm without ':': ${item.text}`).toBeGreaterThan(0);
  }

  return parsed.rootNode;
}

describe('POSIX SSH process-tree script Bash 4.2 / POSIX sh compatibility invariants', () => {
  it('avoids Bash < 4.3 parse_comsub hazards (case_statement inside command_substitution, unquoted ")" in expansion, bare empty case_item) across wrap, TERM, and KILL scripts', () => {
    const token = createProcessTreeToken();
    const cases: Array<{ label: string; command: string; expectProcHelper: boolean }> = [
      {
        label: 'wrapPosixTrackedCommand',
        command: wrapPosixTrackedCommand('printf "ok\\n"', token),
        expectProcHelper: false,
      },
      {
        label: 'buildPosixKillCommand(TERM)',
        command: buildPosixKillCommand(token, 'TERM'),
        expectProcHelper: true,
      },
      {
        label: 'buildPosixKillCommand(KILL)',
        command: buildPosixKillCommand(token, 'KILL'),
        expectProcHelper: true,
      },
      {
        label: 'buildPosixKillCommand(KILL, remembered)',
        command: buildPosixKillCommand(token, 'KILL', {
          wrapperPid: 1234,
          pgid: 1234,
          descendants: [5678, 9012],
        }),
        expectProcHelper: true,
      },
    ];

    for (const { label, command, expectProcHelper } of cases) {
      const script = unquoteShellCScript(command);
      const rootNode = assertBash42PosixAstInvariants(script, label);
      const comsubs = descendantsOfType(rootNode, 'command_substitution');
      expect(comsubs.length, `${label}: expected command substitutions to be inspected`).toBeGreaterThan(0);

      if (expectProcHelper) {
        expect(descendantsOfType(rootNode, 'function_definition').some((fn) => fn.text.startsWith('read_proc_pairs'))).toBe(true);
        expect(comsubs.some((cs) => cs.text === '$(read_proc_pairs)')).toBe(true);
      } else {
        const setsidCmd = descendantsOfType(rootNode, 'command').find((cmd) => cmd.namedChildren[0]?.text === 'setsid');
        expect(setsidCmd, `${label}: expected setsid command`).toBeDefined();
        const setsidInner = unquoteShellCScript(setsidCmd!.text);
        const nestedRoot = assertBash42PosixAstInvariants(setsidInner, `${label} (setsidInner)`);
        expect(descendantsOfType(nestedRoot, 'command_substitution').length).toBeGreaterThan(0);
      }

      if (HAS_POSIX_SH) {
        const outerCheck = spawnSync('sh', ['-n', '-c', command], { encoding: 'utf8' });
        expect(outerCheck.status, `${label} outer sh -n stderr: ${outerCheck.stderr}`).toBe(0);
        expect(outerCheck.stderr).toBe('');

        const innerCheck = spawnSync('sh', ['-n', '-c', script], { encoding: 'utf8' });
        expect(innerCheck.status, `${label} inner sh -n stderr: ${innerCheck.stderr}`).toBe(0);
        expect(innerCheck.stderr).toBe('');
      }
    }

    expect(() => assertBash42PosixAstInvariants('pairs=$(case "$pid" in ""|*[!0-9]*) continue ;; esac)', 'neg-comsub-case')).toThrow(/case_statement/);
    expect(() => assertBash42PosixAstInvariants('r=${l##*)}', 'neg-unquoted-param-paren')).toThrow(/unquoted '\)'/);
    expect(() => assertBash42PosixAstInvariants('case "$x" in a) ;; *) : ;; esac', 'neg-empty-arm')).toThrow(/bare empty case arm/);
  }, 15_000);
});

describe.skipIf(!HAS_POSIX_SH)('POSIX SSH process-tree wrapper & killer (real sh)', () => {
  let tempDir = '';

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'kaos-ssh-ptree-'));
  });

  afterEach(async () => {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      tempDir = '';
    }
  });

  it('preserves stdin, stdout, stderr, exact exit codes, and cleans up the pid file on normal exit', async () => {
    const token = createProcessTreeToken();
    const inner = "sh -c 'read line; printf \"out:%s\\n\" \"$line\"; printf \"err:%s\\n\" \"$line\" >&2; exit 7'";
    const wrapped = wrapPosixTrackedCommand(inner, token);
    const child = spawn('sh', ['-c', wrapped], {
      env: { ...process.env, TMPDIR: tempDir },
    });
    child.stdin.write('payload-42\n');
    child.stdin.end();
    const [stdout, stderr, code] = await Promise.all([
      streamToBuffer(child.stdout),
      streamToBuffer(child.stderr),
      new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      }),
    ]);

    expect(code).toBe(7);
    expect(stdout.toString('utf8')).toBe('out:payload-42\n');
    expect(stderr.toString('utf8')).toBe('err:payload-42\n');
    expect(existsSync(join(tempDir, `.kiki-ssh-${token}`))).toBe(false);
  });

  it('kills a multi-level sh -> sh -> node descendant tree ignoring SIGTERM without harming a parallel sibling command', async () => {
    const targetToken = createProcessTreeToken();
    const siblingToken = createProcessTreeToken();
    const targetPidFile = join(tempDir, 'target-child.pid');
    const siblingPidFile = join(tempDir, 'sibling-child.pid');
    const nodeExec = process.execPath.replaceAll('\\', '/');
    const targetPidPosix = targetPidFile.replaceAll('\\', '/');
    const siblingPidPosix = siblingPidFile.replaceAll('\\', '/');

    const targetNodeScript = [
      'const fs=require("node:fs");',
      'process.on("SIGTERM",()=>{});',
      `fs.writeFileSync(${JSON.stringify(targetPidPosix)},String(process.pid));`,
      'setInterval(()=>{},1000);',
    ].join('');
    const siblingNodeScript = [
      'const fs=require("node:fs");',
      `fs.writeFileSync(${JSON.stringify(siblingPidPosix)},String(process.pid));`,
      'setTimeout(()=>{process.stdout.write("sibling-ok\\n");process.exit(0);},1200);',
    ].join('');

    const targetWrapped = wrapPosixTrackedCommand(
      `sh -c ${shellQuote(`${shellQuote(nodeExec)} -e ${shellQuote(targetNodeScript)}`)}`,
      targetToken,
    );
    const siblingWrapped = wrapPosixTrackedCommand(
      `sh -c ${shellQuote(`${shellQuote(nodeExec)} -e ${shellQuote(siblingNodeScript)}`)}`,
      siblingToken,
    );

    const env = { ...process.env, TMPDIR: tempDir };
    const target = spawn('sh', ['-c', targetWrapped], { env });
    const sibling = spawn('sh', ['-c', siblingWrapped], { env });
    target.stdin.end();
    sibling.stdin.end();
    const siblingStdoutPromise = streamToBuffer(sibling.stdout);
    const siblingExitPromise = new Promise<number | null>((resolve) => sibling.once('close', resolve));
    const targetExitPromise = new Promise<number | null>((resolve) => target.once('close', resolve));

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

      const killer = spawn('sh', ['-c', buildPosixKillCommand(targetToken, 'KILL')], { env });
      killer.stdin.end();
      const killExit = await new Promise<number | null>((resolve) => killer.once('close', resolve));
      expect(killExit).toBe(0);

      await vi.waitFor(() => {
        expect(isPidAlive(targetChildPid)).toBe(false);
      }, { timeout: 5_000, interval: 25 });
      expect(() => process.kill(targetChildPid, 0)).toThrow(/ESRCH/);

      const targetCode = await targetExitPromise;
      expect(targetCode).not.toBe(0);
      expect(existsSync(join(tempDir, `.kiki-ssh-${targetToken}`))).toBe(false);

      expect(await siblingExitPromise).toBe(0);
      expect((await siblingStdoutPromise).toString('utf8')).toBe('sibling-ok\n');
    } finally {
      if (targetChildPid > 0 && isPidAlive(targetChildPid)) {
        try { process.kill(targetChildPid, 'SIGKILL'); } catch {}
      }
      if (siblingChildPid > 0 && isPidAlive(siblingChildPid)) {
        try { process.kill(siblingChildPid, 'SIGKILL'); } catch {}
      }
      if (target.exitCode === null) target.kill('SIGKILL');
      if (sibling.exitCode === null) sibling.kill('SIGKILL');
    }
  }, 20_000);

  it('escalates TERM -> wait -> KILL using KIKI_TREE remembered targets without losing SIGTERM-ignoring descendants', async () => {
    const token = createProcessTreeToken();
    const childPidFile = join(tempDir, 'esc-child.pid');
    const childPidPosix = process.platform === 'win32'
      ? childPidFile.replaceAll('\\', '/').replace(/^([A-Za-z]):\//, (_m, d: string) => `/${d.toLowerCase()}/`)
      : childPidFile;
    const isPosixPidAlive = (pid: number): boolean =>
      spawnSync('sh', ['-c', `kill -0 ${String(pid)}`], { stdio: 'ignore' }).status === 0;
    const wrapped = wrapPosixTrackedCommand(
      `sh -c 'trap "" TERM; printf "%s\\n" "$$" > ${childPidPosix}; sleep 60 & wait'`,
      token,
    );
    const env = { ...process.env, TMPDIR: tempDir };
    const target = spawn('sh', ['-c', wrapped], { env });
    target.stdin.end();
    let childPid = -1;
    try {
      await vi.waitFor(() => {
        expect(existsSync(childPidFile)).toBe(true);
      }, { timeout: 10_000, interval: 25 });
      childPid = Number(readFileSync(childPidFile, 'utf8').trim());
      expect(isPosixPidAlive(childPid)).toBe(true);

      const termKiller = spawn('sh', ['-c', buildPosixKillCommand(token, 'TERM')], { env });
      termKiller.stdin.end();
      const [termOut, termCode] = await Promise.all([
        streamToBuffer(termKiller.stdout),
        new Promise<number | null>((resolve) => termKiller.once('close', resolve)),
      ]);
      expect(termCode).toBe(0);
      const remembered = parsePosixRememberedTree(termOut.toString('utf8'));
      expect(remembered).toBeDefined();

      await new Promise((resolve) => setTimeout(resolve, 350));
      expect(isPosixPidAlive(childPid)).toBe(true);

      const hardKiller = spawn('sh', ['-c', buildPosixKillCommand(token, 'KILL', remembered)], { env });
      hardKiller.stdin.end();
      const hardCode = await new Promise<number | null>((resolve) => hardKiller.once('close', resolve));
      expect(hardCode).toBe(0);

      await vi.waitFor(() => {
        expect(isPosixPidAlive(childPid)).toBe(false);
      }, { timeout: 5_000, interval: 25 });
      expect(existsSync(join(tempDir, `.kiki-ssh-${token}`))).toBe(false);
    } finally {
      if (childPid > 0 && isPosixPidAlive(childPid)) {
        spawnSync('sh', ['-c', `kill -KILL ${String(childPid)}`], { stdio: 'ignore' });
      }
      if (target.exitCode === null) target.kill('SIGKILL');
    }
  }, 20_000);

  it('rejects single-column BusyBox ps -eo output and falls back cleanly without mis-killing an unrelated sibling', async () => {
    const targetToken = createProcessTreeToken();
    const siblingToken = createProcessTreeToken();
    const fakeBin = join(tempDir, 'fake-bin');
    await mkdir(fakeBin, { recursive: true });
    const fakePs = join(fakeBin, 'ps');
    const targetPidFile = join(tempDir, 'bb-target.pid');
    const siblingPidFile = join(tempDir, 'bb-sibling.pid');
    const nodeExec = process.execPath.replaceAll('\\', '/');
    const targetScript = [
      'const fs=require("node:fs");',
      'process.on("SIGTERM",()=>{});',
      `fs.writeFileSync(${JSON.stringify(targetPidFile.replaceAll('\\', '/'))},String(process.pid));`,
      'setInterval(()=>{},1000);',
    ].join('');
    const siblingScript = [
      'const fs=require("node:fs");',
      `fs.writeFileSync(${JSON.stringify(siblingPidFile.replaceAll('\\', '/'))},String(process.pid));`,
      'setTimeout(()=>{process.stdout.write("bb-sibling-safe\\n");process.exit(0);},1200);',
    ].join('');

    const env = { ...process.env, TMPDIR: tempDir };
    const target = spawn('sh', ['-c', wrapPosixTrackedCommand(`${shellQuote(nodeExec)} -e ${shellQuote(targetScript)}`, targetToken)], { env });
    const sibling = spawn('sh', ['-c', wrapPosixTrackedCommand(`${shellQuote(nodeExec)} -e ${shellQuote(siblingScript)}`, siblingToken)], { env });
    target.stdin.end();
    sibling.stdin.end();
    const siblingOut = streamToBuffer(sibling.stdout);
    const siblingExit = new Promise<number | null>((resolve) => sibling.once('close', resolve));

    let targetPid = -1;
    let siblingPid = -1;
    try {
      await vi.waitFor(() => {
        expect(existsSync(targetPidFile)).toBe(true);
        expect(existsSync(siblingPidFile)).toBe(true);
      }, { timeout: 10_000, interval: 25 });
      targetPid = Number(readFileSync(targetPidFile, 'utf8').trim());
      siblingPid = Number(readFileSync(siblingPidFile, 'utf8').trim());

      // BusyBox 1.30.1 ps -eo pid=,ppid= prints a single PID column and exits 0;
      // previously `set -- $pairs` paired adjacent lines and mis-killed siblingPid!
      const shimScript = [
        '#!/bin/sh',
        'case "$*" in',
        '  *"-eo pid=,ppid="*)',
        `    printf "%s\\n%s\\n%s\\n" "${siblingPid}" "${targetPid}" "$$"`,
        '    exit 0',
        '    ;;',
        '  *)',
        '    PATH=${PATH#*:} exec ps "$@"',
        '    ;;',
        'esac',
      ].join('\n');
      await writeFile(fakePs, `${shimScript}\n`, 'utf8');
      await chmod(fakePs, 0o755);

      const posixFakeBin = process.platform === 'win32'
        ? fakeBin.replaceAll('\\', '/').replace(/^([A-Za-z]):\//, (_m, d: string) => `/${d.toLowerCase()}/`)
        : fakeBin;
      const killerEnv = {
        ...env,
        PATH: `${posixFakeBin}:${process.env['PATH'] ?? ''}`,
      };
      const killer = spawn('sh', ['-c', buildPosixKillCommand(targetToken, 'KILL')], { env: killerEnv });
      killer.stdin.end();
      const killCode = await new Promise<number | null>((resolve) => killer.once('close', resolve));
      expect(killCode).toBe(0);

      await vi.waitFor(() => {
        expect(isPidAlive(targetPid)).toBe(false);
      }, { timeout: 5_000, interval: 25 });
      expect(() => process.kill(targetPid, 0)).toThrow(/ESRCH/);

      expect(await siblingExit).toBe(0);
      expect((await siblingOut).toString('utf8')).toBe('bb-sibling-safe\n');
    } finally {
      if (targetPid > 0 && isPidAlive(targetPid)) {
        try { process.kill(targetPid, 'SIGKILL'); } catch {}
      }
      if (siblingPid > 0 && isPidAlive(siblingPid)) {
        try { process.kill(siblingPid, 'SIGKILL'); } catch {}
      }
      if (target.exitCode === null) target.kill('SIGKILL');
      if (sibling.exitCode === null) sibling.kill('SIGKILL');
    }
  }, 20_000);

  it('refuses to overwrite or follow a pre-planted file/symlink at the tracking path', async () => {
    const token = createProcessTreeToken();
    const decoyFile = join(tempDir, 'decoy.txt');
    const siblingPidFile = join(tempDir, 'sym-sibling.pid');
    const nodeExec = process.execPath.replaceAll('\\', '/');
    const siblingScript = [
      'const fs=require("node:fs");',
      `fs.writeFileSync(${JSON.stringify(siblingPidFile.replaceAll('\\', '/'))},String(process.pid));`,
      'setTimeout(()=>{process.stdout.write("sym-sibling-safe\\n");process.exit(0);},1200);',
    ].join('');
    const sibling = spawn('sh', ['-c', `${shellQuote(nodeExec)} -e ${shellQuote(siblingScript)}`]);
    sibling.stdin.end();
    const siblingOut = streamToBuffer(sibling.stdout);
    const siblingExit = new Promise<number | null>((resolve) => sibling.once('close', resolve));

    let siblingPid = -1;
    try {
      await vi.waitFor(() => {
        expect(existsSync(siblingPidFile)).toBe(true);
      }, { timeout: 10_000, interval: 25 });
      siblingPid = Number(readFileSync(siblingPidFile, 'utf8').trim());

      const trackingPath = join(tempDir, `.kiki-ssh-${token}`);
      await writeFile(decoyFile, `w:${siblingPid}\n`, 'utf8');
      let plantedSymlink = false;
      try {
        await symlink(decoyFile, trackingPath);
        plantedSymlink = true;
      } catch {
        await writeFile(trackingPath, `w:${siblingPid}\n`, 'utf8');
      }

      const env = { ...process.env, TMPDIR: tempDir };
      const wrapped = wrapPosixTrackedCommand('printf "ran\\n"', token);
      const run = spawn('sh', ['-c', wrapped], { env });
      run.stdin.end();
      const [runOut, runCode] = await Promise.all([
        streamToBuffer(run.stdout),
        new Promise<number | null>((resolve) => run.once('close', resolve)),
      ]);
      expect(runCode).toBe(0);
      expect(runOut.toString('utf8')).toBe('ran\n');
      expect(readFileSync(decoyFile, 'utf8')).toBe(`w:${siblingPid}\n`);

      const killer = spawn('sh', ['-c', buildPosixKillCommand(token, 'KILL')], { env });
      killer.stdin.end();
      const [killErr, killCode] = await Promise.all([
        streamToBuffer(killer.stderr),
        new Promise<number | null>((resolve) => killer.once('close', resolve)),
      ]);
      expect(killCode).toBe(3);
      expect(killErr.toString('utf8')).toContain('KIKI_TREE_MISSING');
      expect(readFileSync(decoyFile, 'utf8')).toBe(`w:${siblingPid}\n`);
      if (plantedSymlink) {
        expect(existsSync(decoyFile)).toBe(true);
      }

      expect(await siblingExit).toBe(0);
      expect((await siblingOut).toString('utf8')).toBe('sym-sibling-safe\n');
    } finally {
      if (siblingPid > 0 && isPidAlive(siblingPid)) {
        try { process.kill(siblingPid, 'SIGKILL'); } catch {}
      }
      if (sibling.exitCode === null) sibling.kill('SIGKILL');
    }
  }, 20_000);

  it.skipIf(!HAS_POSIX_PROC)('falls back to read_proc_pairs (/proc/[0-9]*/stat) when ps fails and kills the SIGTERM-ignoring descendant tree without harming a live sibling', async () => {
    const targetToken = createProcessTreeToken();
    const siblingToken = createProcessTreeToken();
    const fakeBin = join(tempDir, 'no-ps-bin');
    await mkdir(fakeBin, { recursive: true });
    const fakePs = join(fakeBin, 'ps');
    const psLogFile = join(tempDir, 'ps-calls.log');
    const childPidFile = join(tempDir, 'proc-child.pid');
    const grandchildPidFile = join(tempDir, 'proc-grandchild.pid');
    const sleepPidFile = join(tempDir, 'proc-sleep.pid');
    const toPosixPath = (p: string): string =>
      process.platform === 'win32'
        ? p.replaceAll('\\', '/').replace(/^([A-Za-z]):\//, (_m, d: string) => `/${d.toLowerCase()}/`)
        : p;
    const isPosixPidAlive = (pid: number): boolean =>
      spawnSync('sh', ['-c', `kill -0 ${String(pid)}`], { stdio: 'ignore' }).status === 0;

    const psLogPosix = toPosixPath(psLogFile);
    const childPidPosix = toPosixPath(childPidFile);
    const grandchildPidPosix = toPosixPath(grandchildPidFile);
    const sleepPidPosix = toPosixPath(sleepPidFile);

    await writeFile(
      fakePs,
      `#!/bin/sh\nprintf "%s\\n" "$*" >> ${shellQuote(psLogPosix)}\nexit 1\n`,
      'utf8',
    );
    await chmod(fakePs, 0o755);

    const grandchildCmd = `trap "" TERM; printf "%s\\n" "$$" > ${shellQuote(grandchildPidPosix)}; sleep 60 & printf "%s\\n" "$!" > ${shellQuote(sleepPidPosix)}; wait`;
    const childCmd = `trap "" TERM; printf "%s\\n" "$$" > ${shellQuote(childPidPosix)}; sh -c ${shellQuote(grandchildCmd)} & wait`;
    const targetWrapped = wrapPosixTrackedCommand(`sh -c ${shellQuote(childCmd)}`, targetToken);
    const siblingWrapped = wrapPosixTrackedCommand(
      'printf "sibling-ready:%s\\n" "$$"; IFS= read -r _probe && printf "sibling-alive:%s\\n" "$_probe"',
      siblingToken,
    );

    const readPidFile = (path: string): number => {
      try {
        const parsed = Number(readFileSync(path, 'utf8').trim());
        return Number.isSafeInteger(parsed) && parsed > 1 ? parsed : -1;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return -1;
        throw error;
      }
    };
    const readTrackingEntries = (token: string): { pids: number[]; pgids: number[] } => {
      const pidPath = join(tempDir, `.kiki-ssh-${token}`, 'pid');
      let raw: string;
      try {
        raw = readFileSync(pidPath, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { pids: [], pgids: [] };
        throw error;
      }
      const pids: number[] = [];
      const pgids: number[] = [];
      for (const line of raw.split(/\r?\n/)) {
        const match = /^([wg]):(\d+)$/.exec(line.trim());
        if (!match) continue;
        const id = Number(match[2]);
        if (!Number.isSafeInteger(id) || id <= 1) continue;
        if (match[1] === 'g') pgids.push(id);
        else pids.push(id);
      }
      return { pids, pgids };
    };
    const waitCloseBounded = (
      proc: ReturnType<typeof spawn> | undefined,
      exitPromise: Promise<number | null> | undefined,
    ): Promise<void> => {
      if (!proc || !exitPromise || proc.exitCode !== null) return Promise.resolve();
      return Promise.race([
        exitPromise.then(() => undefined),
        new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
      ]);
    };

    const env = { ...process.env, TMPDIR: tempDir };
    let target: ReturnType<typeof spawn> | undefined;
    let sibling: ReturnType<typeof spawn> | undefined;
    let targetExit: Promise<number | null> | undefined;
    let siblingExit: Promise<number | null> | undefined;
    let siblingStdout = '';
    let childPid = -1;
    let grandchildPid = -1;
    let sleepPid = -1;
    let siblingPid = -1;
    let targetTreeKilled = false;
    try {
      target = spawn('sh', ['-c', targetWrapped], { env });
      targetExit = new Promise<number | null>((resolve) => target!.once('close', resolve));
      target.stdin?.end();

      sibling = spawn('sh', ['-c', siblingWrapped], { env });
      siblingExit = new Promise<number | null>((resolve) => sibling!.once('close', resolve));
      sibling.stdout?.setEncoding('utf8');
      sibling.stdout?.on('data', (chunk: string) => {
        siblingStdout += chunk;
      });

      await vi.waitFor(() => {
        expect(existsSync(childPidFile)).toBe(true);
        expect(existsSync(grandchildPidFile)).toBe(true);
        expect(existsSync(sleepPidFile)).toBe(true);
        expect(siblingStdout).toMatch(/^sibling-ready:\d+\r?\n/m);
      }, { timeout: 10_000, interval: 50 });

      childPid = readPidFile(childPidFile);
      grandchildPid = readPidFile(grandchildPidFile);
      sleepPid = readPidFile(sleepPidFile);
      siblingPid = Number(/^sibling-ready:(\d+)/m.exec(siblingStdout)?.[1]);
      expect(isPosixPidAlive(childPid)).toBe(true);
      expect(isPosixPidAlive(grandchildPid)).toBe(true);
      expect(isPosixPidAlive(sleepPid)).toBe(true);
      expect(isPosixPidAlive(siblingPid)).toBe(true);

      const killerEnv = {
        ...env,
        PATH: `${toPosixPath(fakeBin)}:${process.env['PATH'] ?? ''}`,
      };
      const termKiller = spawn('sh', ['-c', buildPosixKillCommand(targetToken, 'TERM')], { env: killerEnv });
      termKiller.stdin.end();
      const [termOut, termErr, termCode] = await Promise.all([
        streamToBuffer(termKiller.stdout),
        streamToBuffer(termKiller.stderr),
        new Promise<number | null>((resolve) => termKiller.once('close', resolve)),
      ]);
      expect(termCode, `TERM stderr: ${termErr.toString('utf8')}`).toBe(0);
      expect(termErr.toString('utf8')).toBe('');

      const psCalls = readFileSync(psLogFile, 'utf8');
      expect(psCalls).toContain('-eo pid=,ppid=');
      expect(psCalls).toContain('-o pid,ppid');
      expect(psCalls).toContain('-ef');

      const remembered = parsePosixRememberedTree(termOut.toString('utf8'));
      expect(remembered).toBeDefined();
      expect(remembered?.descendants).toContain(grandchildPid);
      expect(remembered?.descendants).toContain(sleepPid);

      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(isPosixPidAlive(grandchildPid)).toBe(true);
      expect(isPosixPidAlive(sleepPid)).toBe(true);

      const hardKiller = spawn('sh', ['-c', buildPosixKillCommand(targetToken, 'KILL', remembered)], { env: killerEnv });
      hardKiller.stdin.end();
      const [hardErr, hardCode] = await Promise.all([
        streamToBuffer(hardKiller.stderr),
        new Promise<number | null>((resolve) => hardKiller.once('close', resolve)),
      ]);
      expect(hardCode, `KILL stderr: ${hardErr.toString('utf8')}`).toBe(0);
      expect(hardErr.toString('utf8')).toBe('');

      await vi.waitFor(() => {
        expect(isPosixPidAlive(childPid)).toBe(false);
        expect(isPosixPidAlive(grandchildPid)).toBe(false);
        expect(isPosixPidAlive(sleepPid)).toBe(false);
      }, { timeout: 10_000, interval: 100 });
      targetTreeKilled = true;
      expect(existsSync(join(tempDir, `.kiki-ssh-${targetToken}`))).toBe(false);

      expect(sibling.exitCode).toBeNull();
      expect(isPosixPidAlive(siblingPid)).toBe(true);
      sibling.stdin?.write('post-kill-probe\n');
      sibling.stdin?.end();

      expect(await siblingExit).toBe(0);
      expect(siblingStdout).toMatch(/^sibling-alive:post-kill-probe\r?\n/m);
    } finally {
      if (sibling?.stdin && !sibling.stdin.destroyed && !sibling.stdin.writableEnded) {
        sibling.stdin.end();
      }
      const killTargets = new Set<string>();
      if (!targetTreeKilled) {
        const trackedTarget = readTrackingEntries(targetToken);
        const recordedTargetPids = [
          sleepPid,
          grandchildPid,
          childPid,
          readPidFile(sleepPidFile),
          readPidFile(grandchildPidFile),
          readPidFile(childPidFile),
          ...trackedTarget.pids,
        ].filter((pid) => pid > 1);
        if (trackedTarget.pids.length > 0 || trackedTarget.pgids.length > 0 || recordedTargetPids.length > 0) {
          spawnSync('sh', ['-c', buildPosixKillCommand(targetToken, 'KILL', { descendants: recordedTargetPids })], {
            env,
            stdio: 'ignore',
          });
        }
        for (const pgid of trackedTarget.pgids) killTargets.add(`-${String(pgid)}`);
        for (const pid of recordedTargetPids) {
          if (isPosixPidAlive(pid)) killTargets.add(String(pid));
        }
      }
      if (sibling && sibling.exitCode === null) {
        const parsedSiblingPid = siblingPid > 1 ? siblingPid : Number(/^sibling-ready:(\d+)/m.exec(siblingStdout)?.[1] ?? -1);
        const trackedSibling = readTrackingEntries(siblingToken);
        for (const pgid of trackedSibling.pgids) killTargets.add(`-${String(pgid)}`);
        for (const pid of [parsedSiblingPid, ...trackedSibling.pids]) {
          if (pid > 1 && isPosixPidAlive(pid)) killTargets.add(String(pid));
        }
      }
      if (killTargets.size > 0) {
        spawnSync('sh', ['-c', `kill -KILL ${[...killTargets].join(' ')} 2>/dev/null || true`], { stdio: 'ignore' });
      }
      if (target && target.exitCode === null) target.kill('SIGKILL');
      if (sibling && sibling.exitCode === null) sibling.kill('SIGKILL');
      await Promise.all([
        waitCloseBounded(target, targetExit),
        waitCloseBounded(sibling, siblingExit),
      ]);
    }
  }, 30_000);
});

const HAS_WSL_SHM = process.platform === 'win32'
  && spawnSync('wsl', ['-e', 'sh', '-c', 'command -v setsid >/dev/null && test -w /dev/shm'], { stdio: 'ignore' }).status === 0;

describe.skipIf(!HAS_WSL_SHM)('Linux WSL2 setsid + BusyBox + permissions verification', () => {
  it('retains tracking dir across setsid TERM -> orphan -> KILL escalation, enforces 0700/0600 perms, and handles real BusyBox ps', () => {
    const token = createProcessTreeToken();
    const wrapped = wrapPosixTrackedCommand(
      'sh -c \'trap "" TERM; sleep 60 & echo $! > "$TMPDIR/gc.pid"; wait\'',
      token,
    );
    const termCmd = buildPosixKillCommand(token, 'TERM');
    const killCmd = buildPosixKillCommand(token, 'KILL');
    const script = [
      'set -e',
      'd=$(mktemp -d /dev/shm/kiki-wsl-test-XXXXXX)',
      'cleanup() { rm -rf "$d"; }',
      'trap cleanup EXIT',
      'export TMPDIR="$d"',
      'umask 0002',
      `${wrapped} &`,
      'wpid=$!',
      'i=0; while [ ! -f "$d/gc.pid" ] && [ "$i" -lt 40 ]; do sleep 0.05; i=$((i+1)); done',
      'gc=$(cat "$d/gc.pid")',
      `kdir="$d/.kiki-ssh-${token}"`,
      'dir_mode=$(stat -c %a "$kdir")',
      'file_mode=$(stat -c %a "$kdir/pid")',
      'echo "MODES=$dir_mode:$file_mode"',
      `term_out=$(${termCmd})`,
      'echo "$term_out"',
      'sleep 0.4',
      'if [ -d "$kdir" ]; then echo "DIR_RETAINED=yes"; else echo "DIR_RETAINED=no"; fi',
      'if kill -0 "$gc" 2>/dev/null; then echo "GC_AFTER_TERM=alive"; else echo "GC_AFTER_TERM=dead"; fi',
      // Force BusyBox ps ahead of procps during KILL to prove real BusyBox 1.30.1 compatibility
      'mkdir -p "$d/bb"',
      'printf "#!/bin/sh\\nexec /bin/busybox ps \\"\\$@\\"\\n" > "$d/bb/ps"',
      'chmod 755 "$d/bb/ps"',
      `PATH="$d/bb:$PATH" ${killCmd}`,
      'if kill -0 "$gc" 2>/dev/null; then echo "GC_AFTER_KILL=alive"; else echo "GC_AFTER_KILL=dead"; fi',
      'if [ -d "$kdir" ]; then echo "DIR_AFTER_KILL=present"; else echo "DIR_AFTER_KILL=removed"; fi',
      'wait "$wpid" 2>/dev/null || true',
    ].join('\n');

    const res = spawnSync('wsl', ['-e', 'sh', '-c', script], { encoding: 'utf8', timeout: 15_000 });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('MODES=700:600');
    expect(res.stdout).toContain('KIKI_TREE ');
    expect(res.stdout).toContain('DIR_RETAINED=yes');
    expect(res.stdout).toContain('GC_AFTER_TERM=alive');
    expect(res.stdout).toContain('GC_AFTER_KILL=dead');
    expect(res.stdout).toContain('DIR_AFTER_KILL=removed');
  }, 20_000);

  it('removes the tracking directory after a normal exit 128 command with no surviving descendants', () => {
    const token = createProcessTreeToken();
    const wrapped = wrapPosixTrackedCommand('sh -c "exit 128"', token);
    const script = [
      'd=$(mktemp -d /dev/shm/kiki-wsl-128-XXXXXX)',
      'cleanup() { rm -rf "$d"; }',
      'trap cleanup EXIT',
      'export TMPDIR="$d"',
      wrapped,
      'rc=$?',
      `kdir="$d/.kiki-ssh-${token}"`,
      'echo "RC=$rc"',
      'if [ -d "$kdir" ]; then echo "DIR_AFTER_128=present"; else echo "DIR_AFTER_128=removed"; fi',
    ].join('\n');

    const res = spawnSync('wsl', ['-e', 'sh', '-c', script], { encoding: 'utf8', timeout: 15_000 });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('RC=128');
    expect(res.stdout).toContain('DIR_AFTER_128=removed');
  }, 20_000);
});

describe.skipIf(process.platform !== 'win32')('Windows SSH process-tree wrapper & killer (real PowerShell)', () => {
  let tempDir = '';

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'kaos-ssh-win-ptree-'));
  });

  afterEach(async () => {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      tempDir = '';
    }
  });

  function spawnEncodedPowerShell(script: string, env: NodeJS.ProcessEnv) {
    const source = `$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); ${script}`;
    return spawn('powershell.exe', [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(source, 'utf16le').toString('base64'),
    ], { env });
  }

  it('kills powershell -> node -> grandchild tree without affecting a parallel sibling PowerShell command', async () => {
    const targetToken = createProcessTreeToken();
    const siblingToken = createProcessTreeToken();
    const grandchildPidFile = join(tempDir, 'grandchild.pid');
    const siblingPidFile = join(tempDir, 'sibling.pid');
    const killtreeFixture = join(import.meta.dirname, 'fixtures', 'killtree.cjs');

    const targetScript = wrapWindowsTrackedScript(
      `& ${quotePowerShellSingle(process.execPath)} ${quotePowerShellSingle(killtreeFixture)} ${quotePowerShellSingle(grandchildPidFile)}`,
      targetToken,
    );
    const siblingScript = wrapWindowsTrackedScript(
      `[IO.File]::WriteAllText(${quotePowerShellSingle(siblingPidFile)}, [string]$PID); Start-Sleep -Milliseconds 1200; [Console]::Out.WriteLine('win-sibling-ok')`,
      siblingToken,
    );

    const env = { ...process.env, TEMP: tempDir, TMP: tempDir };
    const target = spawnEncodedPowerShell(targetScript, env);
    const sibling = spawnEncodedPowerShell(siblingScript, env);
    target.stdin.end();
    sibling.stdin.end();
    const siblingStdoutPromise = streamToBuffer(sibling.stdout);
    const siblingExitPromise = new Promise<number | null>((resolve) => sibling.once('close', resolve));
    const targetExitPromise = new Promise<number | null>((resolve) => target.once('close', resolve));

    let grandchildPid = -1;
    try {
      await vi.waitFor(() => {
        expect(existsSync(grandchildPidFile)).toBe(true);
        expect(existsSync(siblingPidFile)).toBe(true);
      }, { timeout: 15_000, interval: 50 });

      grandchildPid = Number(readFileSync(grandchildPidFile, 'utf8').trim());
      expect(grandchildPid).toBeGreaterThan(0);
      expect(isPidAlive(grandchildPid)).toBe(true);

      const killer = spawnEncodedPowerShell(buildWindowsKillScript(targetToken), env);
      killer.stdin.end();
      const killExit = await new Promise<number | null>((resolve) => killer.once('close', resolve));
      expect(killExit).toBe(0);

      await vi.waitFor(() => {
        expect(isPidAlive(grandchildPid)).toBe(false);
      }, { timeout: 10_000, interval: 50 });
      expect(() => process.kill(grandchildPid, 0)).toThrow(/ESRCH/);

      await targetExitPromise;
      expect(existsSync(join(tempDir, `.kiki-ssh-${targetToken}`))).toBe(false);

      expect(await siblingExitPromise).toBe(0);
      expect((await siblingStdoutPromise).toString('utf8').trim()).toBe('win-sibling-ok');
    } finally {
      if (grandchildPid > 0 && isPidAlive(grandchildPid)) {
        try { process.kill(grandchildPid, 'SIGKILL'); } catch {}
      }
      if (target.exitCode === null) target.kill('SIGKILL');
      if (sibling.exitCode === null) sibling.kill('SIGKILL');
    }
  }, 30_000);

  it('refuses to kill an unrelated process when the recorded StartTimeFileTimeUtc does not match (PID reuse guard)', async () => {
    const token = createProcessTreeToken();
    const siblingPidFile = join(tempDir, 'reuse-sibling.pid');
    const env = { ...process.env, TEMP: tempDir, TMP: tempDir };
    const sibling = spawnEncodedPowerShell(
      `[IO.File]::WriteAllText(${quotePowerShellSingle(siblingPidFile)}, [string]$PID); Start-Sleep -Milliseconds 1500; [Console]::Out.WriteLine('reuse-sibling-ok')`,
      env,
    );
    sibling.stdin.end();
    const siblingStdoutPromise = streamToBuffer(sibling.stdout);
    const siblingExitPromise = new Promise<number | null>((resolve) => sibling.once('close', resolve));

    let siblingPid = -1;
    try {
      await vi.waitFor(() => {
        expect(existsSync(siblingPidFile)).toBe(true);
      }, { timeout: 15_000, interval: 50 });
      siblingPid = Number(readFileSync(siblingPidFile, 'utf8').trim());
      expect(isPidAlive(siblingPid)).toBe(true);

      const trackingDir = join(tempDir, `.kiki-ssh-${token}`);
      await mkdir(trackingDir, { recursive: true });
      await writeFile(join(trackingDir, 'pid'), `${siblingPid}|123456789`, 'utf8');

      const killer = spawnEncodedPowerShell(buildWindowsKillScript(token), env);
      killer.stdin.end();
      const killExit = await new Promise<number | null>((resolve) => killer.once('close', resolve));
      expect(killExit).toBe(0);

      expect(isPidAlive(siblingPid)).toBe(true);
      expect(await siblingExitPromise).toBe(0);
      expect((await siblingStdoutPromise).toString('utf8').trim()).toBe('reuse-sibling-ok');
    } finally {
      if (siblingPid > 0 && isPidAlive(siblingPid)) {
        try { process.kill(siblingPid, 'SIGKILL'); } catch {}
      }
      if (sibling.exitCode === null) sibling.kill('SIGKILL');
    }
  }, 30_000);

  it('refuses to kill an unrelated process and fails closed (exit 4) when StartTimeFileTimeUtc is corrupted (PID|invalid)', async () => {
    const token = createProcessTreeToken();
    const siblingPidFile = join(tempDir, 'corrupt-sibling.pid');
    const env = { ...process.env, TEMP: tempDir, TMP: tempDir };
    const sibling = spawnEncodedPowerShell(
      `[IO.File]::WriteAllText(${quotePowerShellSingle(siblingPidFile)}, [string]$PID); Start-Sleep -Milliseconds 1500; [Console]::Out.WriteLine('corrupt-sibling-ok')`,
      env,
    );
    sibling.stdin.end();
    const siblingStdoutPromise = streamToBuffer(sibling.stdout);
    const siblingExitPromise = new Promise<number | null>((resolve) => sibling.once('close', resolve));

    let siblingPid = -1;
    try {
      await vi.waitFor(() => {
        expect(existsSync(siblingPidFile)).toBe(true);
      }, { timeout: 15_000, interval: 50 });
      siblingPid = Number(readFileSync(siblingPidFile, 'utf8').trim());
      expect(isPidAlive(siblingPid)).toBe(true);

      const trackingDir = join(tempDir, `.kiki-ssh-${token}`);
      await mkdir(trackingDir, { recursive: true });
      await writeFile(join(trackingDir, 'pid'), `${siblingPid}|invalid`, 'utf8');

      const killer = spawnEncodedPowerShell(buildWindowsKillScript(token), env);
      killer.stdin.end();
      const [killStderr, killExit] = await Promise.all([
        streamToBuffer(killer.stderr),
        new Promise<number | null>((resolve) => killer.once('close', resolve)),
      ]);
      expect(killExit).toBe(4);
      expect(killStderr.toString('utf8')).toContain('KIKI_IDENTITY_INVALID');
      expect(existsSync(trackingDir)).toBe(true);

      expect(isPidAlive(siblingPid)).toBe(true);
      expect(await siblingExitPromise).toBe(0);
      expect((await siblingStdoutPromise).toString('utf8').trim()).toBe('corrupt-sibling-ok');
    } finally {
      if (siblingPid > 0 && isPidAlive(siblingPid)) {
        try { process.kill(siblingPid, 'SIGKILL'); } catch {}
      }
      if (sibling.exitCode === null) sibling.kill('SIGKILL');
    }
  }, 30_000);
});
