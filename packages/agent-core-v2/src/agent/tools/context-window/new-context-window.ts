import { z } from 'zod';

import { createDecorator } from '#/_base/di/instantiation';
import type { AgentTool } from '#/tool/toolContract';

export const NEW_CONTEXT_WINDOW_TOOL_NAME = 'NewContextWindow';

export type NewContextWindowInput = Record<string, never>;

export const NewContextWindowInputSchema: z.ZodType<NewContextWindowInput> = z.object({}).strict();

export interface INewContextWindowTool extends AgentTool<NewContextWindowInput> {
  readonly _serviceBrand: undefined;
}

export const INewContextWindowTool = createDecorator<INewContextWindowTool>('newContextWindowTool');
