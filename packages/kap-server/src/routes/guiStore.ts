import {
  guiStoreGetItemQuerySchema,
  guiStoreGetItemResponseSchema,
  guiStoreLengthResponseSchema,
  guiStoreRemoveItemBodySchema,
  guiStoreSetItemBodySchema,
  ErrorCode,
} from '@kiki/protocol';
import { z } from 'zod';

import { okEnvelope } from '../envelope';
import { defineRoute } from '../middleware/defineRoute';
import { mountRoute, type RouteHost } from '../middleware/routeHost';
import { IGuiStoreService } from '../services/guiStore/guiStore';

export function registerGuiStoreRoutes(app: RouteHost, store: IGuiStoreService): void {
  const getItemRoute = defineRoute(
    {
      method: 'GET',
      path: '/gui/store/getItem',
      querystring: guiStoreGetItemQuerySchema,
      success: { data: guiStoreGetItemResponseSchema },
      errors: { [ErrorCode.VALIDATION_FAILED]: {} },
      description: 'Read a value by key (mirrors localStorage.getItem).',
      tags: ['gui-store'],
    },
    async (req, reply) => {
      const value = await store.getItem((req.query as { key: string }).key);
      reply.send(okEnvelope({ value }, req.id));
    },
  );
  mountRoute(app, getItemRoute);

  const setItemRoute = defineRoute(
    {
      method: 'POST',
      path: '/gui/store/setItem',
      body: guiStoreSetItemBodySchema,
      success: { data: z.null() },
      errors: { [ErrorCode.VALIDATION_FAILED]: {} },
      description: 'Write a value by key (mirrors localStorage.setItem).',
      tags: ['gui-store'],
    },
    async (req, reply) => {
      const body = req.body as { key: string; value: string };
      await store.setItem(body.key, body.value);
      reply.send(okEnvelope(null, req.id));
    },
  );
  mountRoute(app, setItemRoute);

  const removeItemRoute = defineRoute(
    {
      method: 'POST',
      path: '/gui/store/removeItem',
      body: guiStoreRemoveItemBodySchema,
      success: { data: z.null() },
      errors: { [ErrorCode.VALIDATION_FAILED]: {} },
      description: 'Delete a value by key (mirrors localStorage.removeItem).',
      tags: ['gui-store'],
    },
    async (req, reply) => {
      await store.removeItem((req.body as { key: string }).key);
      reply.send(okEnvelope(null, req.id));
    },
  );
  mountRoute(app, removeItemRoute);

  const clearRoute = defineRoute(
    {
      method: 'POST',
      path: '/gui/store/clear',
      success: { data: z.null() },
      description: 'Delete all values (mirrors localStorage.clear).',
      tags: ['gui-store'],
    },
    async (_req, reply) => {
      await store.clear();
      reply.send(okEnvelope(null, _req.id));
    },
  );
  mountRoute(app, clearRoute);

  const lengthRoute = defineRoute(
    {
      method: 'GET',
      path: '/gui/store/length',
      success: { data: guiStoreLengthResponseSchema },
      description: 'Number of stored keys (mirrors localStorage.length).',
      tags: ['gui-store'],
    },
    async (req, reply) => {
      const length = await store.length();
      reply.send(okEnvelope({ length }, req.id));
    },
  );
  mountRoute(app, lengthRoute);
}
