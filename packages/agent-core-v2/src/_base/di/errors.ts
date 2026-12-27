import { LedgerDisposedError } from '../lifecycle/errors';
import type { Graph } from './graph';

export const INSTANTIATION_SERVICE_DISPOSED_MESSAGE = 'InstantiationService has been disposed';

export function isDisposedContainerError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current !== undefined; depth++) {
    if (current instanceof LedgerDisposedError) return true;
    if (current instanceof Error) {
      if (
        current.message === INSTANTIATION_SERVICE_DISPOSED_MESSAGE ||
        current.message.includes(INSTANTIATION_SERVICE_DISPOSED_MESSAGE) ||
        (current.message.startsWith("Scope '") && current.message.endsWith("' has been disposed"))
      ) {
        return true;
      }
      current = current.cause;
      continue;
    }
    break;
  }
  return false;
}

export class CyclicDependencyError extends Error {
  readonly path: ReadonlyArray<string>;

  constructor(pathOrGraph: ReadonlyArray<string> | Graph<any>) {
    if (Array.isArray(pathOrGraph)) {
      const path = pathOrGraph as ReadonlyArray<string>;
      super(`Cyclic DI dependency detected: ${path.join(' → ')}`);
      this.path = path;
    } else {
      const graph = pathOrGraph as Graph<any>;
      const cycle = graph.findCycleSlow();
      const detail = cycle ?? `UNABLE to detect cycle, dumping graph:\n${graph.toString()}`;
      super(`cyclic dependency between services: ${detail}`);
      this.path = cycle ? cycle.split(' -> ') : [];
    }
    this.name = 'CyclicDependencyError';
  }
}

export class CascadeConflictError extends Error {
  constructor(
    readonly token: string,
    readonly detail: string,
  ) {
    super(`Cascade conflict resolving '${token}': ${detail}`);
    this.name = 'CascadeConflictError';
  }
}
