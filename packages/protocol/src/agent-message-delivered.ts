import { z } from 'zod';

import { isoDateTimeSchema } from './time';

/** Sender-scoped delivery fact, persisted after recipient context flush and mailbox acknowledgement. */
export interface AgentMessageDeliveredEvent {
  readonly type: 'agent_message.delivered';
  readonly messageId: string;
  readonly targetAgentId: string;
  readonly status: 'delivered';
  readonly deliveredAt: string;
}

export const agentMessageDeliveredEventSchema = z.object({
  type: z.literal('agent_message.delivered'),
  messageId: z.string().min(1),
  targetAgentId: z.string().min(1),
  status: z.literal('delivered'),
  deliveredAt: isoDateTimeSchema,
}) satisfies z.ZodType<AgentMessageDeliveredEvent>;
