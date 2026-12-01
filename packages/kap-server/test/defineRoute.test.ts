import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { defineRoute } from '../src/middleware/defineRoute';
import { mountRoute, type MountRouteExtraOptions } from '../src/middleware/routeHost';

it('finishes an imperative async route once after asynchronous response hooks', async () => {
  const app = Fastify();
  let sends = 0;
  app.addHook('onSend', async (_req, reply, payload) => {
    sends++;
    reply.header('x-content-type-options', 'nosniff');
    return payload;
  });
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('referrer-policy', 'no-referrer');
    return payload;
  });
  const route = defineRoute({ method: 'GET', path: '/fixture' }, async (_req, reply) => {
    await Promise.resolve();
    reply.send({ code: 0, data: 'result' });
  });
  app.get(route.path, route.handler);
  try {
    const response = await app.inject('/fixture');
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ code: 0, data: 'result' });
    expect(response.headers).toMatchObject({ 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' });
    expect(sends).toBe(1);
  } finally {
    await app.close();
  }
});

it('mountRoute preserves route-owned preHandler and schema over extraOptions at runtime', async () => {
  const app = Fastify();
  app.setValidatorCompiler(() => () => true);
  app.setSerializerCompiler(() => (data) => JSON.stringify(data));
  const route = defineRoute(
    {
      method: 'POST',
      path: '/validated',
      body: z.object({ name: z.string().min(1) }),
    },
    async (req, reply) => {
      reply.send({ code: 0, data: req.body.name });
    },
  );
  const collidingExtra = {
    bodyLimit: 1024,
    preHandler: [],
    schema: {},
  } as MountRouteExtraOptions;
  mountRoute(app, route, collidingExtra);
  try {
    const invalid = await app.inject({
      method: 'POST',
      url: '/validated',
      payload: { name: '' },
    });
    expect(invalid.statusCode).toBe(200);
    expect(invalid.json()).toMatchObject({ code: 40001 });

    const valid = await app.inject({
      method: 'POST',
      url: '/validated',
      payload: { name: 'ok' },
    });
    expect(valid.statusCode).toBe(200);
    expect(valid.json()).toEqual({ code: 0, data: 'ok' });
  } finally {
    await app.close();
  }
});
