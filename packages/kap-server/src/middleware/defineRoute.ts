import type {
  FastifyReply,
  FastifyRequest,
  FastifySchema,
  RawReplyDefaultExpression,
  RawRequestDefaultExpression,
  RawServerDefault,
  RouteShorthandOptions,
} from 'fastify';
import { z } from 'zod';
import { withRestoreLifetime } from '@kiki/agent-core-v2/session/agentLifecycle/restoreTiming';
import { sessionAccessSignal } from '../services/sessionAccess/access';

import { jsonSchema, openApiDocumentJsonSchema } from './schema';
import { validateBody, validateParams, validateQuery, type PreHandlerHook } from './validate';

function toFastifyPath(openApiPath: string): string {
  return openApiPath.replaceAll(/\{([^}]+)\}/g, ':$1');
}

function buildErrorEnvelopeSchema(
  code: number,
  dataSchema: z.ZodTypeAny = z.null(),
  detailsSchema?: z.ZodTypeAny,
): z.ZodTypeAny {
  const base = z.object({
    code: z.literal(code),
    msg: z.string(),
    data: dataSchema,
    request_id: z.string(),
  });

  if (detailsSchema) {
    return base.extend({
      details: detailsSchema.nullable().optional(),
    });
  }

  return base.extend({
    details: z.unknown().optional(),
  });
}

function buildSuccessEnvelopeSchema(successDataSchema: z.ZodTypeAny): z.ZodTypeAny {
  return z.object({
    code: z.literal(0),
    msg: z.string(),
    data: successDataSchema,
    request_id: z.string(),
    details: z.unknown().optional(),
  });
}

function buildUnifiedResponseSchema(
  successDataSchema: z.ZodTypeAny,
  errors: Record<number, { dataSchema?: z.ZodTypeAny; detailsSchema?: z.ZodTypeAny }>,
): Record<string, unknown> {
  const errorEntries = Object.entries(errors)
    .map(([code, cfg]) => [Number(code), cfg] as const)
    .toSorted((a, b) => a[0] - b[0]);

  if (errorEntries.length === 0) {
    return openApiDocumentJsonSchema(
      buildSuccessEnvelopeSchema(successDataSchema),
      'output',
    );
  }

  const variants: Record<string, unknown>[] = [];

  variants.push(
    openApiDocumentJsonSchema(
      buildSuccessEnvelopeSchema(successDataSchema),
      'output',
    ),
  );

  for (const [code, cfg] of errorEntries) {
    variants.push(
      openApiDocumentJsonSchema(
        buildErrorEnvelopeSchema(code, cfg.dataSchema, cfg.detailsSchema),
        'output',
      ),
    );
  }

  return { oneOf: variants };
}

type InferZod<T extends z.ZodTypeAny | undefined> = T extends z.ZodTypeAny
  ? z.infer<T>
  : unknown;

/** HTTP verbs accepted by {@link defineRoute}. */
export type RouteHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS';

/** Fastify route generic derived from a route's Zod request schemas. */
export type DefinedRouteGeneric<
  TBody extends z.ZodTypeAny | undefined = undefined,
  TParams extends z.ZodTypeAny | undefined = undefined,
  TQuery extends z.ZodTypeAny | undefined = undefined,
> = {
  Body: InferZod<TBody>;
  Params: InferZod<TParams>;
  Querystring: InferZod<TQuery>;
};

/** Fastify shorthand options specialized to a route's Zod request schemas. */
export type DefinedRouteOptions<
  TBody extends z.ZodTypeAny | undefined = undefined,
  TParams extends z.ZodTypeAny | undefined = undefined,
  TQuery extends z.ZodTypeAny | undefined = undefined,
> = RouteShorthandOptions<
  RawServerDefault,
  RawRequestDefaultExpression,
  RawReplyDefaultExpression,
  DefinedRouteGeneric<TBody, TParams, TQuery>
>;

/** Fastify request specialized to a route's Zod request schemas. */
export type DefinedRequest<
  TBody extends z.ZodTypeAny | undefined = undefined,
  TParams extends z.ZodTypeAny | undefined = undefined,
  TQuery extends z.ZodTypeAny | undefined = undefined,
> = FastifyRequest<DefinedRouteGeneric<TBody, TParams, TQuery>>;

/** Fastify reply specialized to a route's Zod request schemas. */
export type DefinedReply<
  TBody extends z.ZodTypeAny | undefined = undefined,
  TParams extends z.ZodTypeAny | undefined = undefined,
  TQuery extends z.ZodTypeAny | undefined = undefined,
> = FastifyReply<DefinedRouteGeneric<TBody, TParams, TQuery>>;

export interface DefineRouteOptions<
  TBody extends z.ZodTypeAny | undefined,
  TParams extends z.ZodTypeAny | undefined,
  TQuery extends z.ZodTypeAny | undefined,
  TSuccessData extends z.ZodTypeAny | undefined,
