import { homedir } from 'node:os';

import { HostFileSystem } from '@kiki/agent-core-v2/os/backends/node-local/hostFsService';
import { readProjectAdditionalDirs } from '@kiki/agent-core-v2/persistence/backends/node-fs/projectLocalConfigService';
import { describeWorkspaceTrustSources } from '@kiki/agent-core-v2/workspace/workspaceTrust/mcpDisclosure';

export interface WorkspaceTrustMcpTarget {
  readonly name: string;
  readonly transport: 'stdio' | 'http' | 'sse';
  readonly command?: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly url?: string;
  readonly origin: string;
}

export interface WorkspaceTrustSources {
  readonly gatedMcpServers: readonly WorkspaceTrustMcpTarget[];
  readonly additionalDirs: readonly string[];
  readonly additionalDirSources: readonly string[];
  readonly instructionSources: {
    readonly agentsMdPaths: readonly string[];
    readonly skills: readonly string[];
    readonly agentProfiles: readonly string[];
  };
  readonly warnings: readonly string[];
}

/** Inspect workspace sources without starting an engine or connecting any server. */
export function inspectWorkspaceTrustSources(homeDir: string, workDir: string): Promise<WorkspaceTrustSources> {
  const fs = new HostFileSystem();
  const osHomeDir = homedir();
  return describeWorkspaceTrustSources({
    fs, cwd: workDir, homeDir, osHomeDir,
    readAdditionalDirs: (cwd) => readProjectAdditionalDirs(fs, cwd, osHomeDir),
  });
}
