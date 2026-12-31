import type { ApprovalRequest } from '@kiki/protocol';

export function isNativeBashApproval(request: ApprovalRequest): boolean {
  const display = request.tool_input_display as { kind?: unknown } | null | undefined;
  return request.tool_name === 'Bash' && request.ssh === undefined && display?.kind !== 'external_permission';
}

export function approvalCommand(display: unknown): string | undefined {
  if (typeof display !== 'object' || display === null) return undefined;
  const { command, kind } = display as { command?: unknown; kind?: unknown };
  return (kind === 'command' || kind === undefined) && typeof command === 'string' && command.trim() !== '' ? command : undefined;
}

export function approvalCommandReady(request: ApprovalRequest, contentPending = false): boolean {
  if (request.tool_name === 'tool' && contentPending) return false;
  return !isNativeBashApproval(request) || !contentPending && approvalCommand(request.tool_input_display) !== undefined;
}
