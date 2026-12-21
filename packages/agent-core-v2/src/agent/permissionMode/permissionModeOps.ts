/* oxlint-disable typescript-eslint/no-unsafe-declaration-merging, eslint-plugin-import/namespace -- Event2 class+payload-interface declaration merging is the sanctioned event-declaration idiom. */
import { z } from 'zod';

import type { PermissionMode } from '#/agent/permissionPolicy/types';
import { Event2 } from '#/app/event/event2';
import { defineState } from '#/state/state';

const permissionSetModeSchema = z.object({
  mode: z.custom<PermissionMode>(),
  source: z.enum(['runtime', 'ambient', 'binding']).optional(),
});

export class PermissionSetMode extends Event2<z.infer<typeof permissionSetModeSchema>> {
  static override readonly type = 'permission.set_mode';
  static override readonly durable = true;
  static override readonly schema = permissionSetModeSchema;
}
export interface PermissionSetMode extends z.infer<typeof permissionSetModeSchema> {}

export const permissionModeKey = defineState('permissionMode', (): PermissionMode => 'auto')
  .replayable({ schema: z.custom<PermissionMode>() })
  .on(PermissionSetMode, (_s, e) => e.mode);

export const permissionModeConfiguredKey = defineState(
  'permissionMode.configured',
  (): boolean => false,
)
  .replayable({ schema: z.custom<boolean>() })
  .on(PermissionSetMode, () => true);

const permissionSetModeCeilingSchema = z.object({
  ceiling: z.custom<PermissionMode>(),
});

export class PermissionSetModeCeiling extends Event2<z.infer<typeof permissionSetModeCeilingSchema>> {
  static override readonly type = 'permission.set_ceiling';
  static override readonly durable = true;
  static override readonly schema = permissionSetModeCeilingSchema;
}
export interface PermissionSetModeCeiling extends z.infer<typeof permissionSetModeCeilingSchema> {}

export const permissionModeCeilingKey = defineState(
  'permissionMode.ceiling',
  (): PermissionMode | null => null,
)
  .replayable({
    schema: z.custom<PermissionMode | null>(),
    migrateMissingFromCheckpoint: (readState) =>
      readState(permissionModeKey) === undefined ? undefined : null,
  })
  .on(PermissionSetModeCeiling, (_s, e) => e.ceiling);

export const permissionModeExternalOverrideKey = defineState(
  'permissionMode.externalOverride',
  (): PermissionMode | null => null,
)
  .replayable({ schema: z.custom<PermissionMode | null>() })
  .on(PermissionSetMode, (previous, event) => event.source === 'runtime' ? event.mode
    : event.source === 'binding' ? null : previous);
