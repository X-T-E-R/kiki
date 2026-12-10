import { z } from 'zod';
import { pluginImServiceDeskSchema } from '@kiki/plugin-sdk/im';
import {
  imInstanceViewSchema as baseInstanceViewSchema,
  imSessionSnapshotSchema as baseSnapshotSchema,
} from '@nb-corp/im-bridge-core/imSession';

export * from '@nb-corp/im-bridge-core/imSession';

const policy = pluginImServiceDeskSchema.shape;
const template = policy.autoBind.unwrap().shape;
export const imServiceDeskSchema = z.strictObject({
  auto_bind: z.strictObject({
    persona_id: z.string().min(1).optional(),
    workspace: template.workspace,
    private: template.private,
    binding_scope: template.bindingScope,
    group_policy: template.groupPolicy,
  }).refine((value) => value.persona_id !== undefined || value.workspace !== undefined, {
    path: ['persona_id'], message: 'Set persona_id or workspace.',
  }).optional(),
  commands: policy.commands,
  replies: policy.replies,
  mobile_interactions: policy.mobileInteractions,
});
export type ImServiceDesk = z.infer<typeof imServiceDeskSchema>;

const deskFields = {
  service_desk: imServiceDeskSchema.optional(),
  service_desk_source: z.enum(['adapter', 'instance']).optional(),
};
export const imInstanceViewSchema: ReturnType<typeof baseInstanceViewSchema.extend<typeof deskFields>> = baseInstanceViewSchema.extend(deskFields);
export type ImInstanceView = z.infer<typeof imInstanceViewSchema>;

export const imSessionSnapshotSchema: ReturnType<typeof baseSnapshotSchema.extend<{ instances: ReturnType<typeof imInstanceViewSchema.array> }>> =
  baseSnapshotSchema.extend({ instances: imInstanceViewSchema.array() });
export type ImSessionSnapshot = z.infer<typeof imSessionSnapshotSchema>;
