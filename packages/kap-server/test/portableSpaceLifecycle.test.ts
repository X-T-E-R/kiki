import { createServer, type Server } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PORTABLE_SPACE_PREVIEW_TTL_MS } from '@kiki/protocol';
import { SpaceEndpoints } from '../src/services/portableSpace/endpoints';
import { PortableSpaceService } from '../src/services/portableSpace/portableSpaceService';
import { PREVIEW_SWEEP_INTERVAL_MS } from '../src/services/portableSpace/subscriptionPreviewStore';
import { packTarGz } from '../src/services/portableSpace/tarArchive';

function buildPackArchive(): Buffer {
  const files = new Map<string, Buffer>([
    ['agents/swept.md', Buffer.from('---\nname: swept\ndescription: Preview sweep test\n---\nSweep me.\n', 'utf8')],
  ]);
  return packTarGz(files);
}

function createMinimalService(homeDir: string): PortableSpaceService {
  const emptyList = async () => [];
  const noop = async () => {};
  const endpoints = new SpaceEndpoints(
    {
      bootstrap: {
        homeDir,
        osHomeDir: homeDir,
        spaceId: 'main',
        baseHomeDir: homeDir,
        configPath: join(homeDir, 'config.toml'),
        spaces: [{ id: 'main', path: homeDir, name: 'Main' }],
      } as never,
      config: {
        ready: Promise.resolve(),
        get: () => undefined,
        inspect: () => ({ userValue: undefined }),
        reload: noop,
        diagnostics: () => [],
      } as never,
      registry: {
        getSection: () => undefined,
        listSections: () => [],
      } as never,
      mcp: {
        read: async () => ({ mcpServers: {} }),
        write: noop,
      } as never,
      memory: {
        list: emptyList,
        get: async () => undefined,
        put: noop,
        delete: noop,
      } as never,
      memoryPersistence: {
        list: emptyList,
      } as never,
      scopes: {
        listWorkspaceIds: emptyList,
        listProjectBindings: emptyList,
      } as never,
      plugins: {
        list: emptyList,
        listPlugins: emptyList,
        reconcileOfficial: async () => ({ installed: [], errors: [] }),
      } as never,
      sessions: {
        list: () => [],
      } as never,
      index: {
        listRecent: async () => [],
        get: async () => undefined,
      } as never,
      logs: {} as never,
      storage: {} as never,
      log: {
        debug: () => {},
        info: () => {},
        warn: () => {},
        error: () => {},
      } as never,
    },
    {
      ensureDeviceKeypair: async () => ({ identity: 'AGE-SECRET-KEY-TEST', recipient: 'age1testrecipient' }),
      readExistingDeviceKeypair: async () => undefined,
    } as never,
    { allowLoopback: true },
  );
  return new PortableSpaceService(endpoints);
}

