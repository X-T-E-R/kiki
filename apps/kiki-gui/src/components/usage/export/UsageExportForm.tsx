/**
 * Usage → External sync → add / edit a destination.
 *
 * One scrolling form in the drawer tier (never a bare form block appended to
 * the page, and never a nested modal), read top to bottom as: what kind of
 * destination, where it points, how much history it covers, then a real
 * handshake and a real payload preview, then one consent that enables it.
 *
 * Automatic upload is a saved choice. The final save explicitly authorizes
 * the supplied destination and scope; preview and protocol-test writes do not.
 * Vibe Friends can carry that same choice through sign-in, enabling on success.
 * A credential is write-only and never read back into browser storage.
 */

import { useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';

import type { I18nKey } from '@kiki/session-core/i18n';
import { VIBE_FRIENDS_INGEST_ENDPOINT, isOfficialVibeIngestEndpoint, type UsageExportDraft, type UsageExportPreview, type UsageExportSave, type UsageExportScope, type UsageExportTarget } from '@kiki/protocol';
import { UsageExportVibeConnect } from './UsageExportVibeConnect';

import { useI18n } from '../../../i18n';
import { useConnection } from '../../../state/connection';
import { ConfirmDialog } from '../../ConfirmDialog';
import { FeedbackLine, InlineError, Toggle, type Feedback } from '../../controls';
import { useDirtyGuard, useDirtyReporter } from '../../dirtyGuard';
import { Icon } from '../../icons';
import { SearchableSelect } from '../../SearchableSelect';
import { SidePanel } from '../../SidePanel';
import { INPUT, INPUT_BOX, PRIMARY_BUTTON, SECONDARY_BUTTON } from '../../ui';
import { AxisGroup } from '../usageShared';
import { UsageExportConsentFacts, UsageExportPreviewBlock } from './UsageExportPreview';
import {
  EXPORT_KINDS,
  EXPORT_SCHEDULES,
  DEFAULT_EXPORT_SCHEDULE,
  floorToHalfHour,
  kindShortKey,
  usageExportApi,
  utcLabel,
  type UsageExportApi,
  type UsageExportEntry,
} from '../../../lib/usageExport';

const FIELD_LABEL = 'block text-[12px] text-ink-soft';
const ROW_WRAP = 'flex flex-wrap items-end gap-x-3 gap-y-2';
const HINT = 'text-[11.5px] leading-relaxed text-ink-faint';
const SELECT = 'flex h-8 min-w-36 items-center justify-between gap-2 rounded-md border border-hairline bg-paper px-2.5 text-[12.5px] text-ink outline-none transition-colors hover:border-hairline-strong focus:border-selected-ink pointer-coarse:min-h-11';
const NUM_INPUT = `${INPUT_BOX} w-24 text-right font-mono tabular-nums`;

const ADD = 'usage.export.form.addTitle';

/** One sentence per handshake outcome; the recorded category is shown beside it. */
const OUTCOME_KEYS: Record<string, I18nKey> = {
  delivered: 'usage.export.form.testDelivered',
  retry: 'usage.export.form.testRetry',
  'needs-auth': 'usage.export.form.testNeedsAuth',
  'too-large': 'usage.export.form.testTooLarge',
  invalid: 'usage.export.form.testInvalid',
  'remote-diverged': 'usage.export.form.testDiverged',
};

/** `datetime-local` reads and writes local wall time; the boundary is UTC. */
/** `datetime-local` edits wall time; the boundary the server records is UTC. */
function toLocalInput(ms: number): string {
  return new Date(ms - new Date(ms).getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}
function fromLocalInput(value: string): number | undefined {
  if (value === '') return undefined;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : undefined;
}

interface FormState {
  readonly id: string | undefined;
  readonly label: string;
  readonly kind: UsageExportTarget['kind'];
  readonly endpoint: string;
  readonly authentication: 'none' | 'bearer' | 'hmac';
  readonly gzip: boolean;
  /** Write-only: empty means "keep whatever the server already holds". */
  readonly secret: string;
  readonly storage: 'keyring' | 'private-file';
  readonly fileAck: boolean;
  readonly command: string;
  readonly timeoutSeconds: string;
  readonly outputLimitKb: string;
  readonly privateOpen: boolean;
  readonly privateHost: string;
  readonly privateIp: string;
  readonly privatePort: string;
  readonly privateProtocol: 'http:' | 'https:';
  readonly scheduleMinutes: (typeof EXPORT_SCHEDULES)[number];
  readonly autoUpload: boolean;
  readonly historyFrom: number;
  readonly historyUntil: number | null;
  readonly historyInput: string;
  readonly includeEphemeral: boolean;
  readonly excluded: readonly string[];
}

function initialForm(nowMs: number, entry: UsageExportEntry | undefined): FormState {
  const start = entry === undefined ? floorToHalfHour(nowMs) : entry.destination.scope.start_at;
  const base: FormState = {
    id: entry?.destination.id, label: '', kind: 'vibe', endpoint: VIBE_FRIENDS_INGEST_ENDPOINT, authentication: 'bearer', gzip: true,
    secret: '', storage: 'keyring', fileAck: false, command: '', timeoutSeconds: '10', outputLimitKb: '64',
    privateOpen: false, privateHost: '', privateIp: '', privatePort: '', privateProtocol: 'https:',
    scheduleMinutes: DEFAULT_EXPORT_SCHEDULE, autoUpload: entry?.destination.enabled ?? true,
    historyFrom: start, historyUntil: entry?.destination.scope.end_at ?? null, historyInput: toLocalInput(start),
    includeEphemeral: false, excluded: [],
  };
  if (entry === undefined) return base;
  const { destination } = entry;
  const target = destination.target;
  const grant = target.kind === 'script' ? undefined : target.private_grant;
  return {
    ...base,
    label: destination.label,
    kind: target.kind,
    endpoint: target.kind === 'script' ? '' : target.endpoint,
    authentication: target.kind === 'webhook' ? target.authentication : 'bearer',
    gzip: target.kind === 'webhook' ? target.gzip : true,
    storage: destination.credential_storage === 'private-file' ? 'private-file' : 'keyring',
    fileAck: destination.credential_storage === 'private-file',
    command: target.kind === 'script' ? target.command : '',
    timeoutSeconds: target.kind === 'script' ? String(target.timeout_ms / 1000) : '10',
    outputLimitKb: target.kind === 'script' ? String(Math.round(target.output_limit_bytes / 1024)) : '64',
    privateOpen: grant !== undefined,
    privateHost: grant?.host ?? '',
    privateIp: grant?.ip ?? '',
    privatePort: grant === undefined ? '' : String(grant.port),
    privateProtocol: grant?.protocol ?? 'https:',
    scheduleMinutes: (EXPORT_SCHEDULES as readonly number[]).includes(destination.schedule_minutes)
      ? (destination.schedule_minutes as FormState['scheduleMinutes'])
      : DEFAULT_EXPORT_SCHEDULE,
    includeEphemeral: destination.scope.include_ephemeral,
    excluded: destination.scope.excluded_workspace_ids,
  };
}

function formDirty(current: FormState, initial: FormState): boolean {
  return current.label !== initial.label
    || current.kind !== initial.kind
    || current.endpoint !== initial.endpoint
    || current.authentication !== initial.authentication
    || current.gzip !== initial.gzip
    || current.secret !== initial.secret
    || current.storage !== initial.storage
    || current.fileAck !== initial.fileAck
    || current.command !== initial.command
    || current.timeoutSeconds !== initial.timeoutSeconds
    || current.outputLimitKb !== initial.outputLimitKb
    || current.privateOpen !== initial.privateOpen
    || current.privateHost !== initial.privateHost
    || current.privateIp !== initial.privateIp
    || current.privatePort !== initial.privatePort
    || current.privateProtocol !== initial.privateProtocol
    || current.scheduleMinutes !== initial.scheduleMinutes
    || current.autoUpload !== initial.autoUpload
    || current.historyInput !== initial.historyInput
    || current.includeEphemeral !== initial.includeEphemeral
    || current.excluded.length !== initial.excluded.length
    || current.excluded.some((id, index) => id !== initial.excluded[index]);
}

type Built = { readonly draft: UsageExportDraft; readonly secret?: NonNullable<UsageExportSave['secret']> };

/**
 * What the form would send, without the id the server assigns on first save:
 * that id is not the person's choice, so it must not decide whether a preview
 * still describes the payload they read.
 */
function formSignature(built: Built): string {
  return JSON.stringify({ ...built, draft: { ...built.draft, id: undefined } });
}

/**
 * Form → wire. Returns the key of the field that blocks the save instead of a
 * body, so the failure is attached to the control the person has to fix.
 */
function build(state: FormState, halfHour: number): Built | { readonly invalid: I18nKey } {
  const officialVibe = state.kind === 'vibe' && isOfficialVibeIngestEndpoint(state.endpoint) && !state.privateOpen;
  const label = state.label.trim() || (officialVibe ? 'Vibe Friends' : '');
  if (label === '') return { invalid: 'usage.export.form.invalidName' };
  const scheduled = (EXPORT_SCHEDULES as readonly number[]).includes(state.scheduleMinutes) ? state.scheduleMinutes : DEFAULT_EXPORT_SCHEDULE;
  if (fromLocalInput(state.historyInput) === undefined) return { invalid: 'usage.export.form.historyInvalid' };
  if (state.historyUntil !== null && halfHour >= state.historyUntil) return { invalid: 'usage.export.form.historyInvalid' };
  const scope: UsageExportScope = {
    start_at: halfHour, end_at: state.historyUntil, include_ephemeral: state.includeEphemeral,
    excluded_workspace_ids: [...state.excluded],
  };
  let target: UsageExportTarget;
  if (state.kind === 'script') {
    const command = state.command.trim();
    if (command === '') return { invalid: 'usage.export.form.invalidCommand' };
    const seconds = Number(state.timeoutSeconds);
    if (!Number.isFinite(seconds) || seconds < 0.1 || seconds > 60) return { invalid: 'usage.export.form.timeoutInvalid' };
    const kilobytes = Number(state.outputLimitKb);
    if (!Number.isFinite(kilobytes) || kilobytes < 1 || kilobytes > 1024) return { invalid: 'usage.export.form.outputLimitInvalid' };
    target = { kind: 'script', command, timeout_ms: Math.round(seconds * 1000), output_limit_bytes: Math.round(kilobytes * 1024) };
  } else {
    const endpoint = state.endpoint.trim();
    if (!/^https?:\/\/\S+$/i.test(endpoint)) return { invalid: 'usage.export.form.invalidEndpoint' };
    let grant: { host: string; ip: string; port: number; protocol: 'http:' | 'https:' } | undefined;
    if (state.privateOpen) {
      const host = state.privateHost.trim();
      if (host === '') return { invalid: 'usage.export.form.invalidPrivateHost' };
      const ip = state.privateIp.trim();
      if (ip === '') return { invalid: 'usage.export.form.invalidPrivateIp' };
      const port = Number(state.privatePort);
      if (!Number.isInteger(port) || port < 1 || port > 65535) return { invalid: 'usage.export.form.invalidPrivatePort' };
      grant = { host, ip, port, protocol: state.privateProtocol };
    }
    target = state.kind === 'vibe' ? { kind: 'vibe', endpoint, private_grant: grant }
      : { kind: 'webhook', endpoint, gzip: state.gzip, authentication: state.authentication, private_grant: grant };
  }
  const value = officialVibe ? '' : state.secret.trim();
  if (value !== '' && state.storage === 'private-file' && !state.fileAck) {
    return { invalid: 'usage.export.form.storage.fileAckRequired' };
  }
  const secret = value === ''
    ? undefined
    : { value, storage: state.storage, acknowledge_file_storage: state.storage === 'private-file' ? true : undefined };
  return {
    draft: {
      id: state.id, label, target, scope,
      schedule_minutes: scheduled as UsageExportDraft['schedule_minutes'],
    },
    secret,
  };
}

export function UsageExportForm({ entry, onClose, onSaved, onUpdated }: {
  /** The destination being edited, or undefined for a new one. */
  readonly entry: UsageExportEntry | undefined;
  readonly onClose: () => void;
  readonly onSaved: () => void;
  readonly onUpdated: () => void;
}) {
  const { t } = useI18n();
  const { client, klient } = useConnection();
  const api = usageExportApi(klient);
  const nowMs = useMemo(() => Date.now(), []);
  const initialFormState = useMemo(() => initialForm(nowMs, entry), [nowMs, entry]);
  const destinationIdRef = useRef<string | undefined>(entry?.destination.id);
  const [state, setState] = useState<FormState>(() => initialFormState);
  const [savedBaseline, setSavedBaseline] = useState<FormState>(() => initialFormState);
  const [busy, setBusy] = useState<'save' | 'test' | 'preview' | 'enable' | 'auth' | null>(null);
  const [credentialStored, setCredentialStored] = useState(entry !== undefined && entry.destination.credential_storage !== 'none');
  const [accountFingerprint, setAccountFingerprint] = useState<string | undefined>(entry?.destination.account_fingerprint ?? undefined);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const [error, setError] = useState<unknown>(null);
  const [invalid, setInvalid] = useState<I18nKey | null>(null);
  const [category, setCategory] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ readonly signature: string; readonly value: UsageExportPreview } | null>(null);
  const [showSecret, setShowSecret] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  const dirty = formDirty(state, savedBaseline);
  const draftId = `usage-export-form:${destinationIdRef.current ?? 'new'}`;
  useDirtyReporter(draftId, dirty);
  const guard = useDirtyGuard();

  const handleClose = () => {
    if (busyNow && busy !== 'auth') return;
    if (!dirty) {
      onClose();
      return;
    }
    if (guard?.confirmDiscard !== undefined) {
      guard.confirmDiscard(draftId, onClose);
      return;
    }
    setConfirmDiscard(true);
  };

  const workspacesQuery = useQuery({ queryKey: ['workspaces', 'catalog'], queryFn: () => client.listWorkspaceCatalog(), staleTime: 30_000 });
  const workspaces = workspacesQuery.data?.items ?? [];

  const historyHalfHour = floorToHalfHour(state.historyFrom);
  const built = build(state, historyHalfHour);
  // An invalid form has no payload to compare; `saveDraft` reports the field.
  const signature = 'invalid' in built ? '' : formSignature(built);
  const stale = preview !== null && preview.signature !== signature;
  const busyNow = busy !== null;
  const seamMissing = api === undefined;
  const officialVibe = state.kind === 'vibe' && isOfficialVibeIngestEndpoint(state.endpoint) && !state.privateOpen;
  const needsVibeConnection = officialVibe && !credentialStored;
  const consentRequired = entry === undefined || entry.destination.consent_fingerprint === null
    || formDirty(
      { ...state, label: initialFormState.label, scheduleMinutes: initialFormState.scheduleMinutes, autoUpload: initialFormState.autoUpload,
        gzip: initialFormState.gzip, timeoutSeconds: initialFormState.timeoutSeconds, outputLimitKb: initialFormState.outputLimitKb,
        historyInput: initialFormState.historyInput, includeEphemeral: initialFormState.includeEphemeral, excluded: initialFormState.excluded },
      initialFormState,
    )
    || historyHalfHour < initialFormState.historyFrom
    || (state.includeEphemeral && !initialFormState.includeEphemeral)
    || initialFormState.excluded.some((id) => !state.excluded.includes(id));

  const patch = (next: Partial<FormState>) => {
    setState((current) => ({ ...current, ...next }));
    setFeedback(null);
    setError(null);
    setInvalid(null);
    setCategory(null);
  };

  /**
   * Save the form, hand back the server's destination id. The id is kept in the
   * form's own state: without it every save would create another destination,
   * so the stream identity (and with it the consent fingerprint) would change
   * under the person reading the preview.
   */
  const saveDraft = async (target: UsageExportApi, autoUpload?: boolean): Promise<string | undefined> => {
    if ('invalid' in built) { setInvalid(built.invalid); return undefined; }
    const saved = await target.saveDraft({ ...built, draft: { ...built.draft, id: destinationIdRef.current }, auto_upload: autoUpload });
    destinationIdRef.current = saved.id;
    onUpdated();
    setState((current) => ({ ...current, id: saved.id }));
    setSavedBaseline(() => ({ ...state, id: saved.id }));
    return saved.id;
  };

  const beginVibeAuth = async () => {
    if (api === undefined) return undefined;
    const id = await saveDraft(api);
    if (id === undefined) return undefined;
    await api.disable(id);
    return api.beginVibeAuth(id, { auto_upload: state.autoUpload });
  };

  const onVibeConnected = async () => {
    setPreview(null);
    setState((current) => ({ ...current, secret: '' }));
    setSavedBaseline((current) => ({ ...current, secret: '' }));
    const currentId = destinationIdRef.current ?? state.id;
    if (api !== undefined && currentId) {
      try {
        const latest = await api.status();
        const matched = latest.destinations.find((d) => d.destination.id === currentId)?.destination;
        if (matched) {
          setAccountFingerprint(matched.account_fingerprint ?? undefined);
          setCredentialStored(matched.credential_storage !== 'none');
          setError(null);
          if (matched.enabled && state.autoUpload) onSaved();
        }
      } catch (error) {
        setError(error);
      }
    }
    onUpdated();
  };

  const onDisconnect = async () => {
    const currentId = destinationIdRef.current ?? state.id;
    if (api === undefined || !currentId) return;
    await api.disable(currentId);
    setState((current) => ({ ...current, autoUpload: false }));
    setSavedBaseline((current) => ({ ...current, autoUpload: false }));
    setPreview(null);
    onUpdated();
  };

  const onSave = async () => {
    if (api === undefined || (state.autoUpload && needsVibeConnection)) return;
    setBusy('save');
    try {
      const id = await saveDraft(api, state.autoUpload);
      if (id === undefined) return;
      setFeedback({ tone: 'success', text: t('usage.export.form.saved') });
      onSaved();
    } catch (error) { setError(error); } finally { setBusy(null); }
  };

  const onTest = async () => {
    if (api === undefined || needsVibeConnection || busyNow) return;
    setBusy('test');
    try {
      const id = await saveDraft(api);
      if (id === undefined) return;
      const result = await api.testProtocol(id);
      setCategory(result.error_category);
      if (result.outcome === 'delivered') setFeedback({ tone: 'success', text: t('usage.export.form.testDelivered') });
      else setFeedback({ tone: 'error', text: t(OUTCOME_KEYS[result.outcome] ?? 'usage.export.form.testRetry') });
    } catch (error) { setError(error); } finally { setBusy(null); }
  };

  const onPreview = async () => {
    if (api === undefined || needsVibeConnection || busyNow) return;
    setBusy('preview');
    try {
      const id = await saveDraft(api);
      if (id === undefined) return;
      const value = await api.preview(id);
      setPreview({ signature, value });
    } catch (error) { setError(error); } finally { setBusy(null); }
  };

  const onEnable = async () => {
    if (api === undefined || preview === null || stale) return;
    setBusy('enable');
    try {
      // Consent is bound to the payload the server fingerprinted. Saving an
      // identical draft leaves that fingerprint untouched, so the consent the
      // person just read is the one that gets recorded; when the save did move
      // it, the server refuses and the preview below is re-requested.
      const id = await saveDraft(api);
      if (id === undefined) return;
      const saved = await api.preview(id);
      if (saved.preview_fingerprint !== preview.value.preview_fingerprint) {
        setPreview({ signature, value: saved });
        setError(new Error(t('usage.export.consent.changed')));
        return;
      }
      await api.enable(id, { preview_fingerprint: saved.preview_fingerprint, acknowledge: true });
      onSaved();
    } catch (error) { setError(error); } finally { setBusy(null); }
  };

  const title = entry === undefined ? t(ADD) : t('usage.export.form.editTitle', { name: entry.destination.label });

  return (
    <>
      <SidePanel
        title={title}
        description={t('usage.export.form.description')}
        overlayId="usage-export-form"
        onClose={handleClose}
        width="lg"
        data={{ 'data-usage-export-form': entry === undefined ? 'create' : 'edit' }}
        footer={(
          <div className="flex w-full min-w-0 flex-col gap-2">
            {invalid !== null ? <p role="alert" data-usage-export-form-invalid className="text-[12px] text-danger">{t(invalid)}</p> : null}
            <FeedbackLine feedback={feedback} />
            {error !== null ? <InlineError error={error} /> : null}
            {category !== null && category !== 'generic' ? (
              <p data-usage-export-form-category className="font-mono text-[11.5px] text-ink-faint">{category}</p>
            ) : null}
            <div className="flex items-center gap-2">
              {state.autoUpload && needsVibeConnection ? null : (
                <button type="button" data-usage-export-form-save disabled={busyNow || seamMissing} onClick={() => void onSave()} className={PRIMARY_BUTTON}>
                  {t(busy === 'save' ? 'usage.export.form.saving' : state.autoUpload && consentRequired ? 'usage.export.form.saveConsent' : 'usage.export.form.save')}
                </button>
              )}
              <button type="button" data-usage-export-form-cancel disabled={busyNow && busy !== 'auth'} onClick={handleClose} className="ml-auto h-8 rounded-md px-2 text-[12px] text-ink-soft transition-colors hover:bg-ink/[0.05] hover:text-ink disabled:opacity-50">
                {t('common.close')}
              </button>
            </div>
          </div>
        )}
      >
        <form className="space-y-5" onSubmit={(event) => { event.preventDefault(); void onPreview(); }}>
          {seamMissing ? <p role="alert" className="text-[12.5px] text-danger">{t('usage.export.noTransport')}</p> : null}

          <fieldset disabled={busyNow} className="space-y-5">
          <section className="space-y-2">
            <AxisGroup
              label={t('usage.export.form.kind')}
              dataAxis="export-kind"
              options={EXPORT_KINDS}
              value={state.kind}
              onChange={(kind) => { patch({ kind, endpoint: kind === 'vibe' ? VIBE_FRIENDS_INGEST_ENDPOINT : state.endpoint, privateOpen: kind === 'vibe' ? false : state.privateOpen }); }}
              labelFor={(kind) => t(kindShortKey(kind))}
            />
            <p data-usage-export-form-kind-hint className={`${HINT} max-w-[76ch]`}>
              {t(state.kind === 'vibe' ? 'usage.export.form.kind.vibeHint' : state.kind === 'webhook' ? 'usage.export.form.kind.webhookHint' : 'usage.export.form.kind.scriptHint')}
            </p>
          </section>

        <label className="block space-y-1">
          <span className={FIELD_LABEL}>{t('usage.export.form.name')}</span>
          <input
            data-usage-export-form-name
            value={state.label}
            maxLength={80}
            placeholder={t('usage.export.form.namePlaceholder')}
            aria-invalid={invalid === 'usage.export.form.invalidName'}
            onChange={(event) => { patch({ label: event.target.value }); }}
            className={INPUT}
          />
        </label>

        </fieldset>
        <fieldset disabled={busyNow} className="space-y-5">
        {state.kind === 'script' ? (
          <section className="space-y-2">
            <label className="block space-y-1">
              <span className={FIELD_LABEL}>{t('usage.export.form.command')}</span>
              <textarea
                data-usage-export-form-command
                value={state.command}
                rows={3}
                spellCheck={false}
                placeholder={t('usage.export.form.commandPlaceholder')}
                aria-invalid={invalid === 'usage.export.form.invalidCommand'}
                onChange={(event) => { patch({ command: event.target.value }); }}
                className={`${INPUT} font-mono text-[12px]`}
              />
            </label>
            <p data-usage-export-form-script-note className={`${HINT} max-w-[76ch]`}>{t('usage.export.form.commandHint')}</p>
            <p className={`${HINT} max-w-[76ch]`}>{t('usage.export.form.commandApproval')}</p>
            <details className="[&[open]>summary]:mb-2">
              <summary className="cursor-pointer text-[12px] text-ink-soft underline decoration-dotted underline-offset-2">{t('usage.export.form.advanced')}</summary>
              <div className={ROW_WRAP}>
                <label className="block space-y-1">
                  <span className={FIELD_LABEL}>{t('usage.export.form.timeout')}</span>
                  <input inputMode="decimal" value={state.timeoutSeconds} aria-invalid={invalid === 'usage.export.form.timeoutInvalid'} onChange={(event) => { patch({ timeoutSeconds: event.target.value }); }} className={NUM_INPUT} />
                </label>
                <label className="block space-y-1">
                  <span className={FIELD_LABEL}>{t('usage.export.form.outputLimit')}</span>
                  <input inputMode="numeric" value={state.outputLimitKb} aria-invalid={invalid === 'usage.export.form.outputLimitInvalid'} onChange={(event) => { patch({ outputLimitKb: event.target.value }); }} className={NUM_INPUT} />
                </label>
              </div>
            </details>
          </section>
        ) : !officialVibe ? (
          <section className="space-y-2">
            <label className="block space-y-1">
              <span className={FIELD_LABEL}>{t('usage.export.form.endpoint')}</span>
              <input
                data-usage-export-form-endpoint
                value={state.endpoint}
                spellCheck={false}
                inputMode="url"
                placeholder={t('usage.export.form.endpointPlaceholder')}
                aria-invalid={invalid === 'usage.export.form.invalidEndpoint'}
                onChange={(event) => { patch({ endpoint: event.target.value }); }}
                className={`${INPUT} font-mono text-[12px]`}
              />
            </label>
            <p className={`${HINT} max-w-[76ch]`}>{t('usage.export.form.endpointHint')}</p>
            {state.kind === 'webhook' ? (
              <div className={ROW_WRAP}>
                <div className="block space-y-1">
                  <label htmlFor="usage-export-form-auth" className={FIELD_LABEL}>{t('usage.export.form.auth')}</label>
                  <SearchableSelect
                    id="usage-export-form-auth"
                    triggerData={{ 'data-usage-export-form-auth': '' }}
                    ariaLabel={t('usage.export.form.auth')}
                    value={state.authentication}
                    onChange={(next) => { patch({ authentication: next as FormState['authentication'] }); }}
                    options={[
                      { value: 'none', label: t('usage.export.form.auth.none') },
                      { value: 'bearer', label: t('usage.export.form.auth.bearer') },
                      { value: 'hmac', label: t('usage.export.form.auth.hmac') },
                    ]}
                    buttonClassName={SELECT}
                  />
                </div>
                <div className="pb-1">
                  <Toggle label={t('usage.export.form.gzip')} checked={state.gzip} onChange={(gzip) => { patch({ gzip }); }} />
                </div>
              </div>
            ) : null}
          </section>
        ) : null}

        {state.kind !== 'script' && !officialVibe ? (
          <section className="space-y-2">
            <label className="block space-y-1">
              <span className={FIELD_LABEL}>{t('usage.export.form.secret')}</span>
              <span className="flex items-center gap-2">
                <input
                  data-usage-export-form-secret
                  type={showSecret ? 'text' : 'password'}
                  value={state.secret}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={t('usage.export.form.secretPlaceholder')}
                  onChange={(event) => { patch({ secret: event.target.value }); }}
                  className={`${INPUT} flex-1 font-mono text-[12px]`}
                />
                <button
                  type="button"
                  data-usage-export-form-secret-toggle
                  aria-label={t('usage.export.form.secret')}
                  aria-pressed={showSecret}
                  onClick={() => { setShowSecret((open) => !open); }}
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-ink-faint transition-colors hover:bg-ink/[0.05] hover:text-ink"
                >
                  <Icon name={showSecret ? 'eyeOff' : 'eye'} size={14} />
                </button>
              </span>
            </label>
            <p className={HINT}>{t(entry === undefined ? 'usage.export.form.secretNever' : 'usage.export.form.secretKeep')}</p>
            <div className={ROW_WRAP}>
              <div className="block space-y-1">
                <label htmlFor="usage-export-form-storage" className={FIELD_LABEL}>{t('usage.export.form.storage')}</label>
                <SearchableSelect
                  id="usage-export-form-storage"
                  triggerData={{ 'data-usage-export-form-storage': '' }}
                  ariaLabel={t('usage.export.form.storage')}
                  value={state.storage}
                  onChange={(next) => { patch({ storage: next as FormState['storage'] }); }}
                  options={[
                    { value: 'keyring', label: t('usage.export.form.storage.keyring') },
                    { value: 'private-file', label: t('usage.export.form.storage.file') },
                  ]}
                  buttonClassName={SELECT}
                />
              </div>
            </div>
            {state.storage === 'private-file' ? (
              <Toggle
                label={t('usage.export.form.storage.fileAck')}
                checked={state.fileAck}
                onChange={(fileAck) => { patch({ fileAck }); }}
              />
            ) : null}
          </section>
        ) : null}

        {state.kind !== 'script' && !officialVibe ? (
          <details className="[&[open]>summary]:mb-2">
            <summary className="cursor-pointer text-[12px] text-ink-soft underline decoration-dotted underline-offset-2">{t('usage.export.form.privateEndpoint')}</summary>
            <div className="space-y-2">
              <Toggle label={t('usage.export.form.privateEndpoint')} checked={state.privateOpen} onChange={(privateOpen) => { patch({ privateOpen }); }} />
              {state.privateOpen ? (
                <div className={ROW_WRAP}>
                  <label className="block space-y-1">
                    <span className={FIELD_LABEL}>{t('usage.export.form.privateHost')}</span>
                    <input value={state.privateHost} spellCheck={false} aria-invalid={invalid === 'usage.export.form.invalidPrivateHost'} onChange={(event) => { patch({ privateHost: event.target.value }); }} className={`${INPUT_BOX} w-44`} />
                  </label>
                  <label className="block space-y-1">
                    <span className={FIELD_LABEL}>{t('usage.export.form.privateIp')}</span>
                    <input value={state.privateIp} spellCheck={false} aria-invalid={invalid === 'usage.export.form.invalidPrivateIp'} onChange={(event) => { patch({ privateIp: event.target.value }); }} className={`${INPUT_BOX} w-36 font-mono`} />
                  </label>
                  <label className="block space-y-1">
                    <span className={FIELD_LABEL}>{t('usage.export.form.privatePort')}</span>
                    <input inputMode="numeric" value={state.privatePort} aria-invalid={invalid === 'usage.export.form.invalidPrivatePort'} onChange={(event) => { patch({ privatePort: event.target.value }); }} className={NUM_INPUT} />
                  </label>
                  <div className="block space-y-1">
                    <label htmlFor="usage-export-form-private-protocol" className={FIELD_LABEL}>{t('usage.export.form.privateProtocol')}</label>
                    <SearchableSelect
                      id="usage-export-form-private-protocol"
                      ariaLabel={t('usage.export.form.privateProtocol')}
                      value={state.privateProtocol}
                      onChange={(next) => { patch({ privateProtocol: next as 'http:' | 'https:' }); }}
                      options={[
                        { value: 'https:', label: 'https:' },
                        { value: 'http:', label: 'http:' },
                      ]}
                      buttonClassName={`${SELECT} min-w-24 font-mono`}
                    />
                  </div>
                </div>
              ) : null}
              <p className={`${HINT} max-w-[76ch]`}>{t('usage.export.form.privateHint')}</p>
            </div>
          </details>
        ) : null}

        <section className="space-y-2">
          <div className={ROW_WRAP}>
            <label className="block space-y-1">
              <span className={FIELD_LABEL}>{t('usage.export.form.historyFrom')}</span>
              <input
                data-usage-export-form-history
                type="datetime-local"
                data-utc-boundary
                value={state.historyInput}
                aria-invalid={invalid === 'usage.export.form.historyInvalid'}
                onChange={(event) => {
                  const ms = fromLocalInput(event.target.value);
                  patch({ historyInput: event.target.value, historyFrom: ms ?? state.historyFrom });
                }}
                className={`${INPUT_BOX} w-56 font-mono text-[12px]`}
              />
            </label>
            <div className="block space-y-1">
              <label htmlFor="usage-export-form-schedule" className={FIELD_LABEL}>{t('usage.export.form.schedule')}</label>
              <SearchableSelect
                id="usage-export-form-schedule"
                triggerData={{ 'data-usage-export-form-schedule': '' }}
                ariaLabel={t('usage.export.form.schedule')}
                value={String(state.scheduleMinutes)}
                onChange={(next) => { patch({ scheduleMinutes: Number(next) as FormState['scheduleMinutes'] }); }}
                options={EXPORT_SCHEDULES.map((minutes) => ({
                  value: String(minutes),
                  label: t(`usage.export.schedule.${minutes}`),
                }))}
                buttonClassName={SELECT}
              />
            </div>
          </div>
          <p data-usage-export-form-boundary className="font-mono text-[11.5px] text-ink-soft tabular-nums">{utcLabel(historyHalfHour)}</p>
          <p className={`${HINT} max-w-[76ch]`}>{t('usage.export.form.historyHint')}</p>
          <Toggle label={t('usage.export.form.ephemeral')} checked={state.includeEphemeral} onChange={(includeEphemeral) => { patch({ includeEphemeral }); }} />
          <p className={`${HINT} max-w-[76ch]`}>{t('usage.export.form.ephemeralHint')}</p>
          <div className="space-y-1.5">
            <span className={FIELD_LABEL}>{t('usage.export.form.excluded')}</span>
            <p className={HINT}>{t('usage.export.form.excludedHint')}</p>
            {workspaces.length > 0 ? (
              <ul data-usage-export-form-excluded className="max-h-44 space-y-1 overflow-y-auto rounded-lg border border-hairline bg-paper px-3 py-2">
                {workspaces.map((workspace) => (
                  <li key={workspace.id}>
                    <Toggle
                      layout="row"
                      label={workspace.name}
                      checked={state.excluded.includes(workspace.id)}
                      onChange={(on) => {
                        patch({ excluded: on ? [...state.excluded, workspace.id] : state.excluded.filter((id) => id !== workspace.id) });
                      }}
                    />
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        </section>

        <section className="space-y-2 border-t border-hairline pt-4">
          <Toggle dataAttr="data-usage-export-form-auto-upload" label={t('usage.export.form.autoUpload')} checked={state.autoUpload} onChange={(autoUpload) => { patch({ autoUpload }); }} />
          <p className={HINT}>{t('usage.export.form.autoUploadHint')}</p>
          {state.autoUpload ? <UsageExportConsentFacts kind={state.kind} privateGrant={state.privateOpen} /> : null}
        </section>
        </fieldset>
        {officialVibe ? (
          <UsageExportVibeConnect
            api={api}
            begin={beginVibeAuth}
            authorizeUpload={state.autoUpload}
            credentialStored={credentialStored}
            accountFingerprint={accountFingerprint}
            disabled={busyNow && busy !== 'auth'}
            onActivity={(active) => { setBusy(active ? 'auth' : null); }}
            onConnected={() => { void onVibeConnected(); }}
            onDisconnect={onDisconnect}
          />
        ) : null}
        <fieldset disabled={busyNow} className="space-y-5">
        <section className="space-y-2 border-t border-hairline pt-4">
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" data-usage-export-form-test disabled={busyNow || seamMissing || needsVibeConnection} onClick={() => void onTest()} className={SECONDARY_BUTTON}>
              {t(busy === 'test' ? 'usage.export.form.testing' : 'usage.export.form.test')}
            </button>
            <button type="submit" data-usage-export-form-preview disabled={busyNow || seamMissing || needsVibeConnection} className={PRIMARY_BUTTON}>
              {t(busy === 'preview' ? 'usage.export.form.previewing' : 'usage.export.form.preview')}
            </button>
          </div>
        </section>

        {preview !== null ? (
          <section className="border-t border-hairline pt-4">
            <UsageExportPreviewBlock
              preview={preview.value}
              stale={stale}
              footer={(
                <div className="space-y-3 border-t border-hairline pt-3">
                  <button
                    type="button"
                    data-usage-export-form-enable
                    disabled={busyNow || stale || seamMissing || !state.autoUpload}
                    onClick={() => void onEnable()}
                    className={PRIMARY_BUTTON}
                  >
                    {t(busy === 'enable' ? 'usage.export.consent.enabling' : 'usage.export.consent.enable')}
                  </button>
                </div>
              )}
            />
          </section>
        ) : null}
        </fieldset>
      </form>
    </SidePanel>
    <ConfirmDialog
      open={confirmDiscard}
      title={t('st.dirty.leaveTitle')}
      body={t('st.dirty.leaveBody')}
      confirmLabel={t('st.dirty.leaveConfirm')}
      cancelLabel={t('st.dirty.stay')}
      tone="danger"
      stacked
      overlayId="usage-export-form-discard"
      onCancel={() => { setConfirmDiscard(false); }}
      onConfirm={() => { setConfirmDiscard(false); onClose(); }}
    />
  </>
  );
}
