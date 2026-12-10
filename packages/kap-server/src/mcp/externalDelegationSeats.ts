import { randomBytes, timingSafeEqual } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { platform } from 'node:os';
import { join, normalize, resolve } from 'node:path';

import {
  DEFAULT_AGENT_PROFILE_NAME,
  IConfigService,
  ISessionExternalDelegationProvisionStore,
  type PermissionMode,
  type Scope,
} from '@kiki/agent-core-v2';
import { asPermissionMode } from '@kiki/agent-core-v2/session/externalDelegation/permissionCeiling';
import { ulid } from 'ulid';
import { z } from 'zod';

import { withSessionOperation } from '../lib/sessionOperationLease';
import { readPrivateFile, writePrivateFile } from '../services/auth/privateFiles';
import { ensureExternalDelegationSeatSession } from './externalDelegationAuthority';

const KIKI_CLI_PRINCIPAL = 'kiki-cli';

const seatSchema = z.object({
  seatId: z.string().min(1),
  sessionId: z.string().min(1),
  principal: z.string().min(1),
  workspace: z.string().min(1),
  mode: z.enum(['manual', 'auto', 'review', 'yolo']),
  modeSource: z.enum(['explicit', 'inherited']).optional(),
  profile: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  thinking: z.string().min(1).optional(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
}).strict();

const documentSchema = z.object({
  version: z.literal(2),
  seats: z.array(seatSchema),
}).strict();

type ExternalDelegationSeatRecord = z.infer<typeof seatSchema>;

export type ExternalDelegationSeatView = ExternalDelegationSeatRecord;

export type ExternalDelegationSeat = ExternalDelegationSeatView & {
  readonly delegationToken: string;
};

export interface ExternalDelegationMcpSeat {
  readonly seatId: string;
  readonly principalId: string;
  readonly sessionId: string;
  readonly delegationToken: string;
  readonly workspacePath: string;
}

export class ExternalDelegationSeatManager {
  private readonly filePath: string;
  private mutation = Promise.resolve();

  constructor(
    private readonly core: Scope,
    homeDir: string,
    private readonly onWorkspaceServed: (workspace: string) => void | Promise<void>,
  ) {
    this.filePath = join(homeDir, 'server', 'external-delegation-seats.json');
  }

  create(input: {
    readonly workspace: string;
    readonly principal: string;
    readonly mode?: PermissionMode;
    readonly profile?: string;
    readonly model?: string;
    readonly thinking?: string;
  }): Promise<ExternalDelegationSeat> {
    return this.serialize(async () => {
      const workspace = normalize(await realpath(resolve(input.workspace)));
      const document = await this.read();
      const existingIndex = document.seats.findIndex(
        (seat) => pathKey(seat.workspace) === pathKey(workspace) && seat.principal === input.principal,
      );
      const existing = existingIndex === -1 ? undefined : document.seats[existingIndex];
      const now = Date.now();
      const requested = this.resolveRequestedMode(input, existing);
      const seat: ExternalDelegationSeatRecord = existing ?? {
        seatId: `seat_${ulid()}`,
        sessionId: `session_seat_${ulid()}`,
        principal: input.principal,
        workspace,
        mode: requested.mode,
        modeSource: requested.modeSource,
        profile: input.profile,
        model: input.model,
        thinking: input.thinking,
        createdAt: now,
        updatedAt: now,
      };
      if (existing !== undefined && input.profile !== undefined && input.profile !== (existing.profile ?? DEFAULT_AGENT_PROFILE_NAME)) {
        throw new Error('External delegation seat main agent profile cannot change.');
      }
      const existingProvision = existing === undefined
        ? undefined
        : await this.readSeatProvision(seat.sessionId);
      if (
        existing !== undefined &&
        (existingProvision === undefined || existingProvision.principalId !== seat.principal)
      ) {
        throw new Error('External delegation seat provision is unavailable.');
      }
      const delegationToken = existingProvision?.delegationToken
        ?? randomBytes(32).toString('base64url');
      const provisioned = await ensureExternalDelegationSeatSession(this.core, {
        sessionId: seat.sessionId,
        workspacePath: workspace,
        principalId: seat.principal,
        delegationToken,
        profileName: input.profile ?? seat.profile,
        modelAlias: input.model ?? seat.model,
        thinkingEffort: input.thinking ?? seat.thinking,
        permissionMode: requested.mode,
        title: input.principal,
      });
      const updated: ExternalDelegationSeatRecord = {
        ...seat,
        workspace: provisioned.workspacePath,
        mode: provisioned.permissionMode,
        modeSource: requested.modeSource,
        profile: provisioned.profileName ?? seat.profile,
        model: provisioned.modelAlias,
        thinking: provisioned.thinkingEffort,
        updatedAt: now,
      };
      if (existingIndex === -1) document.seats.push(updated);
      else document.seats[existingIndex] = updated;
      await this.write(document);
      await this.onWorkspaceServed(updated.workspace);
      return { ...updated, delegationToken };
    });
  }

  find(input: {
    readonly workspace: string;
    readonly principal: string;
  }): Promise<ExternalDelegationSeat | undefined> {
    return this.serialize(async () => {
      const workspace = normalize(await realpath(resolve(input.workspace)));
      const document = await this.read();
      const seat = document.seats.find((candidate) =>
        pathKey(candidate.workspace) === pathKey(workspace) && candidate.principal === input.principal,
      );
      if (seat === undefined) return undefined;
      const provision = await this.readSeatProvision(seat.sessionId);
      if (provision === undefined || provision.principalId !== seat.principal) {
        throw new Error('External delegation seat provision is unavailable.');
      }
      return { ...toView(seat), delegationToken: provision.delegationToken };
    });
  }

  async list(): Promise<readonly ExternalDelegationSeatView[]> {
    const document = await this.read();
    return document.seats.map(toView);
  }

  revoke(seatId: string): Promise<ExternalDelegationSeatView | undefined> {
    return this.serialize(async () => {
      const document = await this.read();
      const index = document.seats.findIndex((seat) => seat.seatId === seatId);
      if (index === -1) return undefined;
      const seat = document.seats[index]!;
      await withSessionOperation(this.core, seat.sessionId, async (session) => {
        if (session === undefined) throw new Error('External delegation seat Session is unavailable.');
        await session.accessor.get(ISessionExternalDelegationProvisionStore).revoke();
      });
      document.seats.splice(index, 1);
      await this.write(document);
      return toView(seat);
    });
  }

  async resolve(
    sessionId: string,
    token: string,
  ): Promise<{
    readonly seatId: string;
    readonly principalId: string;
    readonly sessionId: string;
    readonly workspacePath: string;
  } | undefined> {
    const document = await this.read();
    const seat = document.seats.find((candidate) => candidate.sessionId === sessionId);
    if (seat === undefined) return undefined;
    const provision = await this.readSeatProvision(sessionId);
    if (
      provision === undefined ||
      provision.principalId !== seat.principal ||
      !tokenMatches(token, provision.delegationToken)
    ) {
      return undefined;
    }
    return {
      seatId: seat.seatId,
      principalId: provision.principalId,
      sessionId: seat.sessionId,
      workspacePath: seat.workspace,
    };
  }

  async resolveBearer(bearer: string): Promise<ExternalDelegationMcpSeat | undefined> {
    const document = await this.read();
    for (const seat of document.seats) {
      const provision = await this.readSeatProvision(seat.sessionId);
      if (
        provision !== undefined &&
        provision.principalId === seat.principal &&
        tokenMatches(bearer, provision.delegationToken)
      ) {
        return {
          seatId: seat.seatId,
          principalId: seat.principal,
          sessionId: seat.sessionId,
          delegationToken: provision.delegationToken,
          workspacePath: seat.workspace,
        };
      }
    }
    return undefined;
  }

  private resolveRequestedMode(
    input: { readonly principal: string; readonly mode?: PermissionMode },
    existing: ExternalDelegationSeatRecord | undefined,
  ): { readonly mode: PermissionMode; readonly modeSource: 'explicit' | 'inherited' } {
    if (input.mode !== undefined) return { mode: input.mode, modeSource: 'explicit' };
    if (existing === undefined || existing.modeSource === 'inherited') {
      return { mode: this.inheritedDefaultMode(input.principal), modeSource: 'inherited' };
    }
    if (existing.modeSource === 'explicit') return { mode: existing.mode, modeSource: 'explicit' };
    if (input.principal === KIKI_CLI_PRINCIPAL) {
      return { mode: this.inheritedDefaultMode(input.principal), modeSource: 'inherited' };
    }
    return { mode: existing.mode, modeSource: 'explicit' };
  }

  private inheritedDefaultMode(principal: string): PermissionMode {
    if (principal !== KIKI_CLI_PRINCIPAL) return 'manual';
    return asPermissionMode(this.core.accessor.get(IConfigService).get<unknown>('defaultPermissionMode')) ?? 'manual';
  }

  private async read(): Promise<{ version: 2; seats: ExternalDelegationSeatRecord[] }> {
    try {
      return documentSchema.parse(JSON.parse((await readPrivateFile(this.filePath)).toString('utf8')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 2, seats: [] };
      throw error;
    }
  }

  private write(document: { version: 2; seats: ExternalDelegationSeatRecord[] }): Promise<void> {
    return writePrivateFile(this.filePath, JSON.stringify(document));
  }

  private async readSeatProvision(sessionId: string) {
    return withSessionOperation(this.core, sessionId, async (session) => {
      const provision = await session?.accessor.get(ISessionExternalDelegationProvisionStore).read();
      return provision?.version === 2 ? provision : undefined;
    });
  }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const result = this.mutation.then(work);
    this.mutation = result.then(() => undefined, () => undefined);
    return result;
  }
}

function toView(seat: ExternalDelegationSeatRecord): ExternalDelegationSeatView {
  return {
    seatId: seat.seatId,
    sessionId: seat.sessionId,
    principal: seat.principal,
    workspace: seat.workspace,
    mode: seat.mode,
    modeSource: seat.modeSource,
    profile: seat.profile,
    model: seat.model,
    thinking: seat.thinking,
    createdAt: seat.createdAt,
    updatedAt: seat.updatedAt,
  };
}

function pathKey(value: string): string {
  const normalized = normalize(value);
  return platform() === 'win32' ? normalized.toLocaleLowerCase('en-US') : normalized;
}

function tokenMatches(candidate: string, expected: string): boolean {
  const a = Buffer.from(candidate);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
