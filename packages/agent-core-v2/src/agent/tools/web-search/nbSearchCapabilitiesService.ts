import { createDecorator } from '#/_base/di/instantiation';
import { Service } from '#/_base/di/service';
import { LifecycleScope } from '#/app/scopes';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import { ILogService } from '#/_base/log/log';
import { IAgentContextInjectorService } from '#/agent/contextInjector/contextInjector';
import { IAgentToolPolicyService } from '#/agent/toolPolicy/toolPolicy';
import { INbSearchService } from '#/app/nbSearch/nbSearch';

export const NB_SEARCH_CAPABILITIES_VARIANT = 'nb_search_capabilities';

export interface NbSearchCapabilitiesDisclosure {
  readonly version: 1;
  readonly search?: string;
  readonly fetch?: string;
}

export interface IAgentNbSearchCapabilitiesService {
  readonly _serviceBrand: undefined;
}

export const IAgentNbSearchCapabilitiesService = createDecorator<IAgentNbSearchCapabilitiesService>(
  'agentNbSearchCapabilitiesService',
);

function isValidDisclosure(value: unknown): value is NbSearchCapabilitiesDisclosure {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    record['version'] === 1 &&
    (record['search'] === undefined || typeof record['search'] === 'string') &&
    (record['fetch'] === undefined || typeof record['fetch'] === 'string')
  );
}

/** Formats per-tool nb-search capability sections that changed since the previous disclosure. */
export function formatNbSearchCapabilityDelta(
  previous: NbSearchCapabilitiesDisclosure | undefined,
  next: { readonly search?: string; readonly fetch?: string },
): string | undefined {
  const sections: string[] = [];
  if (next.search !== previous?.search) {
    sections.push(
      next.search === undefined
        ? 'WebSearch capabilities (replaces any earlier WebSearch capability snapshot):\n(none) — WebSearch is no longer active for this caller.'
        : `WebSearch capabilities (replaces any earlier WebSearch capability snapshot):\n${next.search}`,
    );
  }
  if (next.fetch !== previous?.fetch) {
    sections.push(
      next.fetch === undefined
        ? 'FetchURL capabilities (replaces any earlier FetchURL capability snapshot):\n(none) — FetchURL is no longer active for this caller.'
        : `FetchURL capabilities (replaces any earlier FetchURL capability snapshot):\n${next.fetch}`,
    );
  }
  return sections.length === 0 ? undefined : sections.join('\n\n');
}

export class AgentNbSearchCapabilitiesService
  extends Service
  implements IAgentNbSearchCapabilitiesService
{
  declare readonly _serviceBrand: undefined;

  constructor(
    @INbSearchService nbSearch: INbSearchService,
    @IAgentToolPolicyService policy: IAgentToolPolicyService,
    @IAgentContextInjectorService injector: IAgentContextInjectorService,
    @ILogService log: ILogService,
  ) {
    super();
    this._register(
      injector.register<NbSearchCapabilitiesDisclosure>(
        NB_SEARCH_CAPABILITIES_VARIANT,
        async ({ lastDisclosure, step }) => {
          const prev = isValidDisclosure(lastDisclosure) ? lastDisclosure : undefined;
          const hasSearch = policy.isToolActive('WebSearch') && policy.isLocalToolSuppressedByNative?.('WebSearch') !== true;
          const hasFetch = policy.isToolActive('FetchURL') && policy.isLocalToolSuppressedByNative?.('FetchURL') !== true;
          if (!hasSearch && !hasFetch) {
            if (prev === undefined || (prev.search === undefined && prev.fetch === undefined)) {
              return undefined;
            }
            const retracted = formatNbSearchCapabilityDelta(prev, {});
            return retracted === undefined
              ? undefined
              : { content: retracted, disclosure: { version: 1 } };
          }
          try {
            await nbSearch.prepareToolDescriptions();
          } catch (error) {
            step?.signal.throwIfAborted();
            log.warn('failed to prepare nb-search capabilities snapshot', { error });
            if (prev === undefined) return undefined;
            const nextOnError = {
              search: hasSearch ? prev.search : undefined,
              fetch: hasFetch ? prev.fetch : undefined,
            };
            const retracted = formatNbSearchCapabilityDelta(prev, nextOnError);
            return retracted === undefined
              ? undefined
              : {
                  content: retracted,
                  disclosure: {
                    version: 1,
                    search: nextOnError.search,
                    fetch: nextOnError.fetch,
                  },
                };
          }
          step?.signal.throwIfAborted();
          const next = {
            search: hasSearch ? nbSearch.toolDescription('WebSearch') : undefined,
            fetch: hasFetch ? nbSearch.toolDescription('FetchURL') : undefined,
          };
          const content = formatNbSearchCapabilityDelta(prev, next);
          if (content === undefined) return undefined;
          return {
            content,
            disclosure: {
              version: 1,
              search: next.search,
              fetch: next.fetch,
            },
          };
        },
      ),
    );
  }
}

registerScopedService(
  LifecycleScope.Agent,
  IAgentNbSearchCapabilitiesService,
  AgentNbSearchCapabilitiesService,
  ScopeActivation.OnScopeCreated,
  'nbSearch',
);
