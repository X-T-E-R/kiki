import type { PermissionMode } from '#/agent/permissionPolicy/types';
import { Error2, ErrorCodes } from '#/errors';

export const EXTERNAL_PERMISSION_CEILING_ENV = 'KIKI_EXTERNAL_PERMISSION_CEILING';

export function asPermissionMode(value: unknown): PermissionMode | undefined {
  return value === 'manual' || value === 'auto' || value === 'review' || value === 'yolo' ? value : undefined;
}

/**
 * Resolves the permission ceiling applied to externally delegated turns.
 * Precedence: a valid `KIKI_EXTERNAL_PERMISSION_CEILING` env value wins (an invalid one throws),
 * then the host's configured default permission mode, then fail-closed `manual`.
 */
export function resolveExternalPermissionCeiling(
  getEnv: (name: string) => string | undefined,
  hostDefault?: unknown,
): PermissionMode {
  const raw = getEnv(EXTERNAL_PERMISSION_CEILING_ENV)?.trim();
  if (raw === undefined || raw === '') {
    return asPermissionMode(hostDefault) ?? 'manual';
  }
  const mode = asPermissionMode(raw);
  if (mode !== undefined) return mode;
  throw new Error2(
    ErrorCodes.VALIDATION_FAILED,
    `${EXTERNAL_PERMISSION_CEILING_ENV} must be one of manual, auto, review, or yolo, got ${JSON.stringify(raw)}.`,
    { details: { value: raw } },
  );
}
