import { resolve } from 'node:path';

import { InvalidArgumentError, type Command } from 'commander';

import { resolveKikiHome } from './home';
import { ensureServer, type ServerConnection } from './serve';

export type SeatMode = 'manual' | 'auto' | 'review' | 'yolo';

export interface SeatConnection {
  readonly seatId: string;
  readonly sessionId: string;
  readonly delegationToken: string;
  readonly principal: string;
  readonly workspace: string;
  readonly mode: SeatMode;
  readonly profile?: string;
  readonly model?: string;
  readonly thinking?: string;
}

interface SeatCreateOptions {
  readonly workspace: string;
  readonly principal: string;
  readonly mode?: SeatMode;
  readonly agent?: string;
  readonly model?: string;
  readonly thinking?: string;
  readonly home?: string;
  readonly json?: boolean;
}

export function registerSeatCommand(program: Command): Command {
  const seat = program.command('seat').description('Create, list, revoke, or install external delegation seats.');
  seat
    .command('create')
    .description('Create an external delegation seat bound to a workspace and principal.')
    .requiredOption('--workspace <dir>')
    .requiredOption('--principal <name>')
    .option('--mode <mode>', 'Permission mode for the seat (default: manual; the kiki-cli principal inherits the host default permission mode).', parseMode)
    .option('--agent <profile>', 'Agent profile for the seat main agent; fixed when the seat is first created.')
    .option('--model <alias>')
    .option('--thinking <effort>')
    .option('--home <dir>')
    .option('--json')
    .action(async (options: SeatCreateOptions) => {
      const result = await createSeat({ ...options, profile: options.agent });
      process.stdout.write(`${JSON.stringify(result, null, options.json === true ? 0 : 2)}\n`);
    });

  seat
    .command('list')
    .description('List external delegation seats in this home.')
    .option('--home <dir>')
    .option('--json')
    .action(async (options: { readonly home?: string; readonly json?: boolean }) => {
      const connection = await ensureServer({ homeDir: resolveKikiHome(options.home) });
      const seats = await daemonRequest<readonly Omit<SeatConnection, 'delegationToken'>[]>(
        connection,
        'GET',
        '/api/external-delegation/seats',
      );
      process.stdout.write(`${JSON.stringify(seats, null, options.json === true ? 0 : 2)}\n`);
    });

  seat
    .command('revoke <seatId>')
    .description('Revoke one external delegation seat by id.')
    .option('--home <dir>')
    .option('--json')
    .action(async (seatId: string, options: { readonly home?: string; readonly json?: boolean }) => {
      const connection = await ensureServer({ homeDir: resolveKikiHome(options.home) });
      const revoked = await daemonRequest<Omit<SeatConnection, 'delegationToken'>>(
        connection,
        'DELETE',
        `/api/external-delegation/seats/${encodeURIComponent(seatId)}`,
      );
      process.stdout.write(`${JSON.stringify(revoked, null, options.json === true ? 0 : 2)}\n`);
    });
  return seat;
}

export async function createSeat(input: {
  readonly workspace: string;
  readonly principal: string;
  readonly mode?: SeatMode;
  readonly profile?: string;
  readonly model?: string;
  readonly thinking?: string;
  readonly home?: string;
}): Promise<SeatConnection> {
  const workspace = resolve(input.workspace);
  const connection = await ensureServer({ homeDir: resolveKikiHome(input.home), workspace });
  return createSeatOnConnection(connection, { ...input, workspace });
}

export function createSeatOnConnection(
  connection: ServerConnection,
  input: {
    readonly workspace: string;
    readonly principal: string;
    readonly mode?: SeatMode;
    readonly profile?: string;
    readonly model?: string;
    readonly thinking?: string;
  },
): Promise<SeatConnection> {
  return daemonRequest<SeatConnection>(
    connection,
    'POST',
    '/api/external-delegation/seats',
    {
      workspace: input.workspace,
      principal: input.principal,
      mode: input.mode,
      profile: input.profile,
      model: input.model,
      thinking: input.thinking,
    },
  );
}

export function resolveSeatOnConnection(
  connection: ServerConnection,
  input: { readonly workspace: string; readonly principal: string },
): Promise<SeatConnection | null> {
  return daemonRequest<SeatConnection | null>(
    connection,
    'POST',
    '/api/external-delegation/seats:resolve',
    input,
  );
}

export async function daemonRequest<T>(
  connection: ServerConnection,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  body?: unknown,
): Promise<T> {
  const headers: Record<string, string> = { authorization: `Bearer ${connection.token}` };
  const request: RequestInit = { method, headers };
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    request.body = JSON.stringify(body);
  }
  const response = await fetch(`${connection.url}${path}`, request);
  const envelope = await response.json() as {
    readonly code: number;
    readonly msg: string;
    readonly data: T;
  };
  if (!response.ok || envelope.code !== 0) throw new Error(envelope.msg);
  return envelope.data;
}

export function parseMode(value: string): SeatMode {
  if (value === 'manual' || value === 'auto' || value === 'review' || value === 'yolo') return value;
  throw new InvalidArgumentError(`Invalid permission mode ${JSON.stringify(value)}; expected one of manual, auto, review, or yolo.`);
}
