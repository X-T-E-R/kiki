import { CoreErrors } from './codes';
import type { ErrorCode } from '#/errors';

export class ExpectedError extends Error {
  readonly isExpected = true;
}

export class ErrorNoTelemetry extends Error {
  constructor(message?: string) {
    super(message);
    this.name = 'CodeExpectedError';
  }

  static fromError(error: Error): ErrorNoTelemetry {
    const wrapped = new ErrorNoTelemetry(error.message);
    wrapped.stack = error.stack;
    return wrapped;
  }

  static isErrorNoTelemetry(error: unknown): error is ErrorNoTelemetry {
    return error instanceof Error && error.name === 'CodeExpectedError';
  }
}

export class BugIndicatingError extends Error {
  constructor(message?: string) {
    super(message ?? 'An unexpected bug occurred.');
    this.name = 'BugIndicatingError';
  }
}

export interface Error2Options {
  readonly details?: Readonly<Record<string, unknown>>;
  readonly cause?: unknown;
  readonly name?: string;
}

export class Error2 extends Error {
  readonly code: ErrorCode;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(code: ErrorCode, message: string, options?: Error2Options) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = options?.name ?? 'Error2';
    this.code = code;
    this.details = options?.details;
  }
}

const attachedErrorDetails = new WeakMap<object, Readonly<Record<string, unknown>>>();
const opaqueCauseBoundaries = new WeakSet<Error2>();

/** Marks an `Error2` so `unwrapErrorCause` and serialization stop here rather than crossing into a non-`Error2` foreign cause. */
export function markOpaqueCauseBoundary<T extends Error2>(error: T): T {
  opaqueCauseBoundaries.add(error);
  return error;
}

/** Reports whether an error is marked as an opaque boundary for non-`Error2` causes. */
export function isOpaqueCauseBoundary(error: unknown): boolean {
  return error instanceof Error2 && opaqueCauseBoundaries.has(error);
}

/** Adds trusted diagnostic details without replacing an error or changing cancellation identity. */
export function attachErrorDetails<T>(error: T, details: Readonly<Record<string, unknown>>): T {
  if (typeof error === 'object' && error !== null) {
    attachedErrorDetails.set(error, { ...attachedErrorDetails.get(error), ...details });
  }
  return error;
}

export function readAttachedErrorDetails(error: object): Readonly<Record<string, unknown>> | undefined {
  return attachedErrorDetails.get(error);
}

export function isError2(error: unknown): error is Error2 {
  return error instanceof Error2;
}

export function unwrapErrorCause(error: unknown): unknown {
  let current = error;
  while (current instanceof Error2 && current.cause !== undefined) {
    if (opaqueCauseBoundaries.has(current) && !(current.cause instanceof Error2)) {
      break;
    }
    current = current.cause;
  }
  return current;
}

export class NotImplementedError extends Error2 {
  constructor(feature?: string) {
    super(
      CoreErrors.codes.NOT_IMPLEMENTED,
      feature ? `Not implemented: ${feature}` : 'Not implemented',
    );
    this.name = 'NotImplementedError';
  }
}
