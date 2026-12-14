import { z } from 'zod';

export const CONNECTION_PROTOCOL = 1;

export const connectionIdentitySchema = /* @__PURE__ */ z.object({
  homeId: z.string().uuid(),
  hostId: z.string().min(1).max(128),
  protocol: z.literal(CONNECTION_PROTOCOL),
});
export type ConnectionIdentity = z.infer<typeof connectionIdentitySchema>;