> {
  /** HTTP method (used by the consumer for registration bookkeeping). */
  method: RouteHttpMethod;
  /** Route path with OpenAPI `{param}` syntax. */
  path: string;
  /** Request-body Zod schema. */
  body?: TBody;
  /** Route-params Zod schema. */
  params?: TParams;
  /** Query-string Zod schema. */
  querystring?: TQuery;
  /** Success payload schema (wrapped in envelope code:0 automatically). */
  success?: { data: TSuccessData };
  /**
   * Error variants for the 200-response oneOf.
   * Key = business error code.
   * `dataSchema` defaults to `z.null()`; override for idempotent-conflict
   * shapes such as `{code:40903, data:{aborted:false}}`.
   * `detailsSchema` describes the structured error context when present.
   */
  errors?: Record<number, { dataSchema?: z.ZodTypeAny; detailsSchema?: z.ZodTypeAny }>;
  /**
   * Raw response schemas that are NOT envelope-wrapped.
   * Useful for binary-stream endpoints (e.g. file download).
   */
  rawResponse?: Record<number, Record<string, unknown>>;
  /** Swagger description. */
  description?: string;
  /** Swagger summary. */
  summary?: string;
  /** Swagger tags. */
  tags?: string[];
  /** Swagger operationId. */
  operationId?: string;
  /** Swagger consumes. */
  consumes?: string[];
}

export interface RouteDefinition<
  TBody extends z.ZodTypeAny | undefined = undefined,
  TParams extends z.ZodTypeAny | undefined = undefined,
  TQuery extends z.ZodTypeAny | undefined = undefined,
> {
  method: RouteHttpMethod;
  /** Fastify-style path (`:param`). */
  path: string;
  options: DefinedRouteOptions<TBody, TParams, TQuery> & {
    preHandler: PreHandlerHook[];
    config: { swaggerTransform: import('@fastify/swagger').SwaggerTransform };
  };
  handler: (
    req: DefinedRequest<TBody, TParams, TQuery>,
    reply: DefinedReply<TBody, TParams, TQuery>,
  ) => Promise<void>;
}

/**
 * Declare a route from a single Zod-based definition.
 *
 * Returns a `RouteDefinition` carrying:
 *   - `path`      – converted to Fastify `:param` syntax
 *   - `options`   – `preHandler` (runtime validation) + `swaggerTransform` (documentation)
 *   - `handler`   – typed request / reply callback
 *
 * Mount the returned definition onto a `RouteHost` with `mountRoute(app, route)`.
 */
export function defineRoute<
  TBody extends z.ZodTypeAny | undefined = undefined,
  TParams extends z.ZodTypeAny | undefined = undefined,
  TQuery extends z.ZodTypeAny | undefined = undefined,
  TSuccessData extends z.ZodTypeAny | undefined = undefined,
>(
  options: DefineRouteOptions<TBody, TParams, TQuery, TSuccessData>,
  handler: (
    req: DefinedRequest<TBody, TParams, TQuery>,
    reply: DefinedReply<TBody, TParams, TQuery>,
  ) => unknown,
): RouteDefinition<TBody, TParams, TQuery> {
  const preHandler: PreHandlerHook[] = [];

  if (options.params) {
    preHandler.push(validateParams(options.params));
  }
  if (options.body) {
    preHandler.push(validateBody(options.body));
  }
  if (options.querystring) {
    preHandler.push(validateQuery(options.querystring));
  }

  return {
    method: options.method,
    path: toFastifyPath(options.path),
    options: {
      preHandler,
      config: { swaggerTransform: ({ url }) => ({ schema: routeSchema(options), url }) },
    },
    handler: async (req, reply) => {
      const signal = sessionAccessSignal(req);
      if (signal === undefined) await handler(req, reply);
      else await withRestoreLifetime({ ownerManaged: false, signal }, async () => handler(req, reply));
      await reply;
    },
  };
}

type OptionalSchema = z.ZodType | undefined;

function routeSchema(options: DefineRouteOptions<OptionalSchema, OptionalSchema, OptionalSchema, OptionalSchema>): FastifySchema {
  const schema: Record<string, unknown> = {};

  if (options.body) {
    schema['body'] = jsonSchema(options.body);
  }
  if (options.params) {
    schema['params'] = jsonSchema(options.params);
  }
  if (options.querystring) {
    schema['querystring'] = jsonSchema(options.querystring);
  }

  const hasResponse =
    options.success !== undefined ||
    (options.errors !== undefined && Object.keys(options.errors).length > 0) ||
    options.rawResponse !== undefined;

  if (hasResponse) {
    const responses: Record<string, unknown> = {};

    if (options.success || options.errors) {
      responses['200'] = buildUnifiedResponseSchema(
        options.success?.data ?? z.null(),
        options.errors ?? {},
      );
    }

    if (options.rawResponse) {
      for (const [code, rawSchema] of Object.entries(options.rawResponse)) {
        responses[String(code)] = rawSchema;
      }
    }

    schema['response'] = responses;
  }

  if (options.description) {
    schema['description'] = options.description;
  }
  if (options.summary) {
    schema['summary'] = options.summary;
  }
  if (options.tags) {
    schema['tags'] = options.tags;
  }
  if (options.operationId) {
    schema['operationId'] = options.operationId;
  }
  if (options.consumes) {
    schema['consumes'] = options.consumes;
  }

  return schema;
}
