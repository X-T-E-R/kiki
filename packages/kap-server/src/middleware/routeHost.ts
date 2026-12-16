import type { FastifyInstance } from 'fastify';
import type { z } from 'zod';

import type { DefinedRouteGeneric, DefinedRouteOptions, RouteDefinition } from './defineRoute';

/** Shared Fastify host contract for kap-server route modules. */
export type RouteHost = FastifyInstance;

/** Extra Fastify shorthand options merged alongside `defineRoute`'s schema and validation hooks. */
export type MountRouteExtraOptions<
  TBody extends z.ZodTypeAny | undefined = undefined,
  TParams extends z.ZodTypeAny | undefined = undefined,
  TQuery extends z.ZodTypeAny | undefined = undefined,
> = Omit<DefinedRouteOptions<TBody, TParams, TQuery>, 'preHandler' | 'schema'>;

/**
 * Mount a {@link RouteDefinition} onto a {@link RouteHost} while preserving its
 * Zod-inferred request and reply types without widening through `unknown`.
 */
export function mountRoute<
  TBody extends z.ZodTypeAny | undefined,
  TParams extends z.ZodTypeAny | undefined,
  TQuery extends z.ZodTypeAny | undefined,
>(
  app: RouteHost,
  route: RouteDefinition<TBody, TParams, TQuery>,
  extraOptions?: MountRouteExtraOptions<TBody, TParams, TQuery>,
): void {
  const options =
    extraOptions === undefined ? route.options : {
      ...extraOptions,
      ...route.options,
      config: { ...extraOptions.config, ...route.options.config },
    };
  switch (route.method) {
    case 'GET':
      app.get<DefinedRouteGeneric<TBody, TParams, TQuery>>(route.path, options, route.handler);
      return;
    case 'POST':
      app.post<DefinedRouteGeneric<TBody, TParams, TQuery>>(route.path, options, route.handler);
      return;
    case 'PUT':
      app.put<DefinedRouteGeneric<TBody, TParams, TQuery>>(route.path, options, route.handler);
      return;
    case 'PATCH':
      app.patch<DefinedRouteGeneric<TBody, TParams, TQuery>>(route.path, options, route.handler);
      return;
    case 'DELETE':
      app.delete<DefinedRouteGeneric<TBody, TParams, TQuery>>(route.path, options, route.handler);
      return;
    case 'HEAD':
      app.head<DefinedRouteGeneric<TBody, TParams, TQuery>>(route.path, options, route.handler);
      return;
    case 'OPTIONS':
      app.options<DefinedRouteGeneric<TBody, TParams, TQuery>>(route.path, options, route.handler);
      return;
  }
}
