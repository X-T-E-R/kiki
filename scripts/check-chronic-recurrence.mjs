#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

const DEFAULT_ROOT = path.resolve(import.meta.dirname, '..');

export const CHRONIC_STRIKE_THRESHOLD = 3;

export const ALLOWED_ARCHITECTURAL_DISPOSITIONS = Object.freeze([
  'base_replacement',
  'state_machine_consolidation',
  'worker_offload',
]);

const PLACEHOLDER_RE = /^(?:tbd|todo|none|n\/a|placeholder|fixme|local_patch|\.+)$/iu;
const HEX_SHA_RE = /^[0-9a-f]{7,40}$/iu;
const EMBEDDED_SHA_RE = /(?:^|[+._:@/-])([0-9a-f]{7,40})(?:$|[+._:@/-])/giu;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function isLoopbackUrl(raw) {
  try {
    const u = new URL(String(raw || '').trim());
    return (u.protocol === 'http:' || u.protocol === 'https:') && LOOPBACK_HOSTS.has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function extractCommitShaFromBuildId(rawValue) {
  const text = String(rawValue ?? '').trim();
  if (!text) return null;
  if (HEX_SHA_RE.test(text) && !/^\d{8}$/u.test(text)) return text.toLowerCase();
  const candidates = [];
  EMBEDDED_SHA_RE.lastIndex = 0;
  let match;
  while ((match = EMBEDDED_SHA_RE.exec(text)) !== null) {
    const token = match[1];
    if (token && !/^\d{8}$/u.test(token)) {
      candidates.push(token.toLowerCase());
    }
  }
  candidates.sort((a, b) => b.length - a.length);
  return candidates[0] ?? null;
}

export function commitShasMatch(runningSha, headSha) {
  const a = String(runningSha ?? '').trim().toLowerCase();
  const b = String(headSha ?? '').trim().toLowerCase();
  if (!HEX_SHA_RE.test(a) || !HEX_SHA_RE.test(b)) return false;
  return a.startsWith(b) || b.startsWith(a);
}

export function resolveGitHeadSha(repoRoot = DEFAULT_ROOT) {
  const res = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' });
  if (res.status !== 0) return null;
  const sha = (res.stdout ?? '').trim();
  return HEX_SHA_RE.test(sha) ? sha : null;
}

function readLocalAuthToken(kikiHome) {
  for (const name of ['server.local-owner', 'server.token']) {
    const p = path.join(kikiHome, name);
    if (!fs.existsSync(p)) continue;
    const tok = fs.readFileSync(p, 'utf8').trim();
    if (tok) return tok;
  }
  return null;
}

export function discoverLocalRuntime({ kikiHome = path.join(os.homedir(), '.kiki'), env = process.env } = {}) {
  const explicit = String(env?.KIKI_SERVER_URL ?? '').trim().replace(/\/+$/u, '');
  if (explicit) {
    const explicitToken = String(env?.KIKI_SERVER_TOKEN ?? '').trim() || null;
    return {
      url: explicit,
      token: explicitToken || (isLoopbackUrl(explicit) ? readLocalAuthToken(kikiHome) : null),
    };
  }
  const instancesDir = path.join(kikiHome, 'server', 'instances');
  if (!fs.existsSync(instancesDir)) return null;
  const candidates = [];
  for (const name of fs.readdirSync(instancesDir)) {
    if (!name.endsWith('.json') || name.includes('.tmp.')) continue;
    try {
      const info = JSON.parse(fs.readFileSync(path.join(instancesDir, name), 'utf8'));
      const port = Number(info?.port);
      const host = String(info?.host || '127.0.0.1').trim();
      if (!Number.isInteger(port) || port <= 0 || port > 65535) continue;
      const url = `http://${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${port}`;
      if (!isLoopbackUrl(url) || (info?.pid && !isPidAlive(info.pid))) continue;
      candidates.push({ url, rank: Number(info?.heartbeat_at || info?.started_at || 0) });
    } catch {}
  }
  candidates.sort((a, b) => b.rank - a.rank);
  return candidates[0] ? { url: candidates[0].url, token: readLocalAuthToken(kikiHome) } : null;
}

function parseJsonOrFile(rawOrObj) {
  if (rawOrObj === null || rawOrObj === undefined) return null;
  if (typeof rawOrObj === 'object') return rawOrObj;
  const text = String(rawOrObj).trim();
  if (!text) return null;
  if (text.startsWith('{') || text.startsWith('[')) {
    return JSON.parse(text);
  }
  const resolved = path.resolve(text);
  if (fs.existsSync(resolved)) {
    return JSON.parse(fs.readFileSync(resolved, 'utf8'));
  }
  return JSON.parse(text);
}

function unwrapRuntimeWriter(payload) {
  if (!payload || typeof payload !== 'object') return null;
  if (payload.data && typeof payload.data === 'object' && payload.data.writer && typeof payload.data.writer === 'object') {
    return payload.data.writer;
  }
  if (payload.writer && typeof payload.writer === 'object') {
    return payload.writer;
  }
  if (typeof payload.pid === 'number' || typeof payload.buildId === 'string' || typeof payload.serverId === 'string') {
    return payload;
  }
  return null;
}

export async function verifyLiveDaemonSha({
  repoRoot = DEFAULT_ROOT,
  headSha = undefined,
  runtimeUrl = undefined,
  runtimeJson = undefined,
  token = undefined,
  kikiHome = path.join(os.homedir(), '.kiki'),
  env = process.env,
  fetchImpl = globalThis.fetch,
  timeoutMs = 3000,
} = {}) {
  const resolvedHeadSha = headSha ?? resolveGitHeadSha(repoRoot);
  if (!resolvedHeadSha) {
    return {
      ok: false,
      live: false,
      status: 'CANDIDATE_READY_NOT_LIVE',
      reason: 'git_head_unavailable',
      head_sha: null,
      running_sha: null,
      pid: null,
      server_id: null,
      home_id: null,
      build_id: null,
      server_version: null,
    };
  }

  let payload = null;
  let queriedUrl = null;
  if (runtimeJson !== undefined && runtimeJson !== null) {
    try {
      payload = parseJsonOrFile(runtimeJson);
    } catch (error) {
      return {
        ok: false,
        live: false,
        status: 'CANDIDATE_READY_NOT_LIVE',
        reason: 'invalid_runtime_json',
        detail: error instanceof Error ? error.message : String(error),
        head_sha: resolvedHeadSha,
        running_sha: null,
        pid: null,
        server_id: null,
        home_id: null,
        build_id: null,
        server_version: null,
      };
    }
  } else {
    const target = runtimeUrl
      ? { url: String(runtimeUrl).trim().replace(/\/+$/u, ''), token: token ?? null }
      : discoverLocalRuntime({ kikiHome, env });
    if (!target) {
      return {
        ok: false,
        live: false,
        status: 'CANDIDATE_READY_NOT_LIVE',
        reason: 'runtime_unreachable',
        detail: 'No running Kiki daemon discovered and no --runtime-url supplied.',
        head_sha: resolvedHeadSha,
        running_sha: null,
        pid: null,
        server_id: null,
        home_id: null,
        build_id: null,
        server_version: null,
      };
    }
    queriedUrl = target.url.endsWith('/api/runtime-switch') ? target.url : `${target.url}/api/runtime-switch`;
    try {
      const headers = { Accept: 'application/json' };
      const authToken = token ?? target.token;
      if (authToken) headers.Authorization = `Bearer ${authToken}`;
      const res = await fetchImpl(queriedUrl, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        return {
          ok: false,
          live: false,
          status: 'CANDIDATE_READY_NOT_LIVE',
          reason: 'runtime_unreachable',
          detail: `GET ${queriedUrl} returned HTTP ${res.status}`,
          runtime_url: queriedUrl,
          head_sha: resolvedHeadSha,
          running_sha: null,
          pid: null,
          server_id: null,
          home_id: null,
          build_id: null,
          server_version: null,
        };
      }
      payload = await res.json();
    } catch (error) {
      return {
        ok: false,
        live: false,
        status: 'CANDIDATE_READY_NOT_LIVE',
        reason: 'runtime_unreachable',
        detail: error instanceof Error ? error.message : String(error),
        runtime_url: queriedUrl,
        head_sha: resolvedHeadSha,
        running_sha: null,
        pid: null,
        server_id: null,
        home_id: null,
        build_id: null,
        server_version: null,
      };
    }
  }

  const writer = unwrapRuntimeWriter(payload);
  if (!writer) {
    return {
      ok: false,
      live: false,
      status: 'CANDIDATE_READY_NOT_LIVE',
      reason: 'invalid_runtime_payload',
      runtime_url: queriedUrl,
      head_sha: resolvedHeadSha,
      running_sha: null,
      pid: null,
      server_id: null,
      home_id: null,
      build_id: null,
      server_version: null,
    };
  }

  const pid = Number.isInteger(writer.pid) && writer.pid > 0 ? writer.pid : null;
  const rawBuildId = writer.running_sha ?? writer.commitSha ?? writer.buildId ?? null;
  const runningSha = extractCommitShaFromBuildId(rawBuildId);
  const baseOut = {
    runtime_url: queriedUrl,
    head_sha: resolvedHeadSha,
    running_sha: runningSha,
    pid,
    server_id: writer.serverId ?? null,
    home_id: writer.homeId ?? null,
    build_id: writer.buildId ?? null,
    build_channel: writer.buildChannel ?? null,
    server_version: writer.serverVersion ?? null,
    phase: writer.phase ?? null,
  };

  if (!pid) {
    return { ok: false, live: false, status: 'CANDIDATE_READY_NOT_LIVE', reason: 'missing_pid', ...baseOut };
  }
  if (!runningSha) {
    return { ok: false, live: false, status: 'CANDIDATE_READY_NOT_LIVE', reason: 'missing_running_sha', ...baseOut };
  }
  if (!commitShasMatch(runningSha, resolvedHeadSha)) {
    return {
      ok: false,
      live: false,
      status: 'CANDIDATE_READY_NOT_LIVE',
      reason: 'sha_mismatch',
      detail: `Live daemon running_sha (${runningSha}) != worktree HEAD (${resolvedHeadSha}).`,
      ...baseOut,
    };
  }

  return {
    ok: true,
    live: true,
    status: 'LIVE_VERIFIED',
    reason: null,
    ...baseOut,
  };
}

export function countDistinctHumanRecurrences(cluster) {
  if (!cluster || typeof cluster !== 'object') return 0;
  if (Array.isArray(cluster.waves) && cluster.waves.length > 0) {
    const seen = new Set();
    for (const wave of cluster.waves) {
      if (!wave || typeof wave !== 'object') continue;
      const key = wave.ms !== undefined && wave.ms !== null
        ? `${wave.session_id ?? ''}|ms:${wave.ms}`
        : `${wave.session_id ?? ''}|t:${wave.turn_id ?? ''}|${wave.time_bjt ?? ''}|${String(wave.user_excerpt ?? '').slice(0, 80)}`;
      seen.add(key);
    }
    return seen.size;
  }
  const reported = Number(cluster.recurrence_waves_caught_by_human ?? cluster.recurrence_count ?? 0);
  return Number.isFinite(reported) && reported > 0 ? Math.floor(reported) : 0;
}

function isConcretePath(value) {
  const s = String(value ?? '').trim();
  if (s.length < 3 || PLACEHOLDER_RE.test(s)) return false;
  return /[/.\\]/u.test(s);
}

export function validateArchitecturalDisposition(disposition, { repoRoot = DEFAULT_ROOT, verifyPaths = false } = {}) {
  const violations = [];
  if (!disposition || typeof disposition !== 'object' || Array.isArray(disposition)) {
    return {
      ok: false,
      normalized: null,
      violations: [
        {
          code: 'MISSING_ARCHITECTURAL_DISPOSITION',
          message: `3-strike chronic recurrence requires architectural_disposition (${ALLOWED_ARCHITECTURAL_DISPOSITIONS.join(' | ')}) with target_module and regression_test_path; local-patch-only closures are rejected.`,
        },
      ],
    };
  }

  const rawKind = String(disposition.kind ?? disposition.strategy ?? disposition.type ?? '').trim();
  if (!ALLOWED_ARCHITECTURAL_DISPOSITIONS.includes(rawKind)) {
    const isLocalPatch = /local.?patch|try.?catch|workaround|retry.?tweak|hotfix/iu.test(rawKind);
    violations.push({
      code: isLocalPatch ? 'LOCAL_PATCH_REJECTED_AT_3_STRIKES' : 'INVALID_ARCHITECTURAL_DISPOSITION_KIND',
      message: `architectural_disposition.kind "${rawKind || '(empty)'}" is not permitted at >= ${CHRONIC_STRIKE_THRESHOLD} recurrences; required one of: ${ALLOWED_ARCHITECTURAL_DISPOSITIONS.join(', ')}.`,
    });
  }

  const targetModule = String(disposition.target_module ?? disposition.targetModule ?? '').trim();
  if (!isConcretePath(targetModule)) {
    violations.push({
      code: 'MISSING_TARGET_MODULE',
      message: 'architectural_disposition.target_module must name a concrete repository module path.',
    });
  } else if (verifyPaths && !fs.existsSync(path.resolve(repoRoot, targetModule))) {
    violations.push({
      code: 'TARGET_MODULE_NOT_FOUND',
      message: `architectural_disposition.target_module "${targetModule}" does not exist under ${repoRoot}.`,
    });
  }

  const regressionTestPath = String(disposition.regression_test_path ?? disposition.regressionTestPath ?? '').trim();
  if (!isConcretePath(regressionTestPath)) {
    violations.push({
      code: 'MISSING_REGRESSION_TEST_PATH',
      message: 'architectural_disposition.regression_test_path must name a concrete regression test path.',
    });
  } else if (verifyPaths && !fs.existsSync(path.resolve(repoRoot, regressionTestPath))) {
    violations.push({
      code: 'REGRESSION_TEST_NOT_FOUND',
      message: `architectural_disposition.regression_test_path "${regressionTestPath}" does not exist under ${repoRoot}.`,
    });
  }

  return {
    ok: violations.length === 0,
    normalized: violations.length === 0
      ? {
          kind: rawKind,
          target_module: targetModule,
          regression_test_path: regressionTestPath,
          ...(disposition.rationale ? { rationale: String(disposition.rationale).trim() } : {}),
        }
      : null,
    violations,
  };
}

export function evaluateChronicRecurrenceGate({
  ledger = undefined,
  ledgerPath = undefined,
  clusterId = undefined,
  disposition = undefined,
  repoRoot = DEFAULT_ROOT,
  verifyPaths = false,
} = {}) {
  const parsedLedger = ledger ?? parseJsonOrFile(ledgerPath);
  if (!parsedLedger || typeof parsedLedger !== 'object') {
    return {
      ok: false,
      status: 'LEDGER_UNAVAILABLE',
      reason: 'No valid chronic recurrence ledger provided.',
      violations: [{ code: 'LEDGER_UNAVAILABLE', message: 'Ledger could not be read or parsed.' }],
    };
  }

  const rawClusters = Array.isArray(parsedLedger.chronic_diseases)
    ? parsedLedger.chronic_diseases
    : Array.isArray(parsedLedger.clusters)
      ? parsedLedger.clusters
      : Array.isArray(parsedLedger)
        ? parsedLedger
        : [];

  if (!clusterId) {
    const summary = rawClusters.map((c) => {
      const id = c.disease_id ?? c.cluster_id ?? c.id ?? 'unknown';
      const count = countDistinctHumanRecurrences(c);
      const needsEscalation = count >= CHRONIC_STRIKE_THRESHOLD;
      const disp = c.architectural_disposition
        ? validateArchitecturalDisposition(c.architectural_disposition, { repoRoot, verifyPaths })
        : null;
      return {
        cluster_id: id,
        name: c.name ?? null,
        distinct_recurrences: count,
        escalation_required: needsEscalation,
        disposition_valid: disp ? disp.ok : false,
      };
    });
    return {
      ok: true,
      status: 'LEDGER_INVENTORY',
      strike_threshold: CHRONIC_STRIKE_THRESHOLD,
      clusters: summary,
    };
  }

  const target = rawClusters.find((c) => (c.disease_id ?? c.cluster_id ?? c.id) === clusterId);
  if (!target) {
    return {
      ok: false,
      status: 'CLUSTER_NOT_FOUND',
      cluster_id: String(clusterId),
      violations: [{ code: 'CLUSTER_NOT_FOUND', message: `Cluster "${String(clusterId)}" not found in ledger.` }],
    };
  }

  const distinctRecurrences = countDistinctHumanRecurrences(target);
  if (distinctRecurrences < CHRONIC_STRIKE_THRESHOLD) {
    return {
      ok: true,
      status: 'ALLOW_LOCAL_PATCH',
      cluster_id: clusterId,
      cluster_name: target.name ?? null,
      distinct_recurrences: distinctRecurrences,
      strike_threshold: CHRONIC_STRIKE_THRESHOLD,
      escalation_required: false,
      violations: [],
    };
  }

  const parsedDisposition = disposition !== undefined ? parseJsonOrFile(disposition) : target.architectural_disposition;
  const check = validateArchitecturalDisposition(parsedDisposition, { repoRoot, verifyPaths });
  if (!check.ok) {
    return {
      ok: false,
      status: 'ARCHITECTURAL_ESCALATION_REQUIRED',
      cluster_id: clusterId,
      cluster_name: target.name ?? null,
      distinct_recurrences: distinctRecurrences,
      strike_threshold: CHRONIC_STRIKE_THRESHOLD,
      escalation_required: true,
      violations: check.violations,
    };
  }

  return {
    ok: true,
    status: 'ARCHITECTURAL_DISPOSITION_ACCEPTED',
    cluster_id: clusterId,
    cluster_name: target.name ?? null,
    distinct_recurrences: distinctRecurrences,
    strike_threshold: CHRONIC_STRIKE_THRESHOLD,
    escalation_required: true,
    architectural_disposition: check.normalized,
    violations: [],
  };
}

export async function runSelfTest() {
  const headSha = 'abcdef1234567890abcdef1234567890abcdef12';
  const mismatch = await verifyLiveDaemonSha({
    headSha,
    runtimeJson: { data: { writer: { pid: 1234, buildId: '0000000', serverId: 's1', homeId: 'h1', serverVersion: '0.7.0' } } },
  });
  if (mismatch.status !== 'CANDIDATE_READY_NOT_LIVE' || mismatch.reason !== 'sha_mismatch') {
    throw new Error(`selftest failed: expected sha_mismatch, got ${JSON.stringify(mismatch)}`);
  }
  const matched = await verifyLiveDaemonSha({
    headSha,
    runtimeJson: { data: { writer: { pid: 1234, buildId: '0.7.0+abcdef1234', serverId: 's1', homeId: 'h1', serverVersion: '0.7.0' } } },
  });
  if (matched.status !== 'LIVE_VERIFIED' || !matched.ok) {
    throw new Error(`selftest failed: expected LIVE_VERIFIED, got ${JSON.stringify(matched)}`);
  }
  const fakeLedger = {
    chronic_diseases: [
      {
        disease_id: 'KIKI-C1',
        name: 'Host Crash',
        waves: [
          { session_id: 's1', turn_id: 1, ms: 1000 },
          { session_id: 's2', turn_id: 2, ms: 2000 },
          { session_id: 's3', turn_id: 3, ms: 3000 },
        ],
      },
    ],
  };
  const rejected = evaluateChronicRecurrenceGate({
    ledger: fakeLedger,
    clusterId: 'KIKI-C1',
    disposition: { kind: 'local_patch', target_module: 'packages/kap-server/src/start.ts', regression_test_path: 'packages/kap-server/test/start.test.ts' },
  });
  if (rejected.ok || rejected.status !== 'ARCHITECTURAL_ESCALATION_REQUIRED') {
    throw new Error(`selftest failed: expected local_patch rejection, got ${JSON.stringify(rejected)}`);
  }
  const accepted = evaluateChronicRecurrenceGate({
    ledger: fakeLedger,
    clusterId: 'KIKI-C1',
    disposition: {
      kind: 'worker_offload',
      target_module: 'packages/agent-core-v2/src/app/cpuWorker/tasks.ts',
      regression_test_path: 'packages/agent-core-v2/test/app/cpuWorker/cpuWorker.test.ts',
    },
  });
  if (!accepted.ok || accepted.status !== 'ARCHITECTURAL_DISPOSITION_ACCEPTED') {
    throw new Error(`selftest failed: expected acceptance, got ${JSON.stringify(accepted)}`);
  }
  return { ok: true, checks: ['sha_mismatch', 'sha_match', '3strike_reject_local_patch', '3strike_accept_worker_offload'] };
}

const isMain = Boolean(process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename);
if (isMain) {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      repo: { type: 'string' },
      'head-sha': { type: 'string' },
      'runtime-url': { type: 'string' },
      'runtime-json': { type: 'string' },
      token: { type: 'string' },
      'require-live': { type: 'boolean', default: false },
      ledger: { type: 'string' },
      cluster: { type: 'string' },
      disposition: { type: 'string' },
      'verify-paths': { type: 'boolean', default: false },
      selftest: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
  });

  if (values.selftest) {
    const res = await runSelfTest();
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    process.exit(0);
  }

  const repoRoot = values.repo ? path.resolve(values.repo) : DEFAULT_ROOT;
  const liveCheck = await verifyLiveDaemonSha({
    repoRoot,
    headSha: values['head-sha'],
    runtimeUrl: values['runtime-url'],
    runtimeJson: values['runtime-json'],
    token: values.token,
  });

  const chronicGate = values.ledger
    ? evaluateChronicRecurrenceGate({
        ledgerPath: values.ledger,
        clusterId: values.cluster,
        disposition: values.disposition,
        repoRoot,
        verifyPaths: Boolean(values['verify-paths']),
      })
    : null;

  const livePassed = !values['require-live'] || liveCheck.ok;
  const chronicPassed = !chronicGate || chronicGate.ok;
  const ok = livePassed && chronicPassed;
  const out = {
    ok,
    require_live: Boolean(values['require-live']),
    live_check: liveCheck,
    ...(chronicGate ? { chronic_gate: chronicGate } : {}),
  };

  if (values.json) {
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  } else {
    process.stdout.write(
      `[check-chronic] ok=${ok} live_status=${liveCheck.status} head=${String(liveCheck.head_sha ?? '-').slice(0, 12)} running=${String(liveCheck.running_sha ?? '-').slice(0, 12)} pid=${liveCheck.pid ?? '-'}${chronicGate ? ` chronic=${chronicGate.status}` : ''}\n`,
    );
    if (!livePassed) {
      process.stderr.write(`  [LIVE] ${liveCheck.status} (${liveCheck.reason}): ${liveCheck.detail ?? 'Live daemon does not match worktree HEAD.'}\n`);
    }
    if (chronicGate && !chronicGate.ok) {
      for (const v of chronicGate.violations ?? []) {
        process.stderr.write(`  [CHRONIC:${v.code}] ${v.message}\n`);
      }
    }
  }

  if (!ok) process.exit(1);
}
