import { Command } from 'commander';
import { describe, expect, it, vi } from 'vitest';
import type { MemoryGardenerProposeResponse, MemoryGardenerScanResponse } from '@kiki/protocol';
import { registerMemoryCommand } from '../../src/kiki/memory';

const sampleScan: MemoryGardenerScanResponse = {
  generation: 'g1',
  scanned_at: '2026-12-03T10:00:00.000Z',
  host_id: 'host-cli-test',
  scopes: [
    { scope: { kind: 'global' }, active_count: 3, soft_cap: 30, over_soft_cap: false, frozen_count: 1 },
  ],
  findings: [
    {
      id: 'f_expired',
      kind: 'expired_until',
      severity: 'high',
      scope: { kind: 'global' },
      target_id: 'm_agent_expired',
      target_title: 'Temporary sprint flag',
      target_revision: 'mem2:rev1',
      related_ids: [],
      summary: 'Expired entry is still active.',
      evidence: [{ kind: 'timestamp', summary: 'Expired', locator: '2020-01-01T00:00:00Z' }],
      evidence_hash: 'hash_exp',
      frozen: false,
      suggested_proposal: { action: 'prune', reason: 'Validity deadline has passed.' },
    },
    {
      id: 'f_frozen',
      kind: 'expired_until',
      severity: 'high',
      scope: { kind: 'global' },
      target_id: 'm_user_frozen',
      target_title: 'Pinned user rule',
      target_revision: 'mem2:rev2',
      related_ids: [],
      summary: 'Expired entry is still active.',
      evidence: [{ kind: 'timestamp', summary: 'Expired', locator: '2020-01-01T00:00:00Z' }],
      evidence_hash: 'hash_frozen',
      frozen: true,
      frozen_reason: 'pinned',
    },
  ],
  unverified_refs: [{ scope: { kind: 'global' }, entry_id: 'm_agent_expired', ref: 'https://example.test', reason: 'url_not_probed' }],
  summary: { total_active: 3, total_findings: 2, proposable_findings: 1, by_kind: { expired_until: 2 } },
};

const samplePropose: MemoryGardenerProposeResponse = {
  submitted_at: '2026-12-03T10:00:01.000Z',
  proposed: 1,
  skipped: 0,
  rejected: 0,
  results: [
    {
      finding_id: 'f_expired',
      action: 'prune',
      scope: { kind: 'global' },
      target_id: 'm_agent_expired',
      status: 'proposed',
      proposal_id: 'm_pending_1',
      proposal_revision: 'mem2:rev3',
      operation_id: 'op-1',
    },
  ],
};

function setupCli() {
  const gardenerScan = vi.fn(async () => sampleScan);
  const gardenerPropose = vi.fn(async () => samplePropose);
  const close = vi.fn(async () => {});
  const ensureServer = vi.fn(async () => ({ url: 'http://127.0.0.1:4199', token: 'cli-token', started: false, pid: 1234 }));
  const createKlient = vi.fn(() => ({
    rest: { memory: { gardenerScan, gardenerPropose } },
    close,
  }) as never);
  const chunks: string[] = [];
  const program = new Command();
  registerMemoryCommand(program, {
    ensureServer: ensureServer as never,
    createKlient,
    stdout: { write: (chunk: string) => { chunks.push(chunk); } },
  });
  return { program, gardenerScan, gardenerPropose, close, ensureServer, createKlient, chunks };
}

describe('kiki memory audit CLI', () => {
  it('runs a read-only audit report by default without submitting proposals', async () => {
    const cli = setupCli();
    await cli.program.parseAsync(['node', 'kiki', 'memory', 'audit', '--workspace', 'wd_demo_0123456789ab', '--home', '/tmp/kiki-home']);
    expect(cli.ensureServer).toHaveBeenCalledWith({ homeDir: expect.stringContaining('kiki-home') });
    expect(cli.createKlient).toHaveBeenCalledWith({ endpoint: 'http://127.0.0.1:4199', token: 'cli-token' });
    expect(cli.gardenerScan).toHaveBeenCalledWith({ workspace_id: 'wd_demo_0123456789ab', persona_id: undefined });
    expect(cli.gardenerPropose).not.toHaveBeenCalled();
    expect(cli.close).toHaveBeenCalledOnce();
    const out = cli.chunks.join('');
    expect(out).toContain('Memory audit complete (3 active, 2 findings, 1 proposable)');
    expect(out).toContain('[expired_until] m_agent_expired');
    expect(out).toContain('[frozen:pinned]');
    expect(out).toContain('Unverified refs skipped: 1');
  });

  it('emits structured JSON with --json and stages only non-frozen suggested proposals with --propose', async () => {
    const cli = setupCli();
    await cli.program.parseAsync(['node', 'kiki', 'memory', 'audit', '--propose', '--json']);
    expect(cli.gardenerPropose).toHaveBeenCalledWith({
      proposals: [
        expect.objectContaining({
          finding_id: 'f_expired',
          action: 'prune',
          target_id: 'm_agent_expired',
          expected_revision: 'mem2:rev1',
          evidence_hash: 'hash_exp',
        }),
      ],
    });
    const parsed = JSON.parse(cli.chunks.join('')) as { scan: MemoryGardenerScanResponse; proposal: MemoryGardenerProposeResponse };
    expect(parsed.scan.summary.total_findings).toBe(2);
    expect(parsed.proposal.proposed).toBe(1);
    expect(cli.close).toHaveBeenCalledOnce();
  });
});
