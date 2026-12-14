import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve, win32 } from 'node:path';

import { ProcessTerminal, TuiAltScreen, type Terminal } from '@kiki/pi-tui';
import type { WorkspaceTrustMcpServerInfo } from '@kiki/node-sdk';

import { GutterContainer } from '#/tui/components/chrome/gutter-container';
import {
  TrustPromptComponent,
  type TrustPromptChoice,
} from '#/tui/components/dialogs/trust-prompt';
import { CHROME_GUTTER } from '#/tui/constant/rendering';

interface TrustRecord {
  readonly root: string;
  readonly trustedAt: number;
}

/** Safe project-origin MCP targets, including project overrides of user entries. */
export async function gatedMcpServers(
  homeDir: string,
  workDir: string,
): Promise<readonly WorkspaceTrustMcpServerInfo[]> {
  const { inspectWorkspaceTrustSources } = await import('@kiki/node-sdk/workspace-trust');
  return (await inspectWorkspaceTrustSources(homeDir, workDir)).gatedMcpServers;
}

export async function runWorkspaceTrustGate(options: {
  readonly homeDir: string;
  readonly workDir: string;
  readonly terminal?: Terminal;
}): Promise<boolean> {
  if (await isWorkspaceTrusted(options.homeDir, options.workDir)) return true;

  const terminal = options.terminal ?? new ProcessTerminal();
  const ui = new TuiAltScreen(terminal, undefined, undefined, { mouse: false });
  const container = new GutterContainer(CHROME_GUTTER, CHROME_GUTTER);
  let settled = false;
  let cancel!: () => void;
  const choice = new Promise<TrustPromptChoice>((resolveChoice) => {
    const finish = (value: TrustPromptChoice): void => {
      settled = true;
      resolveChoice(value);
    };
    cancel = () => finish('distrust');
    const prompt = new TrustPromptComponent({
      workDir: options.workDir,
      gatedMcpServers: [],
      onSelect: finish,
    });
    container.addChild(prompt);
    ui.addChild(container);
    ui.setFocus(prompt);
    void import('@kiki/node-sdk/workspace-trust').then(({ inspectWorkspaceTrustSources }) =>
      inspectWorkspaceTrustSources(options.homeDir, options.workDir),
    ).then((disclosure) => {
      if (settled) return;
      prompt.setGatedMcpServers(disclosure.gatedMcpServers);
      prompt.setDisclosure(disclosure);
      prompt.invalidateRender();
      ui.requestRender();
    });
  });
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  for (const signal of signals) process.once(signal, cancel);
  ui.start();
  try {
    if ((await choice) !== 'trust') return false;
    await trustWorkspace(options.homeDir, options.workDir);
    return true;
  } finally {
    for (const signal of signals) process.removeListener(signal, cancel);
    try {
      await terminal.drainInput();
    } finally {
      ui.stop({ preserveScreen: true });
    }
  }
}

export async function isWorkspaceTrusted(homeDir: string, workDir: string): Promise<boolean> {
  const root = canonicalWorkspaceRoot(workDir);
  try {
    const record = JSON.parse(
      await readFile(join(homeDir, 'workspace-trust', workspaceTrustKey(root)), 'utf8'),
    ) as Partial<TrustRecord>;
    return typeof record.trustedAt === 'number' && typeof record.root === 'string' && (
      record.root === root ||
      ((isAbsolute(record.root) || win32.isAbsolute(record.root)) && canonicalWorkspaceRoot(record.root) === root)
    );
  } catch {
    return false;
  }
}

export async function trustWorkspace(homeDir: string, workDir: string): Promise<void> {
  const root = canonicalWorkspaceRoot(workDir);
  const target = join(homeDir, 'workspace-trust', workspaceTrustKey(root));
  const temp = `${target}.${randomUUID()}.tmp`;
  await mkdir(join(homeDir, 'workspace-trust'), { recursive: true, mode: 0o700 });
  await writeFile(temp, JSON.stringify({ root, trustedAt: Date.now() } satisfies TrustRecord), {
    mode: 0o600,
  });
  await rename(temp, target);
}

export function canonicalWorkspaceRoot(workDir: string): string {
  const windowsShaped = /^(?:[A-Za-z]:[\\/]|\\\\|\/\/)/u.test(workDir);
  const absolute = windowsShaped
    ? win32.resolve(workDir).replaceAll('\\', '/')
    : resolve(workDir);
  const normalized = absolute.replaceAll('\\', '/').replace(/\/+$/u, '');
  return windowsShaped ? normalized.toLowerCase() : normalized;
}

export function workspaceTrustKey(workDir: string): string {
  const normalized = workDir.replaceAll('\\', '/').replace(/\/+$/u, '');
  const base = normalized.split('/').pop() ?? normalized;
  const slug = base
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]+/gu, '-')
    .replaceAll(/^-+|-+$/gu, '')
    .slice(0, 40)
    .replaceAll(/^-+|-+$/gu, '');
  const safeSlug = slug === '' || slug === '.' || slug === '..' ? 'workspace' : slug;
  const hash = createHash('sha256').update(normalized).digest('hex').slice(0, 12);
  return `wd_${safeSlug}_${hash}`;
}
