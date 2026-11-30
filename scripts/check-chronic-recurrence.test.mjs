import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  countDistinctHumanRecurrences,
  evaluateChronicRecurrenceGate,
  extractCommitShaFromBuildId,
  runSelfTest,
  verifyLiveDaemonSha,
} from './check-chronic-recurrence.mjs';

const SCRIPT_PATH = path.resolve(import.meta.dirname, 'check-chronic-recurrence.mjs');

function startRuntimeSwitchServer(responder) {
  return new Promise((resolvePromise) => {
    const server = createServer((req, res) => {
      if (req.url === '/api/runtime-switch') {
        const out = responder(req);
        res.writeHead(out.status ?? 200, { 'Content-Type': 'application/json', Connection: 'close' });
        res.end(JSON.stringify(out.body));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ code: 404 }));
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolvePromise({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

describe('check-chronic-recurrence.mjs (RSI-9 live SHA verifier & 3-strike gate)', () => {
  it('verifies live /api/runtime-switch buildId & pid against worktree HEAD and returns CANDIDATE_READY_NOT_LIVE on mismatch/missing/unreachable', async () => {
    const headSha = 'b766c6be791234567890abcdef1234567890abcd';
    let currentWriter = {
      serverId: 'srv-1',
      homeId: 'home-main',
      pid: process.pid,
      generation: 1,
      ownerId: 'srv-1',
      startedAt: Date.now(),
      host: '127.0.0.1',
      port: 0,
      serverVersion: '0.7.0',
      buildId: '0.7.0+b766c6be79',
      buildChannel: 'stable',
      phase: 'ready',
      updatedAt: Date.now(),
      warnings: [],
    };
    const srv = await startRuntimeSwitchServer(() => ({
      status: 200,
      body: { code: 0, msg: 'ok', data: { writer: currentWriter, admission: { pending: [] }, workPending: [] } },
    }));

    try {
      assert.equal(extractCommitShaFromBuildId('0.7.0+b766c6be79'), 'b766c6be79');
      assert.equal(extractCommitShaFromBuildId(headSha), headSha);
      assert.equal(extractCommitShaFromBuildId('20261201'), null);

      const liveOk = await verifyLiveDaemonSha({ headSha, runtimeUrl: srv.url });
      assert.equal(liveOk.ok, true);
      assert.equal(liveOk.status, 'LIVE_VERIFIED');
      assert.equal(liveOk.running_sha, 'b766c6be79');
      assert.equal(liveOk.pid, process.pid);

      // Mismatched SHA -> CANDIDATE_READY_NOT_LIVE
      currentWriter = { ...currentWriter, buildId: '0.7.0+deadbeef99' };
      const mismatch = await verifyLiveDaemonSha({ headSha, runtimeUrl: srv.url });
      assert.equal(mismatch.ok, false);
      assert.equal(mismatch.status, 'CANDIDATE_READY_NOT_LIVE');
      assert.equal(mismatch.reason, 'sha_mismatch');

      // CLI without --require-live exits 0 with CANDIDATE_READY_NOT_LIVE; WITH --require-live exits 1!
      const nonBlocking = JSON.parse(
        execFileSync(process.execPath, [SCRIPT_PATH, '--head-sha', headSha, '--runtime-url', srv.url, '--json'], { encoding: 'utf8' }),
      );
      assert.equal(nonBlocking.ok, true);
      assert.equal(nonBlocking.live_check.status, 'CANDIDATE_READY_NOT_LIVE');

      let requireLiveExit = 0;
      try {
        execFileSync(
          process.execPath,
          [SCRIPT_PATH, '--head-sha', headSha, '--runtime-url', srv.url, '--require-live', '--json'],
          { encoding: 'utf8', stdio: 'pipe' },
        );
      } catch (error) {
        requireLiveExit = error.status ?? 1;
      }
      assert.notEqual(requireLiveExit, 0, '--require-live must exit non-zero when live SHA != HEAD');

      // Missing buildId -> CANDIDATE_READY_NOT_LIVE
      currentWriter = { ...currentWriter, buildId: undefined };
      const missingSha = await verifyLiveDaemonSha({ headSha, runtimeUrl: srv.url });
      assert.equal(missingSha.status, 'CANDIDATE_READY_NOT_LIVE');
      assert.equal(missingSha.reason, 'missing_running_sha');
    } finally {
      await srv.close();
    }

    // Unreachable runtime -> CANDIDATE_READY_NOT_LIVE
    const unreachable = await verifyLiveDaemonSha({ headSha, runtimeUrl: 'http://127.0.0.1:9', timeoutMs: 250 });
    assert.equal(unreachable.ok, false);
    assert.equal(unreachable.status, 'CANDIDATE_READY_NOT_LIVE');
    assert.equal(unreachable.reason, 'runtime_unreachable');
  });

  it('enforces 3-strike architectural escalation gate on kiki_chronic_ledger schema and rejects local-patch closures', () => {
    const ledger = {
      kiki_clean_sessions_scanned: 113,
      chronic_diseases: [
        {
          disease_id: 'KIKI-C1',
          name: 'Host Crash',
          recurrence_waves_caught_by_human: 3,
          waves: [
            { session_id: 's1', turn_id: 1, ms: 1000 },
            { session_id: 's2', turn_id: 2, ms: 2000 },
            { session_id: 's3', turn_id: 3, ms: 3000 },
          ],
        },
        {
          disease_id: 'KIKI-C-DUP',
          name: 'Two distinct waves with duplicate mention',
          recurrence_waves_caught_by_human: 4,
          waves: [
            { session_id: 's1', turn_id: 1, ms: 1000 },
            { session_id: 's1', turn_id: 1, ms: 1000 },
            { session_id: 's2', turn_id: 2, ms: 2000 },
          ],
        },
      ],
    };

    // Duplicate mentions are deduplicated: 2 distinct waves < 3 -> local patch allowed
    assert.equal(countDistinctHumanRecurrences(ledger.chronic_diseases[1]), 2);
    const belowStrike = evaluateChronicRecurrenceGate({ ledger, clusterId: 'KIKI-C-DUP' });
    assert.equal(belowStrike.ok, true);
    assert.equal(belowStrike.status, 'ALLOW_LOCAL_PATCH');

    // >= 3 distinct recurrences with NO disposition -> REJECTED
    const missingDisp = evaluateChronicRecurrenceGate({ ledger, clusterId: 'KIKI-C1' });
    assert.equal(missingDisp.ok, false);
    assert.equal(missingDisp.status, 'ARCHITECTURAL_ESCALATION_REQUIRED');
    assert.equal(missingDisp.violations[0].code, 'MISSING_ARCHITECTURAL_DISPOSITION');

    // >= 3 distinct recurrences with local_patch -> REJECTED
    const localPatch = evaluateChronicRecurrenceGate({
      ledger,
      clusterId: 'KIKI-C1',
      disposition: {
        kind: 'local_patch',
        target_module: 'packages/kap-server/src/start.ts',
        regression_test_path: 'packages/kap-server/test/start.test.ts',
      },
    });
    assert.equal(localPatch.ok, false);
    assert.equal(localPatch.violations[0].code, 'LOCAL_PATCH_REJECTED_AT_3_STRIKES');

    // Missing regression_test_path -> REJECTED
    const missingTest = evaluateChronicRecurrenceGate({
      ledger,
      clusterId: 'KIKI-C1',
      disposition: {
        kind: 'worker_offload',
        target_module: 'packages/agent-core-v2/src/app/cpuWorker/tasks.ts',
      },
    });
    assert.equal(missingTest.ok, false);
    assert.ok(missingTest.violations.some((v) => v.code === 'MISSING_REGRESSION_TEST_PATH'));

    // Valid architectural dispositions -> ACCEPTED
    for (const kind of ['base_replacement', 'state_machine_consolidation', 'worker_offload']) {
      const accepted = evaluateChronicRecurrenceGate({
        ledger,
        clusterId: 'KIKI-C1',
        disposition: {
          kind,
          target_module: 'packages/agent-core-v2/src/features/externalHooks/agent/agentExternalHooksService.ts',
          regression_test_path: 'packages/agent-core-v2/test/features/externalHooks/integration.test.ts',
        },
        verifyPaths: true,
      });
      assert.equal(accepted.ok, true, `expected ${kind} to pass`);
      assert.equal(accepted.status, 'ARCHITECTURAL_DISPOSITION_ACCEPTED');
      assert.equal(accepted.architectural_disposition.kind, kind);
    }

    // CLI execution with ledger file & --selftest
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kiki-chronic-cli-'));
    try {
      const ledgerFile = path.join(tmp, 'ledger.json');
      fs.writeFileSync(ledgerFile, JSON.stringify(ledger), 'utf8');
      let rejectedExit = 0;
      try {
        execFileSync(
          process.execPath,
          [SCRIPT_PATH, '--runtime-json', JSON.stringify({ writer: { pid: 1, buildId: 'abc1234' } }), '--head-sha', 'abc1234', '--ledger', ledgerFile, '--cluster', 'KIKI-C1', '--json'],
          { encoding: 'utf8', stdio: 'pipe' },
        );
      } catch (error) {
        rejectedExit = error.status ?? 1;
      }
      assert.notEqual(rejectedExit, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('passes built-in --selftest', async () => {
    const res = await runSelfTest();
    assert.equal(res.ok, true);
    const cliOut = execFileSync(process.execPath, [SCRIPT_PATH, '--selftest'], { encoding: 'utf8' });
    assert.equal(JSON.parse(cliOut).ok, true);
  });
});
