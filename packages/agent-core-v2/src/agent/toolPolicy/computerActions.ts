import { z } from 'zod';
import { globMatch, literalRulePattern } from '#/tool/rule-match';

const prefix = 'plugin__kiki_dive__';
const legacyActions = new Map<string, readonly string[]>([
  ['click', ['click']], ['move_cursor', ['move']], ['drag', ['drag']], ['scroll', ['scroll']],
  ['press_key', ['key', 'hold_key']], ['hotkey', ['key', 'hold_key']], ['type_text', ['type']],
  ['clipboard_read', ['clipboard_get']], ['clipboard_write', ['clipboard_set']], ['screenshot', ['observe']],
]);

export function legacyComputerActions(pattern: string): readonly string[] | undefined {
  if (pattern === 'ComputerControl' || pattern === 'kiki-computer') return ['*'];
  const match = /^(?:mcp__kiki[-_]computer|ComputerControl)__(.*)$/.exec(pattern);
  if (!match) return undefined;
  const action = match[1]!;
  return action === '*' ? ['*'] : legacyActions.get(action) ?? [];
}

export function deniesComputerAction(pattern: string, name: string, actions?: readonly string[]): boolean {
  if (!name.startsWith(prefix)) return false;
  const denied = legacyComputerActions(pattern);
  if (!denied) return false;
  if (denied.length === 0 || denied.includes('*')) return true;
  if (name === `${prefix}dive_observe`) return denied.includes('observe');
  return actions?.some((action) => denied.includes(action)) === true;
}

const batch = z.object({ actions: z.array(z.object({ kind: z.string().min(1) })).min(1), observeAfter: z.boolean().optional() });
const operation = z.object({ action: z.string().min(1).default('list') });

export function computerExecution(name: string, args: unknown) {
  const act = name === `${prefix}dive_act` ? batch.parse(args) : undefined;
  const actions = act ? [...new Set(act.actions.map((item) => item.kind))]
    : [name === `${prefix}dive_observe` ? 'observe' : operation.parse(args).action];
  const effects = act && act.observeAfter !== false ? [...actions, 'observe'] : actions;
  const approvalRule = literalRulePattern(name, actions.join(','));
  return {
    effects,
    approvalRule,
    readOnly: !act && (actions[0] === 'observe' || actions[0] === 'list'),
    matchesRule: (pattern: string, mode: 'all' | 'any' = 'all') => mode === 'all'
      ? actions.every((action) => globMatch(action, pattern))
      : effects.some((action) => globMatch(action, pattern)),
  };
}
