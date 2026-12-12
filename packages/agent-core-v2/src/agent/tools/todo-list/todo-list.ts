import { z } from 'zod';

import { createDecorator } from '#/_base/di/instantiation';
import { type AgentTool } from '#/tool/toolContract';
import { type TodoStatus } from '#/session/todo/todoItem';
import type { TodoNotes } from '#/session/todo/todoNotes';

const TodoItemSchema = z.object({
  title: z.string().min(1).describe('Short, actionable title for the todo.'),
  status: z.enum(['pending', 'in_progress', 'done']).describe('Current status of the todo.'),
});

export interface TodoListInput {
  raw?: boolean;
  context?: boolean;
  todos?: Array<{ title: string; status: TodoStatus }>;
  notes?: TodoNotes | null;
  review_handoff?: boolean;
}

const NoteSectionSchema = z.string();
export const TodoNotesSchema = z.object({
  goal: NoteSectionSchema.optional().describe('The user’s original request and what success requires. Keep this current so omitted history remains understandable. Limit: 1,500 characters.'),
  directives: NoteSectionSchema.optional().describe('Current human instructions for this task, with scope, necessary conditions and exceptions, and t<turn> sources. Replace changed or revoked values; preserve instructions still in force. Reference relevant active saved memory as [m_id]. Peer/agent receipts are evidence, not human instructions. Limit: 1,500 characters.'),
  decided: NoteSectionSchema.optional().describe('Decisions already made; include previous decisions you still need to keep. Limit: 1,500 characters.'),
  rejected: NoteSectionSchema.optional().describe('Options ruled out and why. Limit: 1,500 characters.'),
  evidence: NoteSectionSchema.optional().describe('Current verified observations, applicable versions or conditions, and retrievable source pointers. Keep full logs in their source; revise findings when later evidence changes them. Limit: 1,500 characters.'),
  files: NoteSectionSchema.optional().describe('Relevant files and their roles or changes. Limit: 1,500 characters.'),
  next: NoteSectionSchema.optional().describe('The next concrete action or stopping condition. Keep this short; do not repeat the todo list. Limit: 1,500 characters.'),
  open: NoteSectionSchema.optional().describe('Remaining questions or blockers. Limit: 1,500 characters.'),
}).strict();

export const TodoListInputSchema: z.ZodType<TodoListInput> = z.object({
  raw: z.boolean().optional().describe('Return all original receipt metadata instead of the compact model view.'),
  context: z.boolean().optional().describe('Return only the current context window budget snapshot without reading or editing todos or notes.'),
  todos: z.array(TodoItemSchema).optional().describe('Complete replacement list. Include every item still needed. Omit to leave todos unchanged, including when updating notes. [] clears only todos. Omit both todos and notes, without review_handoff, to read without editing.'),
  notes: TodoNotesSchema.nullable().optional().describe('Patch by section: provide only changed sections. Omitted sections stay unchanged; each supplied string fully replaces that section, so preserve its still-valid content. "" deletes that section; null clears all notes. Omit notes to keep them unchanged, including when updating todos. {} changes no note content. Each section is limited to 1,500 characters, 7,500 total; over-limit writes are rejected.'),
  review_handoff: z.boolean().optional().describe('Set true only after reconciling the current handoff and all human input in view with current notes and original sources. Acknowledges review through this tool call, not content freshness. May accompany section changes; omitted or false leaves the review boundary unchanged. Never acknowledge unresolved or unread input.'),
});

export interface ITodoListTool extends AgentTool<TodoListInput> {
  readonly _serviceBrand: undefined;
}
export const ITodoListTool = createDecorator<ITodoListTool>('todoListTool');
