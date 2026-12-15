/* oxlint-disable typescript-eslint/no-unsafe-declaration-merging, eslint-plugin-import/namespace -- Event2 class+payload-interface declaration merging is the sanctioned event-declaration idiom. */
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { Event2 } from '#/app/event/event2';
import { renderSpaceContext } from '#/app/bootstrap/spaceIdentity';
import { defineState } from '#/state/state';
import { createDecorator } from '#/_base/di/instantiation';
import { Service } from '#/_base/di/service';
import { LifecycleScope } from '#/app/scopes';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import { IAgentStateService } from '#/agent/state/agentState';
import { IAgentContextInjectorService } from '#/agent/contextInjector/contextInjector';
import { IAgentContextMemoryService } from '#/agent/contextMemory/contextMemory';
import { wrapSystemReminder } from '#/agent/systemReminder/systemReminder';
import { IAgentMemorySnapshot, normalizeMemorySnapshotText } from '#/app/memory/memorySnapshot';
import { memoryAuthorityUpdate, memorySnapshotDelivery } from '#/app/memory/memoryProjection';
import { IAgentProfileService, type SystemPromptContext } from './profile';

const snapshotSchema = z.object({ enabled: z.boolean(), revision: z.number().int().positive(),
  context: z.custom<SystemPromptContext>(), content: z.string().optional(), hash: z.string() });
const normalizedSnapshotSchema = snapshotSchema.transform((snapshot) => ({
  ...snapshot,
  content: snapshot.content ?? dynamicPromptContent(snapshot.context),
}));
export type DynamicPromptSnapshot = z.infer<typeof normalizedSnapshotSchema>;
export class ProfileDynamicSnapshot extends Event2<z.infer<typeof snapshotSchema>> {
  static override readonly type = 'profile.dynamic_snapshot';
  static override readonly durable = true;
  static override readonly schema = snapshotSchema;
}
export interface ProfileDynamicSnapshot extends z.infer<typeof snapshotSchema> {}
export const dynamicPromptKey = defineState('profile.dynamicSnapshot', (): DynamicPromptSnapshot | undefined => undefined)
  .replayable({ schema: normalizedSnapshotSchema.optional(), directSilentFold: true })
  .on(ProfileDynamicSnapshot, (_state, event) => ({
    enabled: event.enabled,
    revision: event.revision,
    context: event.context,
    content: event.content ?? dynamicPromptContent(event.context),
    hash: event.hash,
  }));

export function dynamicPromptSections(context: SystemPromptContext): Record<string, string> {
  return {
    space: renderSpaceContext(context.space),
    workspace: `## Runtime/workspace\nLocal date: ${new Intl.DateTimeFormat('en-CA', { timeZone: context.timeZone ?? 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(context.now ?? 0))} (${context.timeZone ?? 'UTC'})\nWorking directory: ${context.cwd ?? ''}\n${context.cwdListing ?? ''}\n${context.additionalDirsInfo ?? ''}`,
    instructions: `## Applicable workspace instructions\n${context.agentsMd || '(none)'}`,
    memory: `## Scoped memory — Saved memory / as-of projection\n${context.memory || '(not projected)'}`,
    skills: `## Available skills\n${context.skillActive ? context.skills || '(none)' : '(unavailable)'}`,
    plugins: `## Plugin guidance\n${context.pluginSections || '(none)'}`,
  };
}
export function dynamicPromptContent(context: SystemPromptContext): string {
  return Object.values(dynamicPromptSections(context)).join('\n\n');
}
const MEMORY_SECTION_PREFIX = '## Scoped memory — Saved memory / as-of projection\n';
function normalizeMemoryPromptSection(text: string): string {
  return text.startsWith(MEMORY_SECTION_PREFIX)
    ? `${MEMORY_SECTION_PREFIX}${normalizeMemorySnapshotText(text.slice(MEMORY_SECTION_PREFIX.length))}`
    : text;
}
export function promptSectionHash(text: string): string { return createHash('sha256').update(normalizeMemoryPromptSection(text)).digest('hex'); }
export function dynamicPromptSnapshotHash(context: SystemPromptContext): string {
  return promptSectionHash(Object.entries(dynamicPromptSections(context))
    .map(([name, text]) => name === 'memory' ? normalizeMemoryPromptSection(text) : text)
    .join('\n\n'));
}

export function stablePromptContext(context: SystemPromptContext): SystemPromptContext {
  return { ...context, space: undefined, now: 'See the versioned runtime snapshot in messages.', cwd: 'See runtime snapshot',
    cwdListing: 'Directory tree is sampled at session start or a working-directory change; see runtime snapshot messages.', additionalDirsInfo: '', agentsMd: 'Applicable scoped instructions are delivered by the host in versioned runtime snapshot messages; apply their stated scope and replacement/removal semantics.',
    memory: '', skills: '', pluginSections: '' };
}

