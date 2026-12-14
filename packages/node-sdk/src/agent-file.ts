import { parseAgentFileText as parseAgentFileTextCore } from '@kiki/agent-core-v2/workspace/workspaceAgentProfileLoader/internal/agentFile';
import { resolveAgentPath as resolveAgentPathCore } from '@kiki/agent-core-v2/workspace/workspaceAgentProfileLoader/internal/paths';

export interface ParsedAgentFileSummary {
  readonly name: string;
}

export interface ParseAgentFileInput {
  readonly path: string;
  readonly source: 'explicit' | 'project' | 'user' | 'plugin';
  readonly text: string;
}

export function parseAgentFileText(options: ParseAgentFileInput): ParsedAgentFileSummary {
  return parseAgentFileTextCore(options);
}

export function resolveAgentPath(filePath: string, workDir: string, homeDir: string): string {
  return resolveAgentPathCore(filePath, workDir, homeDir);
}
