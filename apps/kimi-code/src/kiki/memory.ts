import { createKlient } from '@kiki/klient/http';
import type {
  MemoryGardenerProposalItem,
  MemoryGardenerProposeResponse,
  MemoryGardenerScanRequest,
  MemoryGardenerScanResponse,
} from '@kiki/protocol';
import type { Command } from 'commander';
import { resolveKikiHome } from './home';
import { ensureServer } from './serve';

interface MemoryAuditCommandOptions {
  readonly home?: string;
  readonly workspace?: string;
  readonly persona?: string;
  readonly propose?: boolean;
  readonly json?: boolean;
}

export interface MemoryCommandDependencies {
  readonly ensureServer?: typeof ensureServer;
  readonly createKlient?: typeof createKlient;
  readonly stdout?: { write(chunk: string): unknown };
}

function nonEmptyTrimmed(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
}

function scopeLabel(scope: MemoryGardenerScanResponse['scopes'][number]['scope']): string {
  switch (scope.kind) {
    case 'global':
      return 'global';
    case 'workspace':
      return `workspace:${scope.workspaceId}`;
    case 'persona':
      return `persona:${scope.personaId}`;
    case 'persona_workspace':
      return `persona_workspace:${scope.workspaceId}:${scope.personaId}`;
  }
}

function buildProposalsFromScan(scan: MemoryGardenerScanResponse): MemoryGardenerProposalItem[] {
  const proposals: MemoryGardenerProposalItem[] = [];
  for (const finding of scan.findings) {
    if (finding.frozen || finding.suggested_proposal === undefined) continue;
    if (finding.target_id === undefined || finding.target_revision === undefined) continue;
    proposals.push({
      finding_id: finding.id,
      action: finding.suggested_proposal.action,
      scope: finding.scope,
      target_id: finding.target_id,
      expected_revision: finding.target_revision,
      evidence_hash: finding.evidence_hash,
      survivor_id: finding.suggested_proposal.survivor_id,
      survivor_revision: finding.suggested_proposal.survivor_revision,
      metadata_patch: finding.suggested_proposal.metadata_patch,
      reason: finding.suggested_proposal.reason,
    });
  }
  return proposals.slice(0, 50);
}

function formatAuditReport(
  scan: MemoryGardenerScanResponse,
  proposal?: MemoryGardenerProposeResponse,
): string {
  const lines: string[] = [
    `Memory audit complete (${scan.summary.total_active} active, ${scan.summary.total_findings} findings, ${scan.summary.proposable_findings} proposable):`,
  ];
  for (const scope of scan.scopes) {
    const capNote = scope.over_soft_cap ? ' [over soft cap]' : '';
    lines.push(
      `  Scope ${scopeLabel(scope.scope)}: ${scope.active_count}/${scope.soft_cap} active (${scope.frozen_count} frozen)${capNote}`,
    );
  }
  if (scan.findings.length === 0) {
    lines.push('  No findings.');
  } else {
    for (const finding of scan.findings) {
      const target = finding.target_id === undefined ? scopeLabel(finding.scope) : `${finding.target_id} (${finding.target_title ?? ''})`;
      const statusTag = finding.frozen
        ? ` [frozen:${finding.frozen_reason ?? 'protected'}]`
        : finding.suggested_proposal !== undefined
          ? ` [suggest:${finding.suggested_proposal.action}]`
          : ' [diagnostic]';
      lines.push(`  - [${finding.kind}] ${target}${statusTag}: ${finding.summary}`);
      const firstLocator = finding.evidence[0]?.locator;
      if (firstLocator !== undefined) {
        lines.push(`    evidence: ${firstLocator}`);
      }
    }
  }
  if (scan.unverified_refs.length > 0) {
    lines.push(`  Unverified refs skipped: ${scan.unverified_refs.length}`);
  }
  if (proposal !== undefined) {
    lines.push(
      `Proposals submitted to pending inbox: ${proposal.proposed} proposed, ${proposal.skipped} skipped, ${proposal.rejected} rejected`,
    );
  }
  return `${lines.join('\n')}\n`;
}

export function registerMemoryCommand(
  program: Command,
  dependencies: MemoryCommandDependencies = {},
): Command {
  const ensureServerImpl = dependencies.ensureServer ?? ensureServer;
  const createKlientImpl = dependencies.createKlient ?? createKlient;
  const stdout = dependencies.stdout ?? process.stdout;

  const memory = program
    .command('memory')
    .description('Audit and maintain local saved memory through staged proposals.');

  memory
    .command('audit')
    .description('Run a read-only deterministic memory audit, optionally staging pending proposals.')
    .option('--propose', 'Submit eligible suggested proposals into the pending review inbox.')
    .option('--json', 'Emit JSON output.')
    .option('--workspace <id>', 'Include a specific workspace scope ID in the audit.')
    .option('--persona <id>', 'Include a specific persona scope ID in the audit.')
    .option('--home <dir>', 'Override the Kiki home directory.')
    .action(async (options: MemoryAuditCommandOptions) => {
      const homeDir = resolveKikiHome(options.home);
      const connection = await ensureServerImpl({ homeDir });
      const klient = createKlientImpl({
        endpoint: connection.url,
        token: connection.token,
      });
      try {
        const rest = klient.rest;
        if (rest === undefined) {
          throw new Error('HTTP REST facade is unavailable.');
        }
        const scanRequest: MemoryGardenerScanRequest = {
          workspace_id: nonEmptyTrimmed(options.workspace),
          persona_id: nonEmptyTrimmed(options.persona),
        };
        const scan = await rest.memory.gardenerScan(scanRequest);
        let proposal: MemoryGardenerProposeResponse | undefined;
        if (options.propose === true) {
          const items = buildProposalsFromScan(scan);
          if (items.length > 0) {
            proposal = await rest.memory.gardenerPropose({ proposals: items });
          } else {
            proposal = {
              submitted_at: new Date().toISOString(),
              proposed: 0,
              skipped: 0,
              rejected: 0,
              results: [],
            };
          }
        }
        if (options.json === true) {
          stdout.write(`${JSON.stringify(proposal === undefined ? scan : { scan, proposal }, null, 2)}\n`);
        } else {
          stdout.write(formatAuditReport(scan, proposal));
        }
      } finally {
        await klient.close();
      }
    });

  return memory;
}
