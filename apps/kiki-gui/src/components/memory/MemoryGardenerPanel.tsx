import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';

import { errorText } from '@kiki/session-core/i18n';

import { useI18n } from '../../i18n';
import type {
  MemoryGardenerFinding,
  MemoryGardenerProposalItem,
  MemoryGardenerScanRequest,
  MemoryTarget,
} from '../../lib/client';
import { pushToast } from '../../lib/toasts';
import { useConnection } from '../../state/connection';
import { SidePanel } from '../SidePanel';
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from '../ui';
import { useMemoryAuthority } from './memoryAuthority';

const EMPTY_FINDINGS: readonly MemoryGardenerFinding[] = [];
const MAX_GARDENER_PROPOSAL_BATCH = 50;

function buildScanRequest(target: MemoryTarget): MemoryGardenerScanRequest {
  if (target.scope === 'global') return { scopes: [{ kind: 'global' }] };
  if (target.scope === 'workspace' && target.workspaceId !== undefined) {
    return { scopes: [{ kind: 'workspace', workspaceId: target.workspaceId }] };
  }
  if (target.scope === 'persona' && target.personaId !== undefined) {
    return { scopes: [{ kind: 'persona', personaId: target.personaId }] };
  }
  if (target.scope === 'persona_workspace' && target.workspaceId !== undefined && target.personaId !== undefined) {
    return { scopes: [{ kind: 'persona_workspace', workspaceId: target.workspaceId, personaId: target.personaId }] };
  }
  return { scopes: [{ kind: 'global' }] };
}

function isProposable(finding: MemoryGardenerFinding): boolean {
  return (
    !finding.frozen &&
    finding.suggested_proposal !== undefined &&
    finding.target_id !== undefined &&
    finding.target_revision !== undefined
  );
}

function toProposalItem(finding: MemoryGardenerFinding): MemoryGardenerProposalItem | undefined {
  if (!isProposable(finding)) return undefined;
  const suggested = finding.suggested_proposal!;
  return {
    finding_id: finding.id,
    action: suggested.action,
    scope: finding.scope,
    target_id: finding.target_id!,
    expected_revision: finding.target_revision!,
    evidence_hash: finding.evidence_hash,
    survivor_id: suggested.survivor_id,
    survivor_revision: suggested.survivor_revision,
    metadata_patch: suggested.metadata_patch,
    reason: suggested.reason,
  };
}

