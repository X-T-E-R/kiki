import {
  IConfigService,
  IKosongConfigService,
  IModelAliasService,
  isError2,
  type Scope,
} from '@kiki/agent-core-v2';
import {
  ErrorCode,
  createModelAliasRequestSchema,
  createModelRoutingScriptRequestSchema,
  deleteModelAliasResponseSchema,
  deleteModelRoutingScriptResponseSchema,
  listModelAliasesResponseSchema,
  listModelRoutingScriptsResponseSchema,
  modelAliasCatalogItemSchema,
  modelAliasEntitySchema,
  modelRoutingScriptEntitySchema,
  patchModelAliasRequestSchema,
  patchModelRoutingScriptRequestSchema,
} from '@kiki/protocol';
import { z } from 'zod';
import { errEnvelope, okEnvelope } from '../envelope';
import { defineRoute } from '../middleware/defineRoute';
import { mountRoute, type RouteHost } from '../middleware/routeHost';
import { trySendMappedError } from './_error';

const aliasNameParamSchema = z.object({
  alias_name: z.string().min(1),
});

const scriptIdParamSchema = z.object({
  script_id: z.string().min(1),
});

const ENGINE_ERROR_CODES: Readonly<Record<string, number>> = {
  'model.not_found': ErrorCode.MODEL_NOT_FOUND,
  'validation.failed': ErrorCode.VALIDATION_FAILED,
  'config.invalid': ErrorCode.VALIDATION_FAILED,
};

async function loadAliases(core: Scope): Promise<IModelAliasService> {
  await core.accessor.get(IConfigService).ready;
  await core.accessor.get(IKosongConfigService).ready;
  return core.accessor.get(IModelAliasService);
}

function sendAliasError(
  reply: { send(payload: unknown): unknown },
  requestId: string,
  err: unknown,
): boolean {
  if (isError2(err)) {
    const details = err.details as Record<string, unknown> | undefined;
    if (details?.['conflict'] === true) {
      reply.send({ ...errEnvelope(ErrorCode.CONFIG_REVISION_CONFLICT, err.message, requestId), details });
      return true;
    }
    if (details?.['reason'] === 'already_exists') {
      reply.send({ ...errEnvelope(ErrorCode.MODEL_ALREADY_EXISTS, err.message, requestId), details });
      return true;
    }
  }
  return trySendMappedError(reply, requestId, err, {
    codes: ENGINE_ERROR_CODES,
    includeDetails: true,
  });
}

