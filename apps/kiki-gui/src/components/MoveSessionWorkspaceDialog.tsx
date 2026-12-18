import { useEffect, useMemo, useState } from 'react';

import type {
  MoveSessionResponse,
  Session,
  WorkspaceCatalogEntry,
} from '@kiki/protocol';

import { errorText } from '@kiki/session-core/i18n';
import { useI18n } from '../i18n';
import type { KikiClient } from '../lib/client';
import { pushToast } from '../lib/toasts';
import { Dialog } from './Dialog';
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from './ui';

export interface MoveSessionWorkspaceDialogProps {
  readonly session: Session;
  readonly client: Pick<KikiClient, 'moveSession'> & Partial<Pick<KikiClient, 'listWorkspaces'>>;
  readonly workspaceOptions?: readonly WorkspaceCatalogEntry[];
  readonly onMoved: (response: MoveSessionResponse) => void;
  readonly onClose: () => void;
}

interface WorkspaceCandidate {
  readonly id: string;
  readonly name: string;
  readonly root: string;
}

function toCandidates(
  entries: readonly WorkspaceCandidate[],
  session: Session,
): readonly WorkspaceCandidate[] {
  const currentCwd = session.metadata?.cwd;
  const seen = new Set<string>();
  const out: WorkspaceCandidate[] = [];
  for (const entry of entries) {
    if (entry.id === session.workspace_id || entry.id.startsWith('ssh:')) continue;
    if (currentCwd !== undefined && entry.root === currentCwd) continue;
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    out.push(entry);
  }
  return out;
}

