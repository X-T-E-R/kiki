import type { Readable } from 'node:stream';
import { z } from 'zod';

import { abortable, createDeadlineAbortSignal } from '#/_base/utils/abort';
import type { ILogService } from '#/_base/log/log';
import type { IHostProcess, IHostProcessService } from '#/os/interface/hostProcess';

import { DEFAULT_MODEL_ROUTING_SCRIPT_TIMEOUT_MS, type ModelRoutingScriptConfig } from './configSection';

const MAX_ROUTING_SCRIPT_OUTPUT_BYTES = 65_536;

export interface ModelRoutingScriptTargetPayload {
  readonly model: string;
  readonly thinking_effort?: string;
  readonly provider_id?: string;
  readonly max_context_size?: number;
  readonly capabilities?: readonly string[];
  readonly support_efforts?: readonly string[];
}

export interface ModelRoutingScriptInputPayload {
  readonly alias: string;
  readonly strategy: 'script';
  readonly phase: 'admission';
  readonly targets: readonly ModelRoutingScriptTargetPayload[];
  readonly context: {
    readonly session_id?: string;
    readonly agent_id?: string;
    readonly caller_kind?: string;
    readonly current_model?: string;
    readonly estimated_tokens?: number;
    readonly has_media?: boolean;
  };
}

const routingScriptOutputSchema = z.object({
  model: z.string().trim().min(1).optional(),
  order: z.array(z.string().trim().min(1)).optional(),
  thinking_effort: z.string().trim().min(1).optional(),
  reason: z.string().optional(),
});

export type ModelRoutingScriptOutput = z.infer<typeof routingScriptOutputSchema>;

export type ModelRoutingScriptRunResult =
  | { readonly ok: true; readonly output: ModelRoutingScriptOutput }
  | { readonly ok: false; readonly reason: string; readonly exitCode?: number; readonly detail?: string };

/** Runs an owner-configured routing script with JSON stdin/stdout and a bounded timeout. */
export async function runModelRoutingScript(
  processes: IHostProcessService,
  script: ModelRoutingScriptConfig,
  input: ModelRoutingScriptInputPayload,
  signal?: AbortSignal,
  log?: Pick<ILogService, 'warn'>,
): Promise<ModelRoutingScriptRunResult> {
  const timeoutMs = script.timeoutMs ?? DEFAULT_MODEL_ROUTING_SCRIPT_TIMEOUT_MS;
  const deadline = createDeadlineAbortSignal(signal ?? new AbortController().signal, timeoutMs);
  let proc: IHostProcess | undefined;
  try {
    if (deadline.signal.aborted) {
      return { ok: false, reason: deadline.timedOut() ? 'timeout' : 'aborted' };
    }
    proc = await processes.spawn(script.command, script.args ?? [], {
      cwd: script.cwd,
      env: script.env,
      shell: false,
      ownedProcessTree: true,
    });
    if (deadline.signal.aborted) {
      return { ok: false, reason: deadline.timedOut() ? 'timeout' : 'aborted' };
    }
    const stdoutPromise = readBoundedStream(proc.stdout, MAX_ROUTING_SCRIPT_OUTPUT_BYTES);
    const stderrPromise = drainStream(proc.stderr);
    const waitPromise = Promise.all([proc.wait(), stdoutPromise, stderrPromise]);
    stdoutPromise.catch(() => {});
    stderrPromise.catch(() => {});
    waitPromise.catch(() => {});
    proc.stdin.on('error', () => {});
    proc.stdin.end(`${JSON.stringify(input)}\n`);

    const [exitCode, stdout] = await abortable(waitPromise, deadline.signal);
    if (exitCode !== 0) {
      return { ok: false, reason: 'non_zero_exit', exitCode };
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(stdout.trim());
    } catch (error) {
      return {
        ok: false,
        reason: 'invalid_json',
        detail: error instanceof Error ? error.message : String(error),
      };
    }
    const parsed = routingScriptOutputSchema.safeParse(parsedJson);
    if (!parsed.success) {
      return {
        ok: false,
        reason: 'invalid_schema',
        detail: parsed.error.issues.map((issue) => issue.message).join('; '),
      };
    }
    return { ok: true, output: parsed.data };
  } catch (error) {
    if (deadline.timedOut()) {
      return { ok: false, reason: 'timeout' };
    }
    if (signal?.aborted) {
      return { ok: false, reason: 'aborted' };
    }
    return {
      ok: false,
      reason: 'spawn_or_read_error',
      detail: error instanceof Error ? error.message : String(error),
    };
  } finally {
    deadline.clear();
    if (proc !== undefined) {
      try {
        await proc.kill('SIGKILL');
      } catch (cleanupError) {
        log?.warn('Model routing script process kill failed during cleanup', {
          command: script.command,
          error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
        });
      }
      try {
        await proc.dispose();
      } catch (disposeError) {
        log?.warn('Model routing script process dispose failed during cleanup', {
          command: script.command,
          error: disposeError instanceof Error ? disposeError.message : String(disposeError),
        });
      }
    }
  }
}

async function readBoundedStream(stream: Readable, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    bytes += buffer.byteLength;
    if (bytes > maxBytes) {
      throw new Error(`Routing script stdout exceeded ${maxBytes} bytes`);
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function drainStream(stream: Readable): Promise<void> {
  for await (const _ of stream) continue;
}
