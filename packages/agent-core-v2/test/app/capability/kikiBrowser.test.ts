import { execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { ZipFile } from 'yazl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createKikiBrowserEntry } from '#/app/capability/entries/kikiBrowser';
import { onUnexpectedError } from '#/_base/errors/unexpectedError';
import { BROWSER_DRIVER_FILES, CHROME_METADATA_URL, browserResourcePaths, ensureBrowserChromeSandboxAccess, installedBrowserChrome, installedBrowserDriver, installBrowserChrome, installBrowserDriver, promoteResourcePath, updateBrowserChrome } from '#/app/capability/entries/browserResourceStore';
import type { CapabilityEntryContext } from '#/app/capability/entries/context';
import { HostProcessService } from '#/os/backends/node-local/hostProcessService';
import type { IHostProcessService } from '#/os/interface/hostProcess';

const repo = fileURLToPath(new URL('../../../../../', import.meta.url));
const driverSource = join(repo, 'apps/kimi-code/vendor/agent-browser/win32-x64/agent-browser.exe');
const donor = join(repo, 'packages/agent-core-v2/src/app/browser/donor');
const version = '123.4.5.6';
const chromeUrl = `https://storage.googleapis.com/chrome-for-testing-public/${version}/win64/chrome-win64.zip`;
async function archive(files: Record<string, string>) {
  const zip = new ZipFile();
  for (const [name, bytes] of Object.entries(files)) zip.addBuffer(Buffer.from(bytes), name);
  zip.end();
  const chunks: Buffer[] = [];
  for await (const chunk of zip.outputStream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

describe('browser components in isolated Kiki home', () => {
  let home: string;
  let server: Server;
  let base: string;
  let chromeBytes: Buffer;
  let fail = false;
  let stall = false;
  let onRequest: (() => void) | undefined;
  let probeOutput: string;
  const spawnProbe = vi.fn<IHostProcessService['spawn']>();
  const probeHost: IHostProcessService = { _serviceBrand: undefined, spawn: spawnProbe };
  beforeEach(async () => {
    probeOutput = 'agent-browser 0.38.2 kiki-no-replay-r1 kiki-stdio-r1';
    spawnProbe.mockReset().mockImplementation(async () => ({
      _serviceBrand: undefined, pid: 1, exitCode: 0, stdin: new PassThrough(),
      stdout: Readable.from([probeOutput]), stderr: Readable.from([]),
      wait: async () => 0, kill: async () => undefined, dispose: () => undefined,
    }));
    await mkdir(join(repo, '.tmp'), { recursive: true });
    home = await mkdtemp(join(repo, '.tmp', 'browser-install-'));
    chromeBytes = await archive({ 'chrome-win64/chrome.exe': 'synthetic Chrome executable', 'chrome-win64/chrome.dll': 'synthetic Chrome library' });
    fail = false;
    stall = false;
    onRequest = undefined;
    server = createServer((request, response) => {
      Promise.resolve().then(async () => {
        if (fail) { response.writeHead(503); response.end('temporary failure'); return; }
        if (stall) { onRequest?.(); return; }
        const key = decodeURIComponent((request.url ?? '/').slice(1));
        if (key === 'metadata') { response.end(JSON.stringify({ channels: { Stable: { version, downloads: { chrome: [{ platform: 'win64', url: chromeUrl }] } } } })); return; }
        const bytes = key === 'chrome.zip' ? chromeBytes : await readFile(key === 'agent-browser.exe' ? driverSource : join(donor, key));
        response.setHeader('content-length', bytes.length);
        response.end(bytes);
      }).catch(onUnexpectedError);
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('Fixture has no port');
    base = `http://127.0.0.1:${address.port}`;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });
  const fetchSource: typeof fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const file = url === CHROME_METADATA_URL ? 'metadata' : url === chromeUrl ? 'chrome.zip' : Object.entries(BROWSER_DRIVER_FILES).find(([, artifact]) => artifact.url === url)?.[0];
    if (file === undefined) throw new Error(`Unexpected install URL: ${url}`);
    return fetch(`${base}/${encodeURIComponent(file)}`, init);
  };
  function ctx(hostProcess: IHostProcessService = probeHost): CapabilityEntryContext {
    return { platform: 'win32', arch: 'x64', kimiHomeDir: home, userHomeDir: home,
      plugins: undefined as never, hostProcess, fetchImpl: fetchSource };
  }

  it('recovers a genuinely missing driver using pinned bytes and notices with a portable version probe', async () => {
    const entry = createKikiBrowserEntry(ctx());
    expect((await entry.detect()).steps.map((step) => step.state)).toEqual(['missing', 'missing']);
    const report = vi.fn();
    await entry.install(report, undefined, 'driver-only');
    expect(await installedBrowserDriver(home)).toBe(browserResourcePaths(home).driver);
    expect((await entry.detect()).steps.map((step) => step.state)).toEqual(['ok', 'missing']);
    expect(report).toHaveBeenCalledWith('driver-download', 100);
    expect(await readdir(browserResourcePaths(home).driverDirectory)).toEqual(expect.arrayContaining(Object.keys(BROWSER_DRIVER_FILES)));
    expect(await installedBrowserChrome(home)).toBeUndefined();
    expect((await entry.detect()).version).toBe('0.38.2');
    expect(spawnProbe).toHaveBeenCalledWith(browserResourcePaths(home).driver, ['--version'], { windowsHide: true });
  }, 30_000);

  it('does not accept a version probe without both fixed driver markers', async () => {
    const entry = createKikiBrowserEntry(ctx(), driverSource);
    probeOutput = 'agent-browser 0.38.2';
    expect(await entry.detect()).toMatchObject({ version: undefined, steps: [{ id: 'driver', state: 'missing' }, { id: 'chrome', state: 'missing' }] });
    spawnProbe.mockRejectedValueOnce(new Error('fixture host cannot execute this binary'));
    expect((await entry.detect()).steps[0]?.state).toBe('missing');
  });

  it.skipIf(process.platform !== 'win32' || process.arch !== 'x64')('executes the installed pinned Windows driver and verifies its real version markers', async () => {
    await installBrowserDriver(home, () => {}, fetchSource);
    const entry = createKikiBrowserEntry(ctx(new HostProcessService()));
    expect(await entry.detect()).toMatchObject({ version: '0.38.2', steps: [{ id: 'driver', state: 'ok' }, { id: 'chrome', state: 'missing' }] });
    expect(spawnProbe).not.toHaveBeenCalled();
  }, 30_000);

  it.skipIf(process.platform !== 'win32')('grants the Chrome sandbox read and execute access on install, update and first reuse only', async () => {
    const paths = browserResourcePaths(home);
    const aclFile = join(home, 'chrome-acl.txt');
    const icacls = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'icacls.exe');
    const sandboxSid = '*S-1-15-2-1';
    const sandboxRx = /\(A;[^;]*;(?:0x0*1200a9|GRGX);;;(?:AC|S-1-15-2-1)\)/i;
    async function readExecutableAcl(): Promise<string> {
      execFileSync(icacls, [paths.chrome, '/save', aclFile, '/Q']);
      const acl = await readFile(aclFile, 'utf16le');
      await rm(aclFile);
      return acl;
    }

    await installBrowserChrome(home, () => {}, fetchSource);
    expect(await readExecutableAcl()).toMatch(sandboxRx);
    execFileSync(icacls, [paths.chromeDirectory, '/remove:g', sandboxSid, '/T', '/Q']);
    expect(await readExecutableAcl()).not.toMatch(sandboxRx);
    const noFetch: typeof fetch = async () => { throw new Error('An installed browser must not download again'); };
    await installBrowserChrome(home, () => {}, noFetch);
    expect(await readExecutableAcl()).not.toMatch(sandboxRx);
    await rm(join(paths.chromeDirectory, '.sandbox-acl'));
    await installBrowserChrome(home, () => {}, noFetch);
    expect(await readExecutableAcl()).toMatch(sandboxRx);
    await updateBrowserChrome(home, () => {}, fetchSource);
    expect(await readExecutableAcl()).toMatch(sandboxRx);
    execFileSync(icacls, [paths.chromeDirectory, '/remove:g', sandboxSid, '/T', '/Q']);
    await rm(join(paths.chromeDirectory, '.sandbox-acl'));
    await ensureBrowserChromeSandboxAccess(home);
    expect(await readExecutableAcl()).toMatch(sandboxRx);
  });

  it.skipIf(process.platform !== 'win32')('reports a failed sandbox grant instead of hiding it and keeps the previous install on update', async () => {
    const paths = browserResourcePaths(home);
    await installBrowserChrome(home, () => {}, fetchSource);
    const marker = join(paths.chromeDirectory, '.sandbox-acl');
    await rm(marker);
    vi.stubEnv('SystemRoot', join(home, 'missing-system-root'));
    try {
      await expect(ensureBrowserChromeSandboxAccess(home)).rejects.toThrow(/Could not give the Chrome sandbox read access/);
      await expect(readFile(marker)).rejects.toThrow();
      await expect(updateBrowserChrome(home, () => {}, fetchSource)).rejects.toThrow(/Could not give the Chrome sandbox read access/);
      expect(await installedBrowserChrome(home)).toMatchObject({ version });
    } finally { vi.unstubAllEnvs(); }
  });

  it('downloads/extracts synthetic Chrome, reports progress and detects later executable corruption', async () => {
    const report = vi.fn();
    await installBrowserChrome(home, report, fetchSource);
    expect(await installedBrowserChrome(home)).toEqual({ executable: browserResourcePaths(home).chrome, version });
    expect(report).toHaveBeenCalledWith('chrome-download', 100);
    expect(report).toHaveBeenCalledWith('extract');
    await writeFile(browserResourcePaths(home).chrome, 'tampered');
    expect(await installedBrowserChrome(home)).toBeUndefined();
    await installBrowserChrome(home, report, fetchSource);
    expect(await installedBrowserChrome(home)).toEqual({ executable: browserResourcePaths(home).chrome, version });
    expect(await readdir(browserResourcePaths(home).root)).toEqual(['chrome']);
  });

  it('repairs corrupted managed driver files while preserving them when the replacement download fails', async () => {
    const entry = createKikiBrowserEntry(ctx());
    await entry.install(() => {}, undefined, 'driver-only');
    await writeFile(browserResourcePaths(home).driver, 'damaged driver');
    expect(await installedBrowserDriver(home)).toBeUndefined();
    fail = true;
    await expect(entry.install(() => {}, undefined, 'driver-only')).rejects.toThrow('HTTP 503');
    expect(await readFile(browserResourcePaths(home).driver, 'utf8')).toBe('damaged driver');
    fail = false;
    await entry.install(() => {}, undefined, 'driver-only');
    expect((await entry.detect()).steps.map((step) => step.state)).toEqual(['ok', 'missing']);
    expect(await readdir(browserResourcePaths(home).root)).toEqual(['driver-0.38.2-r1']);
  }, 30_000);

  it('cleans failed stages and succeeds on an explicit retry without losing the completed driver', async () => {
    await installBrowserDriver(home, () => {}, fetchSource);
    fail = true;
    await expect(installBrowserChrome(home, () => {}, fetchSource)).rejects.toThrow('HTTP 503');
    expect(await readdir(browserResourcePaths(home).root)).toEqual(['driver-0.38.2-r1']);
    expect(await installedBrowserDriver(home)).toBeDefined();
    fail = false;
    await installBrowserChrome(home, () => {}, fetchSource);
    expect(await installedBrowserChrome(home)).toBeDefined();
  }, 30_000);

  it('cancels a pending HTTP install and permits retry after staging cleanup', async () => {
    stall = true;
    const controller = new AbortController();
    const started = new Promise<void>((done) => { onRequest = done; });
    const pending = installBrowserDriver(home, () => {}, fetchSource, controller.signal);
    const rejected = expect(pending).rejects.toThrow();
    await started;
    controller.abort();
    await rejected;
    expect(await readdir(browserResourcePaths(home).root)).toEqual([]);
    stall = false;
    await installBrowserDriver(home, () => {}, fetchSource);
    expect(await installedBrowserDriver(home)).toBeDefined();
  }, 30_000);

  it('rejects unapproved Chrome origins and unsafe ZIPs before promotion', async () => {
    const badMetadata: typeof fetch = async () => new Response(JSON.stringify({ channels: { Stable: { version, downloads: { chrome: [{ platform: 'win64', url: 'https://example.test/other.zip' }] } } } }));
    await expect(installBrowserChrome(home, () => {}, badMetadata)).rejects.toThrow('approved Windows download');
    chromeBytes = await archive({ 'chrome-win64/other.txt': 'not a browser' });
    await expect(installBrowserChrome(home, () => {}, fetchSource)).rejects.toThrow();
    expect(await installedBrowserChrome(home)).toBeUndefined();
    expect(await readdir(browserResourcePaths(home).root)).toEqual([]);
  });

  it('keeps the installed Chrome bytes when an update fails and reports a disk replacement when it succeeds', async () => {
    await installBrowserChrome(home, () => {}, fetchSource);
    const executable = browserResourcePaths(home).chrome;
    const library = join(browserResourcePaths(home).chromeDirectory, 'chrome-win64', 'chrome.dll');
    const beforeExe = await readFile(executable);
    const beforeDll = await readFile(library);
    fail = true;
    await expect(updateBrowserChrome(home, () => {}, fetchSource)).rejects.toThrow('HTTP 503');
    expect(await readFile(executable)).toEqual(beforeExe);
    expect(await readFile(library)).toEqual(beforeDll);
    expect(spawnProbe).not.toHaveBeenCalled();
    fail = false;
    chromeBytes = await archive({ 'chrome-win64/chrome.exe': 'updated executable', 'chrome-win64/chrome.dll': 'updated library' });
    const entry = createKikiBrowserEntry(ctx(), driverSource);
    expect(await entry.update!(() => {})).toBe('browser-components-updated-on-disk');
    expect(await readFile(executable, 'utf8')).toBe('updated executable');
    expect(spawnProbe).not.toHaveBeenCalled();
    const names = await readdir(browserResourcePaths(home).root);
    expect(names.filter((name) => name.includes('previous') || name.startsWith('.chrome-install-'))).toEqual([]);
  }, 30_000);

  it('rolls a failed resource promotion back onto the original bytes', async () => {
    const destination = join(home, 'resource');
    await mkdir(destination, { recursive: true });
    await writeFile(join(destination, 'chrome.exe'), 'original-bytes');
    await expect(promoteResourcePath(join(home, 'missing-staged'), destination)).rejects.toThrow();
    expect(await readFile(join(destination, 'chrome.exe'), 'utf8')).toBe('original-bytes');
    const staged = join(home, 'staged-file');
    const file = join(home, 'daemon.bin');
    await writeFile(file, 'original-file');
    await expect(promoteResourcePath(join(home, 'missing-file'), file)).rejects.toThrow();
    expect(await readFile(file, 'utf8')).toBe('original-file');
    await writeFile(staged, 'updated-file');
    await promoteResourcePath(staged, file);
    expect(await readFile(file, 'utf8')).toBe('updated-file');
    expect(await readdir(home)).not.toEqual(expect.arrayContaining([expect.stringContaining('previous')]));
  });

  it('reuses the bundled real driver without downloading it and rejects other platforms for automatic setup', async () => {
    const source = vi.fn(fetchSource);
    const entry = createKikiBrowserEntry({ ...ctx(), fetchImpl: source }, driverSource);
    await entry.install(() => {}, undefined, 'driver-only');
    expect(source).not.toHaveBeenCalled();
    expect(createKikiBrowserEntry({ ...ctx(), platform: 'linux' }).supported).toBe(false);
  });
});