export function MoveSessionWorkspaceDialog({
  session,
  client,
  workspaceOptions,
  onMoved,
  onClose,
}: MoveSessionWorkspaceDialogProps) {
  const { t, locale } = useI18n();
  const [loadedWorkspaces, setLoadedWorkspaces] = useState<readonly WorkspaceCandidate[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState('');
  const [precheck, setPrecheck] = useState<MoveSessionResponse | null>(null);
  const [checking, setChecking] = useState(false);
  const [precheckError, setPrecheckError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  useEffect(() => {
    if (workspaceOptions !== undefined) return;
    if (typeof client.listWorkspaces !== 'function') {
      setLoadedWorkspaces([]);
      return;
    }
    let cancelled = false;
    setLoadError(null);
    void client
      .listWorkspaces()
      .then((res) => {
        if (cancelled) return;
        setLoadedWorkspaces(
          res.items.map((item) => ({
            id: item.id,
            name: item.name,
            root: item.root,
          })),
        );
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setLoadError(errorText(locale, error));
        setLoadedWorkspaces([]);
      });
    return () => {
      cancelled = true;
    };
  }, [client, locale, workspaceOptions]);

  const candidates = useMemo(() => {
    const source = workspaceOptions ?? loadedWorkspaces ?? [];
    return toCandidates(source, session);
  }, [workspaceOptions, loadedWorkspaces, session]);

  useEffect(() => {
    if (candidates.length === 0) {
      setSelectedWorkspaceId('');
      return;
    }
    if (!candidates.some((item) => item.id === selectedWorkspaceId)) {
      setSelectedWorkspaceId(candidates[0]!.id);
    }
  }, [candidates, selectedWorkspaceId]);

  useEffect(() => {
    if (selectedWorkspaceId === '') {
      setPrecheck(null);
      setPrecheckError(null);
      setChecking(false);
      return;
    }
    let cancelled = false;
    setChecking(true);
    setPrecheck(null);
    setPrecheckError(null);
    setSubmitError(null);
    void client
      .moveSession(session.id, { target_workspace_id: selectedWorkspaceId, dry_run: true })
      .then((result) => {
        if (cancelled) return;
        setPrecheck(result);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setPrecheckError(errorText(locale, error));
      })
      .finally(() => {
        if (!cancelled) setChecking(false);
      });
    return () => {
      cancelled = true;
    };
  }, [client, locale, selectedWorkspaceId, session.id]);

  const selectedWorkspace = candidates.find((item) => item.id === selectedWorkspaceId);
  const canConfirm =
    !submitting &&
    !checking &&
    selectedWorkspace !== undefined &&
    precheck !== null &&
    precheck.eligible &&
    precheck.blockers.length === 0;

  const handleConfirm = () => {
    if (!canConfirm || selectedWorkspace === undefined) return;
    setSubmitting(true);
    setSubmitError(null);
    void client
      .moveSession(session.id, { target_workspace_id: selectedWorkspace.id, dry_run: false })
      .then((response) => {
        pushToast({
          tone: 'success',
          text: t('moveWorkspace.movedToast', { workspace: selectedWorkspace.name }),
        });
        onMoved(response);
        onClose();
      })
      .catch((error: unknown) => {
        const detail = errorText(locale, error);
        setSubmitError(t('moveWorkspace.failed', { detail }));
      })
      .finally(() => {
        setSubmitting(false);
      });
  };

  const title = t('moveWorkspace.title');

  return (
    <Dialog
      ariaLabel={title}
      onClose={() => { if (!submitting) onClose(); }}
      overlayId="move-session-workspace"
    >
      <div className="space-y-4">
        <h2 className="font-display text-[18px] font-bold text-ink">{title}</h2>
        <p className="text-[12px] leading-relaxed text-ink-soft">
          {t('moveWorkspace.description')}
        </p>

        {session.metadata?.cwd ? (
          <div className="space-y-1">
            <div className="text-[11px] font-medium text-ink-muted">
              {t('moveWorkspace.currentLabel')}
            </div>
            <div className="truncate rounded-md border border-hairline bg-paper px-2.5 py-1.5 font-mono text-[11px] text-ink-muted">
              {session.metadata.cwd}
            </div>
          </div>
        ) : null}

        <div className="space-y-1.5">
          <label
            htmlFor="move-workspace-target"
            className="block text-[11px] font-medium text-ink-muted"
          >
            {t('moveWorkspace.targetLabel')}
          </label>
          {candidates.length === 0 ? (
            <p className="rounded-md border border-hairline bg-paper px-3 py-2 text-[12px] text-ink-muted">
              {loadError ?? t('moveWorkspace.noTargets')}
            </p>
          ) : (
            <div className="relative">
              <select
                id="move-workspace-target"
                data-move-workspace-select
                value={selectedWorkspaceId}
                disabled={submitting}
                onChange={(event) => {
                  setSelectedWorkspaceId(event.target.value);
                }}
                className="w-full appearance-none truncate rounded-md border border-hairline bg-panel py-1.5 pl-2.5 pr-8 text-[12px] text-ink focus:border-ink-muted focus:outline-none"
              >
                {candidates.map((workspace) => (
                  <option key={workspace.id} value={workspace.id}>
                    {workspace.name} — {workspace.root}
                  </option>
                ))}
              </select>
              <svg
                aria-hidden="true"
                viewBox="0 0 16 16"
                fill="none"
                className="pointer-events-none absolute right-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-muted"
              >
                <path
                  d="M4 6.25L8 10.25L12 6.25"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </div>
          )}
        </div>

        {checking ? (
          <p className="text-[12px] text-ink-muted" data-move-workspace-status="checking">
            {t('moveWorkspace.checking')}
          </p>
        ) : precheckError !== null ? (
          <p className="rounded-md border border-danger/30 bg-danger/5 px-3 py-2 text-[12px] text-danger" role="alert">
            {precheckError}
          </p>
        ) : precheck !== null && precheck.eligible ? (
          <p
            className="rounded-md border border-hairline bg-paper px-3 py-2 text-[12px] text-ink"
            data-move-workspace-status="ready"
          >
            {t('moveWorkspace.ready', { workspace: selectedWorkspace?.name ?? selectedWorkspaceId })}
          </p>
        ) : precheck !== null && precheck.blockers.length > 0 ? (
          <div
            className="space-y-1.5 rounded-md border border-danger/30 bg-danger/5 px-3 py-2 text-[12px] text-danger"
            role="alert"
            data-move-workspace-status="blocked"
          >
            <div className="font-medium">{t('moveWorkspace.blockedTitle')}</div>
            <ul className="max-h-48 list-disc space-y-1 overflow-y-auto pl-4 text-[11px]">
              {precheck.blockers.map((blocker) => (
                <li key={`${blocker.code}:${blocker.message}`} data-move-blocker-code={blocker.code}>
                  {blocker.message}
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {submitError !== null ? (
          <p className="rounded-md border border-danger/30 bg-danger/5 px-3 py-2 text-[12px] text-danger" role="alert">
            {submitError}
          </p>
        ) : null}

        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className={SECONDARY_BUTTON}
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            data-move-workspace-confirm
            disabled={!canConfirm}
            onClick={handleConfirm}
            className={PRIMARY_BUTTON}
          >
            {submitting ? t('moveWorkspace.moving') : t('moveWorkspace.confirm')}
          </button>
        </div>
      </div>
    </Dialog>
  );
}