export function MemoryGardenerPanel({
  target,
  onClose,
  onProposed,
}: {
  readonly target: MemoryTarget;
  readonly onClose: () => void;
  readonly onProposed: (proposedCount: number) => void;
}) {
  const { t, locale } = useI18n();
  const { client } = useConnection();
  const { writable } = useMemoryAuthority();
  const request = useMemo(() => buildScanRequest(target), [target]);

  const scanQuery = useQuery({
    queryKey: ['memory-gardener-scan', target.scope, target.workspaceId ?? '', target.personaId ?? ''],
    queryFn: ({ signal }) => client.gardenerScanMemory(request, signal),
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });

  const findings = scanQuery.data?.findings ?? EMPTY_FINDINGS;
  const proposableFindings = useMemo(() => findings.filter(isProposable), [findings]);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set());
  const scanVersion = scanQuery.data === undefined ? undefined : `${scanQuery.data.generation}:${scanQuery.data.scanned_at}`;

  useEffect(() => {
    if (scanVersion === undefined) return;
    setSelectedIds(new Set(proposableFindings.slice(0, MAX_GARDENER_PROPOSAL_BATCH).map((item) => item.id)));
  }, [scanVersion, proposableFindings]);

  const selectedProposals = useMemo(
    () =>
      proposableFindings
        .filter((item) => selectedIds.has(item.id))
        .flatMap((item) => {
          const proposal = toProposalItem(item);
          return proposal === undefined ? [] : [proposal];
        })
        .slice(0, MAX_GARDENER_PROPOSAL_BATCH),
    [proposableFindings, selectedIds],
  );

  const proposeMutation = useMutation({
    mutationFn: () => client.gardenerProposeMemory({ proposals: selectedProposals }),
    onSuccess: (response) => {
      if (response.proposed > 0) {
        pushToast({ tone: 'success', text: t('memory.gardener.proposedToast', { count: response.proposed }) });
      } else {
        pushToast({
          tone: 'info',
          text: t('memory.gardener.proposedNoneToast', { skipped: response.skipped, rejected: response.rejected }),
        });
      }
      onProposed(response.proposed);
      if (response.proposed > 0) onClose();
    },
    onError: (error) => {
      pushToast({ tone: 'error', text: t('memory.gardener.proposeFailed', { detail: errorText(locale, error) }) });
    },
  });

  const toggleSelection = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else if (next.size < MAX_GARDENER_PROPOSAL_BATCH) next.add(id);
      return next;
    });
  };

  const footer = (
    <div className="flex w-full items-center justify-between gap-3">
      <button
        type="button"
        data-memory-gardener-rescan
        disabled={scanQuery.isFetching || proposeMutation.isPending}
        onClick={() => { void scanQuery.refetch(); }}
        className={SECONDARY_BUTTON}
      >
        {t('memory.gardener.rescan')}
      </button>
      <div className="flex items-center gap-2">
        <button type="button" onClick={onClose} className={SECONDARY_BUTTON}>
          {t('memory.gardener.close')}
        </button>
        {proposableFindings.length > 0 ? (
          <button
            type="button"
            data-memory-gardener-propose
            disabled={!writable || selectedProposals.length === 0 || proposeMutation.isPending}
            onClick={() => { proposeMutation.mutate(); }}
            className={PRIMARY_BUTTON}
          >
            {proposeMutation.isPending
              ? t('memory.gardener.proposing')
              : t('memory.gardener.proposeSelected', { count: selectedProposals.length })}
          </button>
        ) : null}
      </div>
    </div>
  );

  return (
    <SidePanel
      title={t('memory.gardener.title')}
      description={t('memory.gardener.subtitle')}
      overlayId="memory-gardener"
      width="lg"
      onClose={onClose}
      footer={footer}
      data={{ 'data-memory-gardener-panel': 'true' }}
    >
      {scanQuery.isPending ? (
        <p role="status" className="flex items-center gap-2 py-8 text-[13px] text-ink-faint">
          <span className="status-dot-busy h-1.5 w-1.5 rounded-full bg-accent" />
          {t('memory.gardener.scanning')}
        </p>
      ) : scanQuery.isError ? (
        <div role="alert" className="rounded-lg border border-danger/30 bg-danger/5 px-3.5 py-3 text-[13px] text-danger">
          <p>{t('memory.gardener.scanFailed', { detail: errorText(locale, scanQuery.error) })}</p>
        </div>
      ) : (
        <div className="space-y-4">
          <div data-memory-gardener-summary className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline pb-3 text-[12px] text-ink-soft">
            <span>
              {t('memory.gardener.summary', {
                active: scanQuery.data.summary.total_active,
                findings: scanQuery.data.summary.total_findings,
                proposable: scanQuery.data.summary.proposable_findings,
              })}
            </span>
            {scanQuery.data.unverified_refs.length > 0 ? (
              <span className="text-ink-faint">
                {t('memory.gardener.unverified', { count: scanQuery.data.unverified_refs.length })}
              </span>
            ) : null}
          </div>

          {findings.length === 0 ? (
            <p data-memory-gardener-empty className="py-8 text-[13px] text-ink-soft">
              {t('memory.gardener.empty')}
            </p>
          ) : (
            <ul data-memory-gardener-list className="divide-y divide-hairline border-t border-hairline">
              {findings.map((finding) => {
                const selectable = isProposable(finding);
                const checked = selectable && selectedIds.has(finding.id);
                return (
                  <li key={finding.id} data-memory-gardener-finding={finding.kind} className="flex items-start gap-3 py-3">
                    <div className="pt-0.5">
                      {selectable ? (
                        <input
                          type="checkbox"
                          data-memory-gardener-select={finding.id}
                          checked={checked}
                          disabled={!checked && selectedIds.size >= MAX_GARDENER_PROPOSAL_BATCH}
                          onChange={() => { toggleSelection(finding.id); }}
                          aria-label={finding.target_title ?? finding.summary}
                          className="h-4 w-4 rounded border-hairline text-accent focus-visible:outline-2 focus-visible:outline-selected-ink disabled:opacity-40"
                        />
                      ) : (
                        <span className="inline-block h-4 w-4" aria-hidden="true" />
                      )}
                    </div>
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="rounded-sm bg-ink/[0.06] px-1.5 py-0.5 text-[11px] font-normal text-ink-soft">
                          {t(`memory.gardener.kind.${finding.kind}`)}
                        </span>
                        {finding.suggested_proposal !== undefined && !finding.frozen ? (
                          <span className="rounded-sm bg-accent/10 px-1.5 py-0.5 text-[11px] font-normal text-accent-ink">
                            {t(`memory.gardener.action.${finding.suggested_proposal.action}`)}
                          </span>
                        ) : finding.frozen && finding.frozen_reason !== undefined ? (
                          <span className="text-[11px] text-ink-faint">
                            {t(`memory.gardener.frozen.${finding.frozen_reason}`)}
                          </span>
                        ) : (
                          <span className="text-[11px] text-ink-faint">
                            {t('memory.gardener.diagnosticOnly')}
                          </span>
                        )}
                      </div>
                      {finding.target_title !== undefined ? (
                        <p className="text-[13px] font-normal text-ink">{finding.target_title}</p>
                      ) : null}
                      <p className="text-[12.5px] leading-relaxed text-ink-soft">{finding.summary}</p>
                      {finding.evidence.length > 0 ? (
                        <div className="space-y-0.5 border-l border-hairline pl-2.5 text-[11.5px] text-ink-faint">
                          {finding.evidence.slice(0, 3).map((item) => (
                            <p key={`${finding.id}:${item.kind}:${item.locator ?? item.summary}`} className="break-all">
                              {item.locator !== undefined ? `${item.locator} — ${item.summary}` : item.summary}
                            </p>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </SidePanel>
  );
}