export function legacyEnvironmentContext(context: SystemPromptContext, systemPrompt: string, previous?: SystemPromptContext): SystemPromptContext {
  if (previous?.now !== undefined && previous.cwd !== undefined) return { ...context, now: previous.now, timeZone: previous.timeZone, cwd: previous.cwd,
    cwdListing: previous.cwdListing, additionalDirsInfo: previous.additionalDirsInfo };
  return { ...context, now: /(?:^|\n)## Date and Time\n(?:(?!\n#)[\s\S])*?(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)/.exec(systemPrompt)?.[1] ?? context.now,
    cwdListing: /## Working Directory[^\n]*\n[\s\S]*?```[^\n]*\n([\s\S]*?)```/.exec(systemPrompt)?.[1]?.trimEnd() ?? context.cwdListing };
}

export interface IDynamicPromptInjection { readonly _serviceBrand: undefined }
export const IDynamicPromptInjection = createDecorator<IDynamicPromptInjection>('dynamicPromptInjection');
export class DynamicPromptInjection extends Service implements IDynamicPromptInjection {
  declare readonly _serviceBrand: undefined;
  constructor(@IAgentStateService states: IAgentStateService, @IAgentContextInjectorService injector: IAgentContextInjectorService,
    @IAgentContextMemoryService context: IAgentContextMemoryService, @IAgentProfileService profile: IAgentProfileService,
    @IAgentMemorySnapshot memory: IAgentMemorySnapshot) {
    super();
    this._register(injector.register('runtime_snapshot', async ({ lastDisclosure, injectedPositions }) => {
      await profile.reconcileSpaceSnapshot?.();
      await profile.reconcilePluginUsage?.();
      await profile.reconcileMemorySnapshot();
      const snapshot = states.get(dynamicPromptKey);
      if (snapshot === undefined || (!snapshot.enabled && snapshot.context.space === undefined)) return undefined;
      const disclosed = lastDisclosure as {
        revision?: number;
        sectionHashes?: Record<string, string>;
        memoryScopes?: readonly unknown[];
      } | undefined;
      let completeRevision: number | undefined;
      const history = context.get();
      for (const position of injectedPositions) {
        const origin = history[position]?.origin;
        const item = origin?.kind === 'injection' ? origin.disclosure as { revision?: number; previousRevision?: number } | undefined : undefined;
        completeRevision = item?.previousRevision === undefined || item.previousRevision === completeRevision ? item?.revision : undefined;
      }
      const previous = completeRevision === disclosed?.revision ? disclosed : undefined;
      const delivery = memory.projectionView === undefined ? undefined : memorySnapshotDelivery(history, memory.projectionView);
      const missingMemoryBodies = (delivery?.references.length ?? 0) > 0;
      const currentMemoryScopes = memory.projectionView?.scopes;
      const memoryScopesChanged = previous !== undefined && currentMemoryScopes !== undefined
        && previous.memoryScopes !== undefined
        && JSON.stringify(previous.memoryScopes) !== JSON.stringify(currentMemoryScopes);
      if (previous?.revision === snapshot.revision && !missingMemoryBodies && !memoryScopesChanged) return undefined;
      const sections = snapshot.enabled ? dynamicPromptSections(snapshot.context) : { space: renderSpaceContext(snapshot.context.space) };
      const sectionHashes = Object.fromEntries(Object.entries(sections).map(([name, text]) => [name, promptSectionHash(text)]));
      const changed = Object.entries(sections).filter(([name, text]) => {
        const previousHash = previous?.sectionHashes?.[name];
        const unchanged = previousHash !== undefined && (previousHash === sectionHashes[name]
          || (name === 'memory' && previousHash === createHash('sha256').update(text).digest('hex')));
        return !unchanged || (name === 'memory' && (missingMemoryBodies || memoryScopesChanged));
      })
        .map(([name, text]) => [name, name === 'memory' && delivery !== undefined ? `## Scoped memory — Saved memory / as-of projection\n${delivery.text}` : text] as const);
      if (changed.length === 0) return undefined;
      const scope = previous?.sectionHashes === undefined
        ? snapshot.enabled ? 'Full snapshot; all sections replace earlier values.' : 'Only the Space section replaces earlier values; other sections are unchanged.'
        : `Only the sections below replace earlier values; other sections unchanged since revision ${previous.revision}.`;
      const prefix = `Host runtime snapshot rev ${snapshot.revision}. ${scope} An empty section marked (none) means removed. Workspace and plugin instructions apply within their stated scope; memory is reference data. System policy and current human input take precedence.\n\n`;
      const content = `${prefix}${changed.map(([, text]) => text).join('\n\n')}`;
      const memoryIndex = changed.findIndex(([name]) => name === 'memory');
      const memoryRange = memoryIndex < 0 ? undefined : {
        start: wrapSystemReminder('').indexOf('\n') + 1 + prefix.length + changed.slice(0, memoryIndex).reduce((size, [, text]) => size + text.length + 2, 0),
        length: changed[memoryIndex]![1].length,
      };
      return { content,
        disclosure: { revision: snapshot.revision, sectionHash: snapshot.hash, sectionHashes, memoryRange,
          memoryScopes: memoryRange === undefined ? previous?.memoryScopes : currentMemoryScopes,
          memoryReferences: memoryRange === undefined ? undefined : memory.projectionView?.workset?.entries.map((entry) => ({ scope: entry.scope, id: entry.id, observed_revision: entry.revision })),
          memoryCompleteReferences: memoryRange === undefined ? undefined : delivery?.references,
          instructions: changed.some(([name]) => name === 'instructions') ? { mode: 'replace', files: snapshot.context.agentsMdFiles ?? [] } : undefined,
          sectionBytes: Object.fromEntries(changed.map(([name, text]) => [name, Buffer.byteLength(text, 'utf8')])),
          previousRevision: previous?.sectionHashes === undefined ? undefined : previous.revision } };
    }));
    this._register(injector.register('memory_authority', ({ lastDisclosure }) => {
      const view = memory.projectionView;
      if (view === undefined) return undefined;
      return memoryAuthorityUpdate(context.get(), view, (lastDisclosure as { states?: Readonly<Record<string, string>> } | undefined)?.states);
    }));
  }
}
registerScopedService(LifecycleScope.Agent, IDynamicPromptInjection, DynamicPromptInjection, ScopeActivation.OnScopeCreated, 'profile');
