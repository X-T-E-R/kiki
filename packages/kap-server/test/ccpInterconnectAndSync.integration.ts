import { execFileSync } from 'node:child_process';
import { existsSync, linkSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createConnection, createServer, type Server as NetServer, type Socket } from 'node:net';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { gunzipSync, gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  IMemoryStore,
  ISessionIndex,
  ISessionManager,
  IThreadCommunicationService,
  IThreadMailboxStore,
  IWorkspaceService,
  SEND_PEER_THREAD_MESSAGE,
  resolveProjectIdentity,
  type IThreadPeerSendCapability,
} from '@kiki/agent-core-v2';
import type { IHostProcess, IHostProcessService } from '@kiki/agent-core-v2/os/interface/hostProcess';
import { createKlient } from '@kiki/klient/http';
import {
  CcpTunnelConnector,
  SystemCcpTunnelRunner,
  type CcpKeepaliveScheduler,
  type CcpRuntimeInfo,
  type CcpTunnelProcess,
  type CcpTunnelRunner,
} from '../src/services/ccpTunnel/connector';
import { packTarGz } from '../src/services/portableSpace/tarArchive';
import { startServer, type RunningServer } from '../src/start';
import { TEST_HOST_IDENTITY } from './helpers/hostIdentity';

type StartServerOptions = Parameters<typeof startServer>[0];

const servers: RunningServer[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGit(cwd: string, args: string[]): void {
  execFileSync('git', args, {
    cwd,
    stdio: 'pipe',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Kiki Test',
      GIT_AUTHOR_EMAIL: 'test@example.test',
      GIT_COMMITTER_NAME: 'Kiki Test',
      GIT_COMMITTER_EMAIL: 'test@example.test',
    },
  });
}

function serverEndpoint(server: RunningServer): string {
  return `http://127.0.0.1:${server.port}`;
}

async function bootServer(
  homeDir: string,
  osHomeDir: string,
  extra?: Partial<StartServerOptions>,
): Promise<RunningServer> {
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(osHomeDir, { recursive: true });
  const server = await startServer({
    host: '127.0.0.1',
    port: 0,
    homeDir,
    osHomeDir,
    logLevel: 'silent',
    hostIdentity: TEST_HOST_IDENTITY,
    ...extra,
  });
  servers.push(server);
  return server;
}

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!;
    await server.close().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 });
  }
});

