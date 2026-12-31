import { useState } from 'react';
import type { DecisionConnectionPreset } from '@kiki/session-core/settings';

import { useI18n } from '../i18n';
import { PresetGrid } from './PresetGrid';
import { CatalogImportPicker } from './settings/CatalogImportCard';
import type { ProviderPreset, ProviderWireType } from './providerPresets';

export type ConnectionSource = 'directory' | 'manual';

export function ConnectionMethodPicker({ onPickApi, onPickDecision, onImported, configuredIds, dense = false }: {
  onPickApi: (preset: ProviderPreset | null, protocol?: ProviderWireType) => void;
  onPickDecision?: (presetId: DecisionConnectionPreset['id']) => void;
  onImported?: () => Promise<void> | void;
  configuredIds?: ReadonlySet<string>;
  dense?: boolean;
}) {
  const { t } = useI18n();
  const [source, setSource] = useState<ConnectionSource>(dense ? 'manual' : 'directory');
  const sources: readonly { id: ConnectionSource; label: string }[] = [
    { id: 'directory', label: t('st.connect.sourceDirectory') },
    { id: 'manual', label: t('st.connect.sourceManual') },
  ];
  return (
    <div className="space-y-3" data-connection-method-picker data-connection-method="api">
      <div role="tablist" aria-label={t('st.connect.serviceAria')} data-connection-source={source}
        className="flex gap-1 border-b border-hairline">
        {sources.map((candidate) => (
          <button key={candidate.id} type="button" role="tab" aria-selected={source === candidate.id}
            data-connection-source-choice={candidate.id}
            onClick={() => { setSource(candidate.id); }}
            className={`-mb-px min-h-8 border-b-2 px-3 py-1.5 text-[12px] transition-colors pointer-coarse:min-h-11 ${
              source === candidate.id ? 'border-ink text-ink' : 'border-transparent text-ink-soft hover:text-ink'}`}
          >
            {candidate.label}
          </button>
        ))}
      </div>
      {source === 'directory' ? (
        <CatalogImportPicker configuredIds={configuredIds ?? new Set<string>()} onImported={async () => { await onImported?.(); }} />
      ) : (
        <PresetGrid dense={dense} onPick={onPickApi} onPickDecision={onPickDecision} />
      )}
    </div>
  );
}
