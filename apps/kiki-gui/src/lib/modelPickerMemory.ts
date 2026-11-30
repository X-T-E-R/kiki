import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { activeSpace, spaceStorage } from './spaceStorage';

const KEY = 'kiki.modelPicker';
const listeners = new Set<() => void>();
const notify = () => { for (const listener of listeners) listener(); };
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  if (typeof window !== 'undefined') window.addEventListener('storage', listener);
  return () => {
    listeners.delete(listener);
    if (typeof window !== 'undefined') window.removeEventListener('storage', listener);
  };
};

interface Memory { limit: number; recent: string[] }

function parseEntries(raw: string | null): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(raw ?? '{}');
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, string>;
    }
  } catch { /* Treat corrupted device storage as empty and recover on next write. */ }
  return {};
}

export function parseModelPickerMemory(raw: string | null): Memory {
  try {
    const value = JSON.parse(raw ?? '{}') as Partial<Memory> | null;
    if (value === null || typeof value !== 'object') return { limit: 10, recent: [] };
    return {
      limit: typeof value.limit === 'number' && Number.isFinite(value.limit) ? Math.max(1, Math.min(30, Math.round(value.limit))) : 10,
      recent: Array.isArray(value.recent) ? [...new Set(value.recent.filter((id): id is string => typeof id === 'string' && id !== ''))].slice(0, 30) : [],
    };
  } catch { return { limit: 10, recent: [] }; }
}

export function useModelPickerMemory(connection?: { connectionId?: string | null; scopeId?: string | null } | null) {
  const scope = JSON.stringify([connection?.connectionId ?? 'local', connection?.scopeId ?? '']);
  const homeId = activeSpace()?.homeId;
  const storage = useMemo(() => spaceStorage.capture(), [homeId]);
  const read = useCallback(() => {
    const entry = parseEntries(storage.getItem(KEY))[scope];
    return typeof entry === 'string' ? entry : null;
  }, [scope, storage]);
  const raw = useSyncExternalStore(subscribe, read, () => null);
  const memory = useMemo(() => parseModelPickerMemory(raw), [raw]);
  const write = useCallback((change: (value: Memory) => Memory) => {
    try {
      const entries = parseEntries(storage.getItem(KEY));
      const existing = typeof entries[scope] === 'string' ? entries[scope] : null;
      entries[scope] = JSON.stringify(change(parseModelPickerMemory(existing)));
      storage.setItem(KEY, JSON.stringify(entries));
      notify();
    } catch { /* A blocked device store must not reject a model switch. */ }
  }, [scope, storage]);
  const record = useCallback((id: string) => {
    if (id !== '') {
      write((value) => ({ ...value, recent: [id, ...value.recent.filter((item) => item !== id)].slice(0, 30) }));
    }
  }, [write]);
  const setLimit = useCallback((limit: number) => {
    write((value) => ({ ...value, limit: Number.isFinite(limit) ? Math.max(1, Math.min(30, Math.round(limit))) : 10 }));
  }, [write]);
  return { ...memory, record, setLimit };
}
