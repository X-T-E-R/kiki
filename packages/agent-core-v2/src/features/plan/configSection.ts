import { z } from 'zod';

import { registerConfigSection } from '#/app/config/configSectionContributions';

export const DEFAULT_PLAN_MODE_SECTION = 'defaultPlanMode';
export const PLAN_SECTION = 'plan';

const DEFAULT_PLAN_GATE = 'free' as const;
const DEFAULT_PLAN_ENTER_APPROVAL_TIMEOUT_MS = 60_000;

export const DefaultPlanModeSchema = z.boolean().optional();
export const PlanGateSchema = z.enum(['free', 'gated']);
export const PlanConfigSchema = z.object({
  gate: PlanGateSchema.default(DEFAULT_PLAN_GATE),
  enterApprovalTimeoutMs: z.number().int().min(5000).default(DEFAULT_PLAN_ENTER_APPROVAL_TIMEOUT_MS),
});

export type DefaultPlanMode = z.infer<typeof DefaultPlanModeSchema>;
export type PlanGate = z.infer<typeof PlanGateSchema>;
export type PlanConfig = z.infer<typeof PlanConfigSchema>;

export const DEFAULT_PLAN_CONFIG: PlanConfig = {
  gate: DEFAULT_PLAN_GATE,
  enterApprovalTimeoutMs: DEFAULT_PLAN_ENTER_APPROVAL_TIMEOUT_MS,
};

registerConfigSection(DEFAULT_PLAN_MODE_SECTION, DefaultPlanModeSchema, {
  defaultValue: false,
});
registerConfigSection(PLAN_SECTION, PlanConfigSchema, {
  defaultValue: DEFAULT_PLAN_CONFIG,
});
