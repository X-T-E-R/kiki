import { z } from 'zod';

/** Issued by the executing home. Generation changes when the plugin process restarts. */
export interface PluginInvocation {
  readonly homeId?: string;
  readonly workspaceId?: string;
  readonly sessionId?: string;
  readonly principal: string;
  readonly callId: string;
  readonly generation: string;
  /** Reports a transition in this invocation's scope. A receipt counts cancellations, never physical cleanup. */
  reportControl(event: PluginControlEvent): Promise<PluginControlReceipt>;
}

const epoch = z.string().regex(/^(0|[1-9][0-9]*)$/);
const domains = z.array(z.string().min(1)).min(1);

/** Register a tool's resolved runtime, baseline epoch and actual input domains before dispatch. */
export const pluginControlBindingSchema = z.object({
  runtimeInstance: z.string().min(1), emergencyEpoch: epoch, domains,
}).strict();
export type PluginControlBinding = z.infer<typeof pluginControlBindingSchema>;

export const pluginControlEventSchema = z.object({
  runtimeInstance: z.string().min(1), emergencyEpoch: epoch, latched: z.boolean(), affectedDomains: domains,
}).strict();
export type PluginControlEvent = z.infer<typeof pluginControlEventSchema>;

export interface PluginControlReceipt {
  readonly cancelledCalls: number;
}