describe('CCP loopback interconnect, bridge-only pairing, and full-fidelity sync', () => {
  it('pairs via loopbackEndpoint with includeGui=false, serves bidirectional thread bridges, rejects GUI broker calls, and pulls all memory scopes, ~/.agents/skills (including git-backed >256KiB), and complete sessions with immediate ISessionIndex visibility', async () => {
    const sandbox = makeTempDir('kiki-ccp-sync-');
    const homeA = join(sandbox, 'home-a');
    const osHomeA = join(sandbox, 'os-home-a');
    const workA = join(sandbox, 'work-a');
    const homeB = join(sandbox, 'home-b');
    const osHomeB = join(sandbox, 'os-home-b');
    const workB = join(sandbox, 'work-b');
    mkdirSync(workA, { recursive: true });
    mkdirSync(workB, { recursive: true });

    const agentsSkillsB = join(osHomeB, '.agents', 'skills');
    const plainSkillDir = join(agentsSkillsB, 'colab-plain-skill');
    mkdirSync(plainSkillDir, { recursive: true });
    writeFileSync(
      join(plainSkillDir, 'SKILL.md'),
      '---\nname: colab-plain-skill\ndescription: Plain skill in ~/.agents/skills\n---\nPlain skill instructions.\n',
      'utf8',
    );
    const largePayload = Buffer.alloc(320 * 1024, 0x41);
    writeFileSync(join(plainSkillDir, 'large-reference.txt'), largePayload);

    const gitSkillsRoot = join(workB, '.agents', 'skills');
    const gitSkillDir = join(gitSkillsRoot, 'colab-git-skill');
    mkdirSync(gitSkillDir, { recursive: true });
    writeFileSync(
      join(gitSkillDir, 'SKILL.md'),
      '---\nname: colab-git-skill\ndescription: Git-backed skill\n---\nGit skill instructions.\n',
      'utf8',
    );
    writeFileSync(join(gitSkillDir, 'helper.py'), 'print("ok")\n', 'utf8');
    runGit(workB, ['init']);
    runGit(workB, ['add', '.']);
    runGit(workB, ['commit', '-m', 'init git skill']);

    const serverA = await bootServer(homeA, osHomeA);
    const serverB = await bootServer(homeB, osHomeB);
    const clientA = createKlient({ endpoint: serverEndpoint(serverA), token: serverA.localOwnerToken });
    const clientB = createKlient({ endpoint: serverEndpoint(serverB), token: serverB.localOwnerToken });

    try {
      await clientA.global.sessions.create({ sessionId: 'local-main', workDir: workA });
      await clientB.global.sessions.create({ sessionId: 'colab-main', workDir: workB });
      await serverA.core.accessor.get(ISessionManager).close('local-main');
      await serverB.core.accessor.get(ISessionManager).close('colab-main');

      const pairCode = await clientB.rest!.connections.createPairCode({ trustTier: 'trusted_personal' });
      expect(pairCode.loopbackEndpoint).toBeDefined();
      expect(pairCode.loopbackEndpoint).toMatch(/^https:\/\/127\.0\.0\.1:\d+$/);
      expect(pairCode.suggestedEndpoints).not.toContain(pairCode.loopbackEndpoint);
      expect(pairCode.tlsFingerprint).toBeDefined();

      const paired = await clientA.rest!.connections.pair({
        endpoint: pairCode.loopbackEndpoint!,
        code: pairCode.code,
        label: 'colab-runtime',
        includeGui: false,
        fingerprint: pairCode.tlsFingerprint,
      });
      expect(paired.purposes).toEqual(['bridge']);
      expect(paired.purposes).not.toContain('gui');
      expect(paired.backgroundSummary).toBe(false);
      expect(paired.state).toBe('online');

      const brokerCall = await fetch(`${serverEndpoint(serverA)}/api/remote-connections/${encodeURIComponent(paired.id)}/call`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${serverA.localOwnerToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ operation: 'meta' }),
      });
      expect(brokerCall.status).toBe(403);
      const brokerJson = (await brokerCall.json()) as { msg?: string };
      expect(brokerJson.msg).toBe('gui_connection_required');

      const waitForReverseBridge = async () => {
        const deadline = Date.now() + 15_000;
        for (;;) {
          const status = await clientB.rest!.threadBridges.status();
          const reverse = status.outbound.find(
            (link) => link.grant.target.homeId === serverA.admission.identity.homeId && link.enabled && !link.grant.revoked,
          );
          if (reverse !== undefined) return reverse;
          if (Date.now() >= deadline) throw new Error(`Timed out waiting for reverse bridge: ${JSON.stringify(status)}`);
          await new Promise((r) => setTimeout(r, 100));
        }
      };
      const reverseLink = await waitForReverseBridge();

      const workspaceA = (await serverA.core.accessor.get(IWorkspaceService).list())[0]!;
      const workspaceB = (await serverB.core.accessor.get(IWorkspaceService).list())[0]!;
      const threadsA = serverA.core.accessor.get(IThreadCommunicationService);
      const threadsB = serverB.core.accessor.get(IThreadCommunicationService);
      const peerSendA = threadsA as unknown as IThreadPeerSendCapability;
      const peerSendB = threadsB as unknown as IThreadPeerSendCapability;

      const waitLocalListedFromB = async () => {
        const deadline = Date.now() + 15_000;
        for (;;) {
          try {
            const listed = await threadsB.listThreads({
              caller: { workspaceId: workspaceB.id, sessionId: 'colab-main' },
              bridgeId: reverseLink.grant.id,
            });
            if (listed.threads.some((t) => t.ref.sessionId === 'local-main')) return listed;
          } catch {}
          if (Date.now() >= deadline) throw new Error('Timed out waiting for reverse WS bridge listThreads');
          await new Promise((r) => setTimeout(r, 100));
        }
      };
      const listedLocalFromB = await waitLocalListedFromB();
      const localThreadRef = listedLocalFromB.threads.find((t) => t.ref.sessionId === 'local-main')!.ref;
      const bToA = await peerSendB[SEND_PEER_THREAD_MESSAGE]({
        source: { hostId: serverB.admission.identity.hostId, workspaceId: workspaceB.id, sessionId: 'colab-main' },
        target: localThreadRef,
        content: 'Hello from bridge-only Colab over loopback TLS',
        idempotencyKey: 'colab-to-local-1',
      });
      expect(['delivered', 'pending']).toContain(bToA.delivery);
      const inboxA = await serverA.core.accessor.get(IThreadMailboxStore).readMessages({ group: 'session:local-main', limit: 10 });
      expect(inboxA.items.some((item) => item.message.content === 'Hello from bridge-only Colab over loopback TLS')).toBe(true);

      const listedColabFromA = await threadsA.listThreads({
        caller: { workspaceId: workspaceA.id, sessionId: 'local-main' },
        connectionId: paired.id,
      });
      const colabThreadRef = listedColabFromA.threads.find((t) => t.ref.sessionId === 'colab-main')!.ref;
      const aToB = await peerSendA[SEND_PEER_THREAD_MESSAGE]({
        source: { hostId: serverA.admission.identity.hostId, workspaceId: workspaceA.id, sessionId: 'local-main' },
        target: colabThreadRef,
        content: 'Dispatching GPU job to Colab',
        idempotencyKey: 'local-to-colab-1',
      });
      expect(['delivered', 'pending']).toContain(aToB.delivery);
      const inboxB = await serverB.core.accessor.get(IThreadMailboxStore).readMessages({ group: 'session:colab-main', limit: 10 });
      expect(inboxB.items.some((item) => item.message.content === 'Dispatching GPU job to Colab')).toBe(true);

      const identityA = await resolveProjectIdentity(workA);
      const identityB = await clientB.rest!.sync.resolveProjectIdentity({ cwd: workB, bind: true });
      const memB = serverB.core.accessor.get(IMemoryStore);
      const validityUntil = '2027-01-01T00:00:00.000Z';
      await memB.put({
        action: 'create',
        scope: { kind: 'global' },
        type: 'user',
        title: 'Global User Preference',
        body: 'Prefer deterministic tests.',
        basis: { kind: 'human', note: 'User preference', refs: ['session-1/t1'] },
        validity: { check: 'Recheck quarterly', until: validityUntil },
        applicability: 'portable',
        reason: 'test',
        source: { writer: 'user' },
      });
      await memB.put({
        action: 'create',
        scope: { kind: 'persona', personaId: 'nia' },
        type: 'feedback',
        title: 'Persona Voice Note',
        body: 'Keep responses crisp.',
        basis: { kind: 'observed', note: 'Observed tone' },
        applicability: 'portable',
        reason: 'test',
        source: { writer: 'user' },
      });
      await memB.put({
        action: 'create',
        scope: { kind: 'workspace', workspaceId: identityB.projectId },
        type: 'project',
        title: 'Workspace Training Note',
        body: 'Use bf16 on A100.',
        basis: { kind: 'derived', note: 'Benchmark result' },
        applicability: 'portable',
        reason: 'test',
        source: { writer: 'user' },
      });
      await memB.put({
        action: 'create',
        scope: { kind: 'persona_workspace', workspaceId: identityB.projectId, personaId: 'nia' },
        type: 'reference',
        title: 'Persona Workspace Note',
        body: 'Checkpoint path convention.',
        applicability: 'portable',
        reason: 'test',
        source: { writer: 'user' },
      });
      await memB.put({
        action: 'create',
        scope: { kind: 'global' },
        type: 'reference',
        title: 'Machine Local Ephemeral Path',
        body: 'Only valid on Colab container.',
        applicability: 'machine-local',
        reason: 'test',
        source: { writer: 'user' },
      });

      const colabSessionSummary = await serverB.core.accessor.get(ISessionIndex).get('colab-main');
      expect(colabSessionSummary).toBeDefined();
      const colabSessionRoot = join(homeB, 'sessions', colabSessionSummary!.workspaceId, 'colab-main');
      mkdirSync(join(colabSessionRoot, 'attachments'), { recursive: true });
      mkdirSync(join(colabSessionRoot, 'media'), { recursive: true });
      mkdirSync(join(colabSessionRoot, 'media-originals'), { recursive: true });
      mkdirSync(join(colabSessionRoot, 'agent-outcomes'), { recursive: true });
      mkdirSync(join(colabSessionRoot, 'agents', 'main', 'blobs'), { recursive: true });
      mkdirSync(join(colabSessionRoot, 'agents', 'main', 'tasks'), { recursive: true });
      writeFileSync(join(colabSessionRoot, 'attachments', 'metrics.txt'), 'loss=0.123\n', 'utf8');
      writeFileSync(join(colabSessionRoot, 'media', 'plot.bin'), Buffer.from([1, 2, 3, 4, 5]));
      writeFileSync(join(colabSessionRoot, 'media-originals', 'raw.bin'), Buffer.from([9, 8, 7]));
      writeFileSync(join(colabSessionRoot, 'agent-outcomes', 'final.json'), '{"ok":true}', 'utf8');
      writeFileSync(join(colabSessionRoot, 'agents', 'main', 'blobs', 'tool-blob.bin'), Buffer.from([0xde, 0xad, 0xbe, 0xef]));
      writeFileSync(join(colabSessionRoot, 'agents', 'main', 'tasks', 'task-1.json'), '{"status":"done"}', 'utf8');

      const pullReceipt = await clientA.rest!.sync.pullFromPeer(paired.id, {
        includeConfig: false,
        includeCredentials: false,
        includeMemories: true,
        includeSkills: true,
        includeGitSkills: true,
        sessions: { mode: 'ids', sessionIds: ['colab-main'] },
        workDir: workB,
        targetWorkDir: workA,
      });

      expect(pullReceipt.memoriesApplied).toBe(4);
      expect(pullReceipt.skillsApplied).toBeGreaterThanOrEqual(4);
      expect(pullReceipt.sessionsApplied).toBe(1);
      expect(pullReceipt.sessionsSkipped).toBe(0);

      const memA = serverA.core.accessor.get(IMemoryStore);
      const globalA = await memA.list({ kind: 'global' });
      expect(globalA.map((m) => m.title)).toEqual(['Global User Preference']);
      expect(globalA[0]?.basis).toEqual({ kind: 'human', note: 'User preference', refs: ['session-1/t1'] });
      expect(globalA[0]?.validity).toEqual({ check: 'Recheck quarterly', until: validityUntil });

      const personaA = await memA.list({ kind: 'persona', personaId: 'nia' });
      expect(personaA.map((m) => m.title)).toEqual(['Persona Voice Note']);
      expect(personaA[0]?.basis).toEqual({ kind: 'observed', note: 'Observed tone' });

      const wsA = await memA.list({ kind: 'workspace', workspaceId: identityA.projectId });
      expect(wsA.map((m) => m.title)).toEqual(['Workspace Training Note']);
      expect(wsA[0]?.basis).toEqual({ kind: 'derived', note: 'Benchmark result' });

      const personaWsA = await memA.list({ kind: 'persona_workspace', workspaceId: identityA.projectId, personaId: 'nia' });
      expect(personaWsA.map((m) => m.title)).toEqual(['Persona Workspace Note']);

      expect(readFileSync(join(homeA, 'skills', 'colab-plain-skill', 'SKILL.md'), 'utf8')).toContain('Plain skill instructions.');
      expect(readFileSync(join(homeA, 'skills', 'colab-plain-skill', 'large-reference.txt'))).toEqual(largePayload);
      expect(readFileSync(join(homeA, 'skills', 'colab-git-skill', 'SKILL.md'), 'utf8')).toContain('Git skill instructions.');
      expect(readFileSync(join(homeA, 'skills', 'colab-git-skill', 'helper.py'), 'utf8')).toBe('print("ok")\n');

      const indexA = serverA.core.accessor.get(ISessionIndex);
      const pulledSession = await indexA.get('colab-main');
      expect(pulledSession).toBeDefined();
      expect(pulledSession?.workspaceId).toBe(identityA.workDirKey);
      expect(pulledSession?.cwd).toBe(workA);
      const recentA = await indexA.listRecent({ limit: 10 });
      expect(recentA.items.some((item) => item.id === 'colab-main')).toBe(true);

      const pulledRootA = join(homeA, 'sessions', identityA.workDirKey, 'colab-main');
      expect(readFileSync(join(pulledRootA, 'attachments', 'metrics.txt'), 'utf8')).toBe('loss=0.123\n');
      expect(readFileSync(join(pulledRootA, 'media', 'plot.bin'))).toEqual(Buffer.from([1, 2, 3, 4, 5]));
      expect(readFileSync(join(pulledRootA, 'media-originals', 'raw.bin'))).toEqual(Buffer.from([9, 8, 7]));
      expect(readFileSync(join(pulledRootA, 'agent-outcomes', 'final.json'), 'utf8')).toBe('{"ok":true}');
      expect(readFileSync(join(pulledRootA, 'agents', 'main', 'blobs', 'tool-blob.bin'))).toEqual(Buffer.from([0xde, 0xad, 0xbe, 0xef]));
      expect(readFileSync(join(pulledRootA, 'agents', 'main', 'tasks', 'task-1.json'), 'utf8')).toBe('{"status":"done"}');

      await expect(fetch(pairCode.loopbackEndpoint!.replace(/^https:/, 'http:') + '/api/remote-connections/handshake')).rejects.toThrow();

      const freshTargetDir = join(sandbox, 'fresh-unregistered-target');
      mkdirSync(freshTargetDir, { recursive: true });
      const freshIdentity = await resolveProjectIdentity(freshTargetDir);
      const freshPull = await clientA.rest!.sync.pullFromPeer(paired.id, {
        includeConfig: false,
        includeCredentials: false,
        includeMemories: true,
        includeSkills: false,
        sessions: { mode: 'ids', sessionIds: ['colab-main'] },
        targetWorkDir: freshTargetDir,
      });
      expect(freshPull.memoriesApplied).toBeGreaterThanOrEqual(2);
      expect(freshPull.sessionsApplied).toBe(0);
      expect(freshPull.sessionsSkipped).toBe(1);
      const freshWsMemories = await memA.list({ kind: 'workspace', workspaceId: freshIdentity.projectId });
      expect(freshWsMemories.map((m) => m.title)).toEqual(['Workspace Training Note']);

      const globalB = (await memB.list({ kind: 'global' })).find((m) => m.title === 'Global User Preference')!;
      await memB.put({
        action: 'update',
        scope: { kind: 'global' },
        id: globalB.id,
        expectedRevision: globalB.revision,
        type: 'reference',
        title: globalB.title,
        body: globalB.body,
        basis: globalB.basis,
        validity: null,
        applicability: 'portable',
        reason: 'change type and clear validity',
        source: { writer: 'user' },
      });
      const updatePull = await clientA.rest!.sync.pullFromPeer(paired.id, {
        includeConfig: false,
        includeCredentials: false,
        includeMemories: true,
        includeSkills: false,
        memoryScopes: ['global'],
      });
      expect(updatePull.memoriesApplied).toBe(1);
      const updatedGlobalA = (await memA.list({ kind: 'global' })).find((m) => m.title === 'Global User Preference')!;
      expect(updatedGlobalA.type).toBe('reference');
      expect(updatedGlobalA.validity).toBeUndefined();

      const rejectedImport = await clientA.rest!.sync.importBundle({
        format: 'kiki.sync-bundle.v1',
        exportedAt: new Date().toISOString(),
        sessions: [
          {
            sessionId: 'rogue-session',
            relativePath: 'state.json',
            contentBase64: Buffer.from(JSON.stringify({ workspaceId: identityA.workDirKey })).toString('base64'),
          },
          {
            sessionId: 'rogue-session',
            relativePath: 'rogue.lock',
            contentBase64: Buffer.from('nope').toString('base64'),
          },
        ],
      });
      expect(rejectedImport.sessionsApplied).toBe(0);
      expect(rejectedImport.sessionsSkipped).toBe(1);
    } finally {
      await clientA.close();
      await clientB.close();
    }
  }, 60_000);

  it('transfers artifact directories and single files between trusted file_sync peers while enforcing capability and path safety gates', async () => {
    const sandbox = makeTempDir('kiki-file-sync-');
    const homeA = join(sandbox, 'home-a');
    const osHomeA = join(sandbox, 'os-home-a');
    const homeB = join(sandbox, 'home-b');
    const osHomeB = join(sandbox, 'os-home-b');
    const serverA = await bootServer(homeA, osHomeA);
    const serverB = await bootServer(homeB, osHomeB);
    const clientA = createKlient({ endpoint: serverEndpoint(serverA), token: serverA.localOwnerToken });
    const clientB = createKlient({ endpoint: serverEndpoint(serverB), token: serverB.localOwnerToken });

    try {
      const restrictedCode = await clientB.rest!.connections.createPairCode({ trustTier: 'restricted_peer' });
      const restrictedConn = await clientA.rest!.connections.pair({
        endpoint: restrictedCode.loopbackEndpoint!,
        code: restrictedCode.code,
        label: 'restricted-b',
        includeGui: false,
        backgroundSummary: false,
      });

      const remoteArtifactDir = join(sandbox, 'remote-build', 'MyPlugin.vst3');
      mkdirSync(join(remoteArtifactDir, 'Contents', 'x86_64-linux'), { recursive: true });
      writeFileSync(join(remoteArtifactDir, 'Contents', 'x86_64-linux', 'MyPlugin.so'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02]));
      writeFileSync(join(remoteArtifactDir, 'Contents', 'moduleinfo.json'), '{"name":"MyPlugin"}\n');
      const remoteSingleFile = join(sandbox, 'remote-build', 'MyPlugin.clap');
      writeFileSync(remoteSingleFile, Buffer.from([0xca, 0xfe, 0xba, 0xbe]));

      await expect(
        clientA.rest!.sync.pullFilesFromPeer(restrictedConn.id, {
          remotePath: remoteArtifactDir,
          localPath: join(sandbox, 'denied-pull'),
        }),
      ).rejects.toThrow();

      const noFileSyncCode = await clientB.rest!.connections.createPairCode({
        trustTier: 'trusted_personal',
        meshCapabilities: ['read', 'send'],
      });
      const noFileSyncConn = await clientA.rest!.connections.pair({
        endpoint: noFileSyncCode.loopbackEndpoint!,
        code: noFileSyncCode.code,
        label: 'trusted-no-filesync',
        includeGui: false,
        backgroundSummary: false,
      });
      await expect(
        clientA.rest!.sync.pullFilesFromPeer(noFileSyncConn.id, {
          remotePath: remoteArtifactDir,
          localPath: join(sandbox, 'denied-pull-2'),
        }),
      ).rejects.toThrow();

      const trustedCode = await clientB.rest!.connections.createPairCode({ trustTier: 'trusted_personal' });
      const trustedConn = await clientA.rest!.connections.pair({
        endpoint: trustedCode.loopbackEndpoint!,
        code: trustedCode.code,
        label: 'trusted-b',
        includeGui: false,
        backgroundSummary: false,
      });

      const pulledDir = join(sandbox, 'local-artifacts', 'MyPlugin.vst3');
      const pullDirReceipt = await clientA.rest!.sync.pullFilesFromPeer(trustedConn.id, {
        remotePath: remoteArtifactDir,
        localPath: pulledDir,
      });
      expect(pullDirReceipt.kind).toBe('directory');
      expect(pullDirReceipt.fileCount).toBe(2);
      expect(readFileSync(join(pulledDir, 'Contents', 'x86_64-linux', 'MyPlugin.so'))).toEqual(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02]));
      expect(readFileSync(join(pulledDir, 'Contents', 'moduleinfo.json'), 'utf8')).toBe('{"name":"MyPlugin"}\n');

      const pulledFile = join(sandbox, 'local-artifacts', 'MyPlugin.clap');
      const pullFileReceipt = await clientA.rest!.sync.pullFilesFromPeer(trustedConn.id, {
        remotePath: remoteSingleFile,
        localPath: pulledFile,
      });
      expect(pullFileReceipt.kind).toBe('file');
      expect(pullFileReceipt.fileCount).toBe(1);
      expect(readFileSync(pulledFile)).toEqual(Buffer.from([0xca, 0xfe, 0xba, 0xbe]));

      const pushedRemoteDir = join(sandbox, 'remote-pushed', 'MyPlugin.vst3');
      const pushDirReceipt = await clientA.rest!.sync.pushFilesToPeer(trustedConn.id, {
        localPath: pulledDir,
        remotePath: pushedRemoteDir,
      });
      expect(pushDirReceipt.kind).toBe('directory');
      expect(pushDirReceipt.fileCount).toBe(2);
      expect(readFileSync(join(pushedRemoteDir, 'Contents', 'x86_64-linux', 'MyPlugin.so'))).toEqual(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02]));

      mkdirSync(join(osHomeB, '.ssh'), { recursive: true });
      writeFileSync(join(osHomeB, '.ssh', 'id_ed25519'), 'PRIVATE\n');
      mkdirSync(join(osHomeB, '.gnupg'), { recursive: true });
      writeFileSync(join(osHomeB, '.gnupg', 'secring.gpg'), 'GPG\n');
      mkdirSync(join(homeB, 'credentials'), { recursive: true });
      writeFileSync(join(homeB, 'credentials', 'device-x25519.key'), 'AGE-SECRET\n');

      mkdirSync(join(homeB, 'secrets', 'nb-search'), { recursive: true });
      writeFileSync(join(homeB, 'secrets', 'nb-search', 'gui-credentials.json'), '{"slots":{"exa":"secret"}}');
      writeFileSync(join(homeB, 'config.local.toml'), 'token = "local-secret"\n');
      for (const secretPath of [
        join(osHomeB, '.ssh', 'id_ed25519'),
        join(osHomeB, '.gnupg', 'secring.gpg'),
        join(homeB, 'credentials', 'device-x25519.key'),
        join(homeB, 'secrets', 'nb-search', 'gui-credentials.json'),
        join(homeB, 'config.local.toml'),
        join(homeB, 'server', 'server.local-owner'),
      ]) {
        await expect(
          clientA.rest!.sync.pullFilesFromPeer(trustedConn.id, {
            remotePath: secretPath,
            localPath: join(sandbox, 'should-not-exist'),
          }),
        ).rejects.toThrow();
      }

      const protectedTarget = join(sandbox, 'protected-hardlink-origin.txt');
      const hardlinkDest = join(sandbox, 'hardlinked-dest.txt');
      const hardlinkExportSource = join(sandbox, 'hardlinked-export-source.txt');
      writeFileSync(protectedTarget, 'ORIGINAL-UNTOUCHED\n');
      let hardlinkCreated = false;
      try {
        linkSync(protectedTarget, hardlinkDest);
        linkSync(protectedTarget, hardlinkExportSource);
        hardlinkCreated = true;
      } catch {
        hardlinkCreated = false;
      }
      if (hardlinkCreated) {
        await expect(
          clientA.rest!.sync.importFiles({
            destinationPath: hardlinkDest,
            kind: 'file',
            archiveBase64: packTarGz(new Map([['overwrite.txt', Buffer.from('OVERWRITTEN')]])).toString('base64'),
          }),
        ).rejects.toThrow(/Hardlinked destination/i);
        expect(readFileSync(protectedTarget, 'utf8')).toBe('ORIGINAL-UNTOUCHED\n');

        await expect(
          clientA.rest!.sync.pullFilesFromPeer(trustedConn.id, {
            remotePath: hardlinkExportSource,
            localPath: join(sandbox, 'hardlinked-export-pull.txt'),
          }),
        ).rejects.toThrow(/Hardlinked source file/i);
      }

      const symlinkDir = join(sandbox, 'remote-symlink-dir');
      mkdirSync(symlinkDir, { recursive: true });
      let symlinkCreated = false;
      try {
        symlinkSync(remoteSingleFile, join(symlinkDir, 'escape.clap'));
        symlinkCreated = true;
      } catch {
        symlinkCreated = false;
      }
      if (symlinkCreated) {
        await expect(
          clientA.rest!.sync.pullFilesFromPeer(trustedConn.id, {
            remotePath: symlinkDir,
            localPath: join(sandbox, 'symlink-pull'),
          }),
        ).rejects.toThrow();
      }

      const validTar = gunzipSync(packTarGz(new Map([['placeholder.txt', Buffer.from('evil')]])));
      validTar.fill(0, 0, 100);
      Buffer.from('../escape.txt').copy(validTar, 0);
      validTar.fill(0x20, 148, 156);
      let checksum = 0;
      for (let i = 0; i < 512; i += 1) checksum += validTar[i]!;
      Buffer.from(`${checksum.toString(8).padStart(6, '0')}\0 `).copy(validTar, 148);
      expect(validTar.subarray(257, 263).toString('ascii')).toBe('ustar\0');
      expect(validTar.subarray(263, 265).toString('ascii')).toBe('00');
      const craftedTarGz = gzipSync(validTar);
      await expect(
        clientA.rest!.sync.importFiles({
          destinationPath: join(sandbox, 'crafted-dest'),
          kind: 'directory',
          archiveBase64: craftedTarGz.toString('base64'),
        }),
      ).rejects.toThrow(/Invalid portable archive/);
      expect(existsSync(join(sandbox, 'escape.txt'))).toBe(false);
    } finally {
      await clientA.close();
      await clientB.close();
    }
  }, 60_000);

  it('pairs ccp:<runtimeId> without a manual code and auto-reconnects with a fresh ccp ssh prepare after tunnel 255 exit', async () => {
    const sandbox = makeTempDir('kiki-ccp-tunnel-');
    const homeA = join(sandbox, 'home-a');
    const osHomeA = join(sandbox, 'os-home-a');
    const homeB = join(sandbox, 'home-b');
    const osHomeB = join(sandbox, 'os-home-b');
    const workA = join(sandbox, 'work-a');
    const workB = join(sandbox, 'work-b');
    mkdirSync(workA, { recursive: true });
    mkdirSync(workB, { recursive: true });

    const serverB = await bootServer(homeB, osHomeB);
    const clientB = createKlient({ endpoint: serverEndpoint(serverB), token: serverB.localOwnerToken });
    const preparedSessions: string[] = [];
    const openedTunnels: Array<{
      readonly sessionId: string;
      readonly localPort: number;
      readonly remoteTlsPort: number;
      readonly forceDrop255: () => Promise<void>;
    }> = [];
    const activeProxies = new Map<NetServer, Set<Socket>>();

    const runner: CcpTunnelRunner = {
      async prepare(runtimeId: string) {
        expect(runtimeId).toBe('rt-build-1');
        const sessionId = `ssh_session${preparedSessions.length + 1}`;
        preparedSessions.push(sessionId);
        return sessionId;
      },
      async exec(_sessionId: string, script: string) {
        if (script.includes('kiki pair')) {
          const trusted = script.includes('--trusted');
          const created = await clientB.rest!.connections.createPairCode({
            trustTier: trusted ? 'trusted_personal' : 'restricted_peer',
          });
          return JSON.stringify(created);
        }
        throw new Error(`Unexpected remote exec script: ${script}`);
      },
      async openTunnel(sessionId: string, localPort: number, remoteTlsPort: number): Promise<CcpTunnelProcess> {
        const controller = new AbortController();
        const sockets = new Set<Socket>();
        const proxy = createServer((inbound) => {
          if (controller.signal.aborted) {
            inbound.destroy();
            return;
          }
          const upstream = createConnection({ host: '127.0.0.1', port: remoteTlsPort });
          sockets.add(inbound);
          sockets.add(upstream);
          const cleanup = () => {
            sockets.delete(inbound);
            sockets.delete(upstream);
          };
          inbound.on('close', cleanup);
          upstream.on('close', cleanup);
          inbound.on('error', () => upstream.destroy());
          upstream.on('error', () => inbound.destroy());
          inbound.pipe(upstream);
          upstream.pipe(inbound);
        });
        proxy.listen(localPort, '127.0.0.1');
        await once(proxy, 'listening');
        activeProxies.set(proxy, sockets);

        const shutdown = async () => {
          if (!controller.signal.aborted) {
            controller.abort(new Error('ccp ssh connect exited with code 255'));
          }
          for (const socket of [...sockets]) socket.destroy();
          sockets.clear();
          if (activeProxies.delete(proxy)) {
            proxy.unref();
            await new Promise<void>((resolve) => {
              let settled = false;
              const done = () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve();
              };
              const timer = setTimeout(done, 250);
              proxy.close(done);
            });
          }
        };

        openedTunnels.push({
          sessionId,
          localPort,
          remoteTlsPort,
          forceDrop255: shutdown,
        });

        return {
          endpoint: `https://127.0.0.1:${localPort}`,
          signal: controller.signal,
          close: shutdown,
        };
      },
      async close() {
        for (const [proxy, sockets] of [...activeProxies.entries()]) {
          for (const socket of [...sockets]) socket.destroy();
          sockets.clear();
          activeProxies.delete(proxy);
          await new Promise<void>((resolve) => { proxy.close(() => { resolve(); }); });
        }
      },
    };

    const serverA = await bootServer(homeA, osHomeA, {
      ccpTunnelConnector: new CcpTunnelConnector(runner),
    });
    const clientA = createKlient({ endpoint: serverEndpoint(serverA), token: serverA.localOwnerToken });

    try {
      await clientA.global.sessions.create({ sessionId: 'local-main', workDir: workA });
      await clientB.global.sessions.create({ sessionId: 'colab-main', workDir: workB });
      await serverA.core.accessor.get(ISessionManager).close('local-main');
      await serverB.core.accessor.get(ISessionManager).close('colab-main');

      const paired = await clientA.rest!.connections.pair({
        endpoint: 'ccp:rt-build-1',
        includeGui: false,
        trusted: true,
        backgroundSummary: false,
      });
      expect(paired.transport).toMatchObject({ kind: 'ccp_tunnel', runtimeId: 'rt-build-1' });
      expect(paired.pinnedFingerprint).toBeDefined();
      expect(paired.purposes).toEqual(['bridge']);
      expect(preparedSessions).toEqual(['ssh_session1']);
      expect(openedTunnels).toHaveLength(1);

      const workspaceA = (await serverA.core.accessor.get(IWorkspaceService).list())[0]!;
      const threadsA = serverA.core.accessor.get(IThreadCommunicationService);
      const firstList = await threadsA.listThreads({
        caller: { workspaceId: workspaceA.id, sessionId: 'local-main' },
        connectionId: paired.id,
      });
      expect(firstList.threads.some((item) => item.ref.sessionId === 'colab-main')).toBe(true);

      await openedTunnels[0]!.forceDrop255();

      const secondList = await threadsA.listThreads({
        caller: { workspaceId: workspaceA.id, sessionId: 'local-main' },
        connectionId: paired.id,
      });
      expect(secondList.threads.some((item) => item.ref.sessionId === 'colab-main')).toBe(true);
      expect(preparedSessions).toEqual(['ssh_session1', 'ssh_session2']);
      expect(openedTunnels).toHaveLength(2);
      expect(openedTunnels[1]!.sessionId).toBe('ssh_session2');
    } finally {
      await clientA.close();
      await clientB.close();
    }
  }, 60_000);

  it('streams canonical sessions with execution-control.json and updates existing cold sessions on repeat pull', async () => {
    const sandbox = makeTempDir('kiki-stream-session-sync-');
    const homeA = join(sandbox, 'home-a');
    const osHomeA = join(sandbox, 'os-home-a');
    const homeB = join(sandbox, 'home-b');
    const osHomeB = join(sandbox, 'os-home-b');
    const workA = join(sandbox, 'work-a');
    const workB = join(sandbox, 'work-b');
    mkdirSync(workA, { recursive: true });
    mkdirSync(workB, { recursive: true });

    const serverA = await bootServer(homeA, osHomeA);
    const serverB = await bootServer(homeB, osHomeB);
    const clientA = createKlient({ endpoint: serverEndpoint(serverA), token: serverA.localOwnerToken });
    const clientB = createKlient({ endpoint: serverEndpoint(serverB), token: serverB.localOwnerToken });

    try {
      const code = await clientB.rest!.connections.createPairCode({ trustTier: 'trusted_personal' });
      const paired = await clientA.rest!.connections.pair({
        endpoint: code.loopbackEndpoint!,
        code: code.code,
        fingerprint: code.tlsFingerprint,
        includeGui: false,
        trusted: true,
        backgroundSummary: false,
      });

      await clientB.global.sessions.create({ sessionId: 'sess-repeatable', workDir: workB });
      await serverB.core.accessor.get(ISessionManager).close('sess-repeatable');
      const indexedB = await serverB.core.accessor.get(ISessionIndex).get('sess-repeatable');
      expect(indexedB).toBeDefined();

      const sessionDirB = join(homeB, 'sessions', indexedB!.workspaceId, 'sess-repeatable');
      const agentDirB = join(sessionDirB, 'agents', 'main');
      mkdirSync(agentDirB, { recursive: true });
      writeFileSync(join(sessionDirB, 'execution-control.json'), JSON.stringify({ state: 'paused', reason: 'sync-test' }));
      writeFileSync(join(agentDirB, 'wire.jsonl'), '{"type":"metadata","seq":1}\n');
      const statePathB = join(sessionDirB, 'state.json');
      const initialState = JSON.parse(readFileSync(statePathB, 'utf8')) as Record<string, unknown>;
      writeFileSync(statePathB, JSON.stringify({ ...initialState, updatedAt: 1_700_000_000_000 }));
      await serverB.core.accessor.get(ISessionIndex).reconcileNow?.();

      const firstPull = await clientA.rest!.sync.pullFromPeer(paired.id, {
        includeConfig: false,
        includeCredentials: false,
        includeMemories: false,
        includeSkills: false,
        sessions: { mode: 'ids', sessionIds: ['sess-repeatable'] },
        targetWorkDir: workA,
      });
      expect(firstPull).toMatchObject({ sessionsApplied: 1, sessionsSkipped: 0 });

      const indexedA = await serverA.core.accessor.get(ISessionIndex).get('sess-repeatable');
      expect(indexedA).toBeDefined();
      const sessionDirA = join(homeA, 'sessions', indexedA!.workspaceId, 'sess-repeatable');
      expect(JSON.parse(readFileSync(join(sessionDirA, 'execution-control.json'), 'utf8'))).toMatchObject({
        state: 'paused',
        reason: 'sync-test',
      });
      expect(readFileSync(join(sessionDirA, 'agents', 'main', 'wire.jsonl'), 'utf8')).toBe('{"type":"metadata","seq":1}\n');

      const noopPull = await clientA.rest!.sync.pullFromPeer(paired.id, {
        includeConfig: false,
        includeCredentials: false,
        includeMemories: false,
        includeSkills: false,
        sessions: { mode: 'ids', sessionIds: ['sess-repeatable'] },
        targetWorkDir: workA,
      });
      expect(noopPull.sessionsApplied).toBe(0);
      expect(noopPull.sessionsSkipped).toBe(1);

      writeFileSync(join(agentDirB, 'wire.jsonl'), '{"type":"metadata","seq":1}\n{"type":"turn.ended","seq":2}\n');
      writeFileSync(join(sessionDirB, 'execution-control.json'), JSON.stringify({ state: 'running', reason: 'resumed' }));
      writeFileSync(statePathB, JSON.stringify({ ...initialState, updatedAt: 1_700_000_060_000 }));
      await serverB.core.accessor.get(ISessionIndex).reconcileNow?.();

      const secondPull = await clientA.rest!.sync.pullFromPeer(paired.id, {
        includeConfig: false,
        includeCredentials: false,
        includeMemories: false,
        includeSkills: false,
        sessions: { mode: 'ids', sessionIds: ['sess-repeatable'] },
        targetWorkDir: workA,
      });
      expect(secondPull.sessionsApplied).toBe(1);
      expect(secondPull.sessionsSkipped).toBe(0);
      expect(readFileSync(join(sessionDirA, 'agents', 'main', 'wire.jsonl'), 'utf8')).toContain('"seq":2');
      expect(JSON.parse(readFileSync(join(sessionDirA, 'execution-control.json'), 'utf8'))).toMatchObject({
        state: 'running',
        reason: 'resumed',
      });
    } finally {
      await clientA.close();
      await clientB.close();
    }
  }, 60_000);

  it('handles SystemCcpTunnelRunner cancel and stream errors, dynamic warm-pool prepare keepalive, and RELEASED stop deterministically', async () => {
    const cancelHost: Pick<IHostProcessService, 'spawn'> = {
      spawn: async (): Promise<IHostProcess> => {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        let resolveWait!: (code: number) => void;
        const waitPromise = new Promise<number>((resolve) => { resolveWait = resolve; });
        const terminate = () => {
          stdout.destroy();
          stderr.destroy();
          resolveWait(143);
        };
        return {
          pid: 4242,
          stdin,
          stdout,
          stderr,
          wait: () => waitPromise,
          kill: async () => { terminate(); },
          dispose: () => { terminate(); },
        } as unknown as IHostProcess;
      },
    };
    const cancelRunner = new SystemCcpTunnelRunner(cancelHost);
    const abort = new AbortController();
    const preparePromise = cancelRunner.prepare('rt-cancel-1', abort.signal);
    queueMicrotask(() => abort.abort());
    await expect(preparePromise).rejects.toThrow(/ccp_operation_cancelled/);
    await cancelRunner.close();

    const errorHost: Pick<IHostProcessService, 'spawn'> = {
      spawn: async (): Promise<IHostProcess> => {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        let resolveWait!: (code: number) => void;
        const waitPromise = new Promise<number>((resolve) => { resolveWait = resolve; });
        setImmediate(() => {
          stdout.write('{"id":"ssh_partial"');
          stdout.destroy(new Error('pipe_broken'));
          stderr.end();
          resolveWait(0);
        });
        return {
          pid: 4243,
          stdin,
          stdout,
          stderr,
          wait: () => waitPromise,
          kill: async () => {},
          dispose: () => {},
        } as unknown as IHostProcess;
      },
    };
    const errorRunner = new SystemCcpTunnelRunner(errorHost);
    await expect(errorRunner.prepare('rt-stream-err', AbortSignal.timeout(5_000))).rejects.toThrow(/ccp_stream_error:pipe_broken/);
    await errorRunner.close();

    const scheduledIntervals: number[] = [];
    let activeTick: (() => void) | undefined;
    let activeHandle = 0;
    const scheduler: CcpKeepaliveScheduler = {
      setInterval(fn, intervalMs) {
        activeHandle += 1;
        scheduledIntervals.push(intervalMs);
        activeTick = fn;
        return activeHandle;
      },
      clearInterval(handle) {
        if (handle === activeHandle) {
          activeTick = undefined;
        }
      },
    };

    let inspectCalls = 0;
    let disableCalls = 0;
    let prepareCalls = 0;
    let currentRuntimeInfo: CcpRuntimeInfo = { state: 'RUNNING', idleTimeoutMinutes: 30 };
    const lifecycleRunner: CcpTunnelRunner = {
      async inspectRuntime() {
        inspectCalls += 1;
        return currentRuntimeInfo;
      },
      async disableIdleTimeout() {
        disableCalls += 1;
        return currentRuntimeInfo;
      },
      async prepare() {
        prepareCalls += 1;
        return `ssh_pool${prepareCalls}`;
      },
      async exec() {
        return '{}';
      },
      async openTunnel(_sessionId, localPort) {
        const ctrl = new AbortController();
        return {
          endpoint: `https://127.0.0.1:${localPort}`,
          signal: ctrl.signal,
          close: async () => { ctrl.abort(); },
        };
      },
      async close() {},
    };
    const warnings: string[] = [];
    const connector = new CcpTunnelConnector(lifecycleRunner, {
      scheduler,
      logger: { warn: (_obj, msg) => { warnings.push(msg); } },
    });
    const flushAsync = async () => {
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
    };
    try {
      const record = {
        id: 'conn-pool-1',
        target: { hostId: 'host-pool', homeId: 'home-pool', protocol: 1 as const },
        transport: { kind: 'ccp_tunnel' as const, runtimeId: 'ccp-pool-1', remoteTlsPort: 5443 },
      };
      const resolved = await connector.acquire(record, AbortSignal.timeout(5_000));
      expect(resolved.endpoint).toMatch(/^https:\/\/127\.0\.0\.1:\d+$/);
      expect(disableCalls).toBe(1);
      expect(prepareCalls).toBe(1);
      expect(scheduledIntervals).toEqual([900_000]);
      expect(activeTick).toBeDefined();

      currentRuntimeInfo = { state: 'RUNNING', idleTimeoutMinutes: 10 };
      activeTick!();
      await flushAsync();
      expect(inspectCalls).toBe(2);
      expect(prepareCalls).toBe(2);
      expect(scheduledIntervals).toEqual([900_000, 300_000]);

      currentRuntimeInfo = { state: 'RELEASED', idleTimeoutMinutes: 0 };
      activeTick!();
      await flushAsync();
      expect(activeTick).toBeUndefined();
      const preparesBeforeReleased = prepareCalls;
      await expect(connector.acquire(record, AbortSignal.timeout(5_000))).rejects.toThrow(/CCP runtime ccp-pool-1 is RELEASED/);
      await expect(connector.acquire(record, AbortSignal.timeout(5_000))).rejects.toThrow(/CCP runtime ccp-pool-1 is RELEASED/);
      expect(prepareCalls).toBe(preparesBeforeReleased);
      expect(warnings).toEqual([]);
    } finally {
      await connector.close();
    }
  }, 30_000);

  it('CCP-01: bounds prepare/readiness lifetime when tunnel process never listens, clears pending for fresh prepare, and keeps ready tunnel alive when a short waiter aborts', async () => {
    let prepareCalls = 0;
    let tunnelSpawnCalls = 0;
    let tunnelKillCalls = 0;
    let shouldListenNext = false;
    const fakeServers: NetServer[] = [];

    const fakeHost: Pick<IHostProcessService, 'spawn'> = {
      async spawn(_command: string, args: readonly string[]): Promise<IHostProcess> {
        const joined = args.join(' ');
        if (joined.includes('runtimes inspect')) {
          const stdout = new PassThrough();
          const stderr = new PassThrough();
          const stdin = new PassThrough();
          stdout.end(JSON.stringify({ state: 'RUNNING', idle_timeout_minutes: 0 }));
          stderr.end();
          return {
            stdin,
            stdout,
            stderr,
            wait: async () => 0,
            kill: async () => {},
            dispose: () => {},
          } as unknown as IHostProcess;
        }
        if (joined.includes('ssh prepare')) {
          prepareCalls += 1;
          const stdout = new PassThrough();
          const stderr = new PassThrough();
          const stdin = new PassThrough();
          stdout.end(JSON.stringify({ id: `ssh_session${prepareCalls}` }));
          stderr.end();
          return {
            stdin,
            stdout,
            stderr,
            wait: async () => 0,
            kill: async () => {},
            dispose: () => {},
          } as unknown as IHostProcess;
        }
        tunnelSpawnCalls += 1;
        const forwardArg = args.find((arg) => arg.startsWith('127.0.0.1:')) ?? '';
        const localPort = Number(forwardArg.split(':')[1]);
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        const stdin = new PassThrough();
        let resolveWait!: (code: number) => void;
        const waitPromise = new Promise<number>((resolve) => { resolveWait = resolve; });
        let killed = false;
        let listener: NetServer | undefined;
        if (shouldListenNext && Number.isInteger(localPort) && localPort > 0) {
          listener = createServer((sock) => { sock.end(); });
          fakeServers.push(listener);
          listener.listen(localPort, '127.0.0.1');
          await once(listener, 'listening');
        }
        return {
          stdin,
          stdout,
          stderr,
          wait: () => waitPromise,
          kill: async () => {
            if (!killed) {
              killed = true;
              tunnelKillCalls += 1;
              if (listener !== undefined) {
                listener.close();
              }
              stdout.end();
              stderr.end();
              resolveWait(143);
            }
          },
          dispose: () => {},
        } as unknown as IHostProcess;
      },
    };

    const runner = new SystemCcpTunnelRunner(fakeHost, { readinessTimeoutMs: 160 });
    const connector = new CcpTunnelConnector(runner, { openTimeoutMs: 300 });
    const record = {
      id: 'ccp-hung-1',
      target: { homeId: 'home-ccp', hostId: 'host-ccp', protocol: 1 as const },
      pinnedFingerprint: 'a'.repeat(64),
      transport: { kind: 'ccp_tunnel' as const, runtimeId: 'rt-hung-1', remoteTlsPort: 9443 },
    };

    try {
      await expect(connector.acquire(record, AbortSignal.timeout(60))).rejects.toThrow();
      expect(prepareCalls).toBe(1);
      expect(tunnelSpawnCalls).toBe(1);

      await new Promise((r) => setTimeout(r, 220));
      expect(tunnelKillCalls).toBe(1);

      shouldListenNext = true;
      const shortWaiter1 = new AbortController();
      const firstReady = await connector.acquire(record, shortWaiter1.signal);
      expect(prepareCalls).toBe(2);
      expect(tunnelSpawnCalls).toBe(2);
      expect(firstReady.endpoint).toMatch(/^https:\/\/127\.0\.0\.1:\d+$/);

      shortWaiter1.abort(new Error('short_waiter_done'));
      await new Promise((r) => setTimeout(r, 380));
      expect(tunnelKillCalls).toBe(1);

      const secondReady = await connector.acquire(record, AbortSignal.timeout(1_000));
      expect(secondReady.endpoint).toBe(firstReady.endpoint);
      expect(prepareCalls).toBe(2);
      expect(tunnelSpawnCalls).toBe(2);
    } finally {
      await connector.close();
      for (const srv of fakeServers) {
        if (srv.listening) srv.close();
      }
    }
  }, 15_000);
});