describe('PortableSpaceService preview sweeper lifecycle', () => {
  const tempDirs: string[] = [];
  const servers: Server[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    for (const server of servers.splice(0)) {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('keeps the 30s preview sweeper alive across production startAutoSync and evicts both preview tables without a second request', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kap-portable-sweep-'));
    tempDirs.push(root);
    const homeDir = join(root, 'home');
    const sourceDir = join(root, 'source-space');
    const targetDir = join(root, 'target-space');
    await Promise.all([
      mkdir(homeDir, { recursive: true }),
      mkdir(join(sourceDir, 'agents'), { recursive: true }),
      mkdir(targetDir, { recursive: true }),
    ]);
    await writeFile(
      join(sourceDir, 'agents', 'regular.md'),
      '---\nname: regular\ndescription: Regular preview item\n---\nHello.\n',
    );
    const archiveBytes = buildPackArchive();
    const httpServer = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/gzip', etag: '"sweep-v1"' });
      res.end(archiveBytes);
    });
    servers.push(httpServer);
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const address = httpServer.address();
    if (address === null || typeof address === 'string') throw new Error('Expected TCP address');
    const packUrl = `http://127.0.0.1:${address.port}/pack.tgz`;

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const service = createMinimalService(homeDir);
    try {
      service.startAutoSync();

      const internal = service as unknown as {
        previewStore: { size: number };
        previews: Map<string, unknown>;
        previewSweepTimer: unknown;
      };
      expect(internal.previewSweepTimer).toBeDefined();

      const subscribePreview = await service.previewSubscribe({
        source: { kind: 'url', url: packUrl },
        linkToSpaceId: 'main',
      });
      const regularPreview = await service.preview({
        mode: 'merge',
        sources: [{ kind: 'dir', path: sourceDir }],
        target: { kind: 'dir', path: targetDir },
      });

      expect(subscribePreview.previewToken).toBeTruthy();
      expect(regularPreview.previewToken).toBeTruthy();
      expect(internal.previewStore.size).toBe(1);
      expect(internal.previews.size).toBe(1);

      await vi.advanceTimersByTimeAsync(PORTABLE_SPACE_PREVIEW_TTL_MS + PREVIEW_SWEEP_INTERVAL_MS);

      expect(internal.previewStore.size).toBe(0);
      expect(internal.previews.size).toBe(0);

      const secondSub = await service.previewSubscribe({
        source: { kind: 'url', url: packUrl },
        linkToSpaceId: 'main',
      });
      const secondRegular = await service.preview({
        mode: 'merge',
        sources: [{ kind: 'dir', path: sourceDir }],
        target: { kind: 'dir', path: targetDir },
      });
      expect(secondSub.previewToken).toBeTruthy();
      expect(secondRegular.previewToken).toBeTruthy();
      expect(internal.previewStore.size).toBe(1);
      expect(internal.previews.size).toBe(1);

      await service.stopAutoSync();
      expect(internal.previewSweepTimer).toBeDefined();
      expect(internal.previewStore.size).toBe(1);
      expect(internal.previews.size).toBe(1);

      await service.dispose();
      expect(internal.previewSweepTimer).toBeUndefined();
      expect(internal.previewStore.size).toBe(0);
      expect(internal.previews.size).toBe(0);

      service.startAutoSync();
      expect(internal.previewSweepTimer).toBeUndefined();
    } finally {
      await service.dispose();
    }
  });

  it('rejects in-flight subscription and directory previews that finish after dispose without writing back to either table', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kap-portable-dispose-race-'));
    tempDirs.push(root);
    const homeDir = join(root, 'home');
    const sourceDir = join(root, 'source-space');
    const targetDir = join(root, 'target-space');
    await Promise.all([
      mkdir(homeDir, { recursive: true }),
      mkdir(join(sourceDir, 'agents'), { recursive: true }),
      mkdir(targetDir, { recursive: true }),
    ]);
    await writeFile(
      join(sourceDir, 'agents', 'late.md'),
      '---\nname: late\ndescription: Late preview item\n---\nLate.\n',
    );
    const archiveBytes = buildPackArchive();
    let enteredHttp!: () => void;
    let releaseHttp!: () => void;
    const httpEntered = new Promise<void>((resolve) => { enteredHttp = resolve; });
    const httpGate = new Promise<void>((resolve) => { releaseHttp = resolve; });
    const httpServer = createServer((_req, res) => {
      enteredHttp();
      void httpGate.then(() => {
        res.writeHead(200, { 'content-type': 'application/gzip', etag: '"late-v1"' });
        res.end(archiveBytes);
      });
    });
    servers.push(httpServer);
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const address = httpServer.address();
    if (address === null || typeof address === 'string') throw new Error('Expected TCP address');
    const packUrl = `http://127.0.0.1:${address.port}/pack.tgz`;

    const service = createMinimalService(homeDir);
    const internal = service as unknown as {
      previewStore: { size: number };
      previews: Map<string, unknown>;
      previewSweepTimer: unknown;
      endpoints: { load: (...args: unknown[]) => Promise<unknown> };
    };
    const origLoad = internal.endpoints.load.bind(internal.endpoints);
    let enteredLoad!: () => void;
    let releaseLoad!: () => void;
    const loadEntered = new Promise<void>((resolve) => { enteredLoad = resolve; });
    const loadGate = new Promise<void>((resolve) => { releaseLoad = resolve; });
    let blockedLoad = false;
    internal.endpoints.load = async (...args: unknown[]) => {
      if (!blockedLoad) {
        blockedLoad = true;
        enteredLoad();
        await loadGate;
      }
      return origLoad(...args);
    };

    try {
      const subPromise = service.previewSubscribe({
        source: { kind: 'url', url: packUrl },
        linkToSpaceId: 'main',
      });
      const subSettled = subPromise.then(
        () => ({ ok: true as const }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      const dirPromise = service.preview({
        mode: 'merge',
        sources: [{ kind: 'dir', path: sourceDir }],
        target: { kind: 'dir', path: targetDir },
      });
      const dirSettled = dirPromise.then(
        () => ({ ok: true as const }),
        (error: unknown) => ({ ok: false as const, error }),
      );

      await Promise.all([httpEntered, loadEntered]);
      await service.dispose();
      expect(internal.previewSweepTimer).toBeUndefined();
      expect(internal.previewStore.size).toBe(0);
      expect(internal.previews.size).toBe(0);

      releaseHttp();
      releaseLoad();

      const [subOutcome, dirOutcome] = await Promise.all([subSettled, dirSettled]);
      expect(subOutcome.ok).toBe(false);
      expect(dirOutcome.ok).toBe(false);
      expect(internal.previewStore.size).toBe(0);
      expect(internal.previews.size).toBe(0);
    } finally {
      releaseHttp();
      releaseLoad();
      await service.dispose();
    }
  });
});