/** Register CRUD routes for virtual model aliases (`/model-aliases`) and routing scripts (`/model-routing-scripts`). */
export function registerModelAliasRoutes(app: RouteHost, core: Scope): void {
  const listAliasesRoute = defineRoute(
    {
      method: 'GET',
      path: '/model-aliases',
      success: { data: listModelAliasesResponseSchema },
      description: 'List configured virtual model aliases with their resolved primary target projections and revisions.',
      tags: ['models'],
      operationId: 'listModelAliases',
    },
    async (req, reply) => {
      const items = (await loadAliases(core)).listCatalog();
      reply.send(okEnvelope({ items: [...items] }, req.id));
    },
  );
  mountRoute(app, listAliasesRoute);

  const createAliasRoute = defineRoute(
    {
      method: 'POST',
      path: '/model-aliases',
      body: createModelAliasRequestSchema,
      success: { data: modelAliasEntitySchema },
      errors: {
        [ErrorCode.MODEL_ALREADY_EXISTS]: {},
        [ErrorCode.VALIDATION_FAILED]: {},
      },
      description: 'Create a virtual model alias backed by one or more concrete target models.',
      tags: ['models'],
      operationId: 'createModelAlias',
    },
    async (req, reply) => {
      try {
        const entity = await (await loadAliases(core)).createAlias(req.body);
        reply.code(201).send(okEnvelope(entity, req.id));
      } catch (error) {
        if (sendAliasError(reply, req.id, error)) return;
        throw error;
      }
    },
  );
  mountRoute(app, createAliasRoute);

  const getAliasRoute = defineRoute(
    {
      method: 'GET',
      path: '/model-aliases/{alias_name}',
      params: aliasNameParamSchema,
      success: { data: modelAliasCatalogItemSchema },
      errors: {
        [ErrorCode.MODEL_NOT_FOUND]: {},
      },
      description: 'Read one virtual model alias including its resolved targets, primary capabilities, and revision.',
      tags: ['models'],
      operationId: 'getModelAlias',
    },
    async (req, reply) => {
      const item = (await loadAliases(core)).getCatalogItem(req.params.alias_name);
      if (item === undefined) {
        reply.send(
          errEnvelope(
            ErrorCode.MODEL_NOT_FOUND,
            `Model alias "${req.params.alias_name}" does not exist.`,
            req.id,
          ),
        );
        return;
      }
      reply.send(okEnvelope(item, req.id));
    },
  );
  mountRoute(app, getAliasRoute);

  const patchAliasRoute = defineRoute(
    {
      method: 'PATCH',
      path: '/model-aliases/{alias_name}',
      params: aliasNameParamSchema,
      body: patchModelAliasRequestSchema,
      success: { data: modelAliasEntitySchema },
      errors: {
        [ErrorCode.MODEL_NOT_FOUND]: {},
        [ErrorCode.CONFIG_REVISION_CONFLICT]: {},
        [ErrorCode.VALIDATION_FAILED]: {},
      },
      description: 'Update a virtual model alias, promote a primary target, or adjust per-alias switch/overflow/effort overrides.',
      tags: ['models'],
      operationId: 'patchModelAlias',
    },
    async (req, reply) => {
      try {
        const entity = await (await loadAliases(core)).updateAlias(req.params.alias_name, req.body);
        reply.send(okEnvelope(entity, req.id));
      } catch (error) {
        if (sendAliasError(reply, req.id, error)) return;
        throw error;
      }
    },
  );
  mountRoute(app, patchAliasRoute);

  const deleteAliasRoute = defineRoute(
    {
      method: 'DELETE',
      path: '/model-aliases/{alias_name}',
      params: aliasNameParamSchema,
      success: { data: deleteModelAliasResponseSchema },
      errors: {
        [ErrorCode.MODEL_NOT_FOUND]: {},
      },
      description: 'Delete a virtual model alias from user configuration.',
      tags: ['models'],
      operationId: 'deleteModelAlias',
    },
    async (req, reply) => {
      try {
        const result = await (await loadAliases(core)).deleteAlias(req.params.alias_name);
        reply.send(okEnvelope(result, req.id));
      } catch (error) {
        if (sendAliasError(reply, req.id, error)) return;
        throw error;
      }
    },
  );
  mountRoute(app, deleteAliasRoute);

  const listScriptsRoute = defineRoute(
    {
      method: 'GET',
      path: '/model-routing-scripts',
      success: { data: listModelRoutingScriptsResponseSchema },
      description: 'List machine-local custom model routing scripts.',
      tags: ['models'],
      operationId: 'listModelRoutingScripts',
    },
    async (req, reply) => {
      const items = (await loadAliases(core)).listScripts();
      reply.send(okEnvelope({ items: [...items] }, req.id));
    },
  );
  mountRoute(app, listScriptsRoute);

  const createScriptRoute = defineRoute(
    {
      method: 'POST',
      path: '/model-routing-scripts',
      body: createModelRoutingScriptRequestSchema,
      success: { data: modelRoutingScriptEntitySchema },
      errors: {
        [ErrorCode.MODEL_ALREADY_EXISTS]: {},
        [ErrorCode.VALIDATION_FAILED]: {},
      },
      description: 'Create a machine-local custom model routing script.',
      tags: ['models'],
      operationId: 'createModelRoutingScript',
    },
    async (req, reply) => {
      try {
        const entity = await (await loadAliases(core)).createScript(req.body);
        reply.code(201).send(okEnvelope(entity, req.id));
      } catch (error) {
        if (sendAliasError(reply, req.id, error)) return;
        throw error;
      }
    },
  );
  mountRoute(app, createScriptRoute);

  const getScriptRoute = defineRoute(
    {
      method: 'GET',
      path: '/model-routing-scripts/{script_id}',
      params: scriptIdParamSchema,
      success: { data: modelRoutingScriptEntitySchema },
      errors: {
        [ErrorCode.MODEL_NOT_FOUND]: {},
      },
      description: 'Read one machine-local custom model routing script by ID.',
      tags: ['models'],
      operationId: 'getModelRoutingScript',
    },
    async (req, reply) => {
      const entity = (await loadAliases(core)).getScript(req.params.script_id);
      if (entity === undefined) {
        reply.send(
          errEnvelope(
            ErrorCode.MODEL_NOT_FOUND,
            `Model routing script "${req.params.script_id}" does not exist.`,
            req.id,
          ),
        );
        return;
      }
      reply.send(okEnvelope(entity, req.id));
    },
  );
  mountRoute(app, getScriptRoute);

  const patchScriptRoute = defineRoute(
    {
      method: 'PATCH',
      path: '/model-routing-scripts/{script_id}',
      params: scriptIdParamSchema,
      body: patchModelRoutingScriptRequestSchema,
      success: { data: modelRoutingScriptEntitySchema },
      errors: {
        [ErrorCode.MODEL_NOT_FOUND]: {},
        [ErrorCode.CONFIG_REVISION_CONFLICT]: {},
        [ErrorCode.VALIDATION_FAILED]: {},
      },
      description: 'Update a machine-local custom model routing script.',
      tags: ['models'],
      operationId: 'patchModelRoutingScript',
    },
    async (req, reply) => {
      try {
        const entity = await (await loadAliases(core)).updateScript(req.params.script_id, req.body);
        reply.send(okEnvelope(entity, req.id));
      } catch (error) {
        if (sendAliasError(reply, req.id, error)) return;
        throw error;
      }
    },
  );
  mountRoute(app, patchScriptRoute);

  const deleteScriptRoute = defineRoute(
    {
      method: 'DELETE',
      path: '/model-routing-scripts/{script_id}',
      params: scriptIdParamSchema,
      success: { data: deleteModelRoutingScriptResponseSchema },
      errors: {
        [ErrorCode.MODEL_NOT_FOUND]: {},
      },
      description: 'Delete a machine-local custom model routing script.',
      tags: ['models'],
      operationId: 'deleteModelRoutingScript',
    },
    async (req, reply) => {
      try {
        const result = await (await loadAliases(core)).deleteScript(req.params.script_id);
        reply.send(okEnvelope(result, req.id));
      } catch (error) {
        if (sendAliasError(reply, req.id, error)) return;
        throw error;
      }
    },
  );
  mountRoute(app, deleteScriptRoute);
}
