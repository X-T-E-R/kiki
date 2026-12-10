import { envelopeSchema } from '@kiki/protocol';
import { z } from 'zod';

/**
 * Convert a Zod schema to a plain JSON Schema object suitable for
 * Fastify's `schema` option.
 *
 * We drop the top-level `$schema` key because Fastify/OpenAPI inline
 * schemas don't need it.
 */
export function jsonSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  return jsonSchemaForTarget(schema, 'input', 'draft-7');
}

/**
 * Convert a Zod schema directly to an OpenAPI 3 schema object.
 *
 * Fastify route schemas use draft-7 because Fastify validates/serializes with
 * AJV; `@fastify/swagger` converts those schemas to OpenAPI. Post-processing
 * hooks run after that conversion, so schemas inserted there must already use
 * OpenAPI 3 semantics.
 */
export function openApiDocumentJsonSchema(
  schema: z.ZodTypeAny,
  io: 'input' | 'output' = 'input',
): Record<string, unknown> {
  return jsonSchemaForTarget(schema, io, 'openapi-3.0');
}

function jsonSchemaForTarget(
  schema: z.ZodTypeAny,
  io: 'input' | 'output',
  target: 'draft-7' | 'openapi-3.0',
): Record<string, unknown> {
  const converted = z.toJSONSchema(schema, {
    target,
    io,
    unrepresentable: 'any',
  }) as Record<string, unknown>;
  if (converted['$schema'] !== undefined) {
    delete converted['$schema'];
  }
  return converted;
}

export function openApiDocumentEnvelopeJsonSchema(
  dataSchema: z.ZodTypeAny,
): Record<string, unknown> {
  return openApiDocumentJsonSchema(envelopeSchema(dataSchema), 'output');
}
