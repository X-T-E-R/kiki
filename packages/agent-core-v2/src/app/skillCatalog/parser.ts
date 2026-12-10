import path from 'pathe';
import { z } from 'zod';

import { Error2 } from '#/_base/errors/errors';
import { FrontmatterError, parseFrontmatter } from '@kiki/agent-profiles/frontmatter';
import { sliceUtf16 } from '#/_base/text/utf16';
import { HookDefSchema, hooksFromToml, type HookDefConfig } from '#/features/externalHooks/configSection';
import { parseClaudeHookGroups } from '#/features/externalHooks/internal/claudeHooks';
import type { HookDef } from '#/features/externalHooks/internal/types';

import { SkillErrors } from './errors';
import type { SkillDefinition, SkillMetadata, SkillSource } from './types';
import { isSupportedSkillType } from './types';

export class SkillParseError extends Error2 {
  readonly reason?: unknown;

  constructor(message: string, cause?: unknown) {
    super(SkillErrors.codes.SKILL_PARSE_FAILED, message, { cause });
    this.name = 'SkillParseError';
    if (cause !== undefined) this.reason = cause;
  }
}

export class UnsupportedSkillTypeError extends Error2 {
  readonly skillType: string;

  constructor(skillType: string) {
    super(
      SkillErrors.codes.SKILL_TYPE_UNSUPPORTED,
      `Skill type "${skillType}" is not supported; only "prompt", "inline", and "flow" are supported.`,
      { details: { skillType } },
    );
    this.name = 'UnsupportedSkillTypeError';
    this.skillType = skillType;
  }
}

export interface ParseSkillOptions {
  readonly skillMdPath: string;
  readonly skillDirName: string;
  readonly source: SkillSource;
  readonly promptCommand?: boolean;
}

export interface ParseSkillTextOptions extends ParseSkillOptions {
  readonly text: string;
}

const FENCE = '---';
const METADATA_ALIASES: Readonly<Record<string, string>> = {
  'when-to-use': 'whenToUse',
  when_to_use: 'whenToUse',
  'disable-model-invocation': 'disableModelInvocation',
  disable_model_invocation: 'disableModelInvocation',
  'argument-hint': 'argumentHint',
  argument_hint: 'argumentHint',
};

export function isPromptCommandPath(filePath: string): boolean {
  const normalized = filePath.replaceAll('\\', '/');
  return /\/commands\/[^/]+\.md$/i.test(normalized);
}

export function parseSkillText(options: ParseSkillTextOptions): SkillDefinition {
  const promptCommand = options.promptCommand === true || isPromptCommandPath(options.skillMdPath);
  const isDirectorySkill = !promptCommand && path.basename(options.skillMdPath) === 'SKILL.md';
  if (isDirectorySkill && options.text.split(/\r?\n/, 1)[0]?.trim() !== FENCE) {
    throw new SkillParseError(`Missing frontmatter in ${options.skillMdPath}`);
  }

  let parsed;
  try {
    parsed = parseFrontmatter(options.text);
  } catch (error) {
    if (error instanceof FrontmatterError) {
      throw new SkillParseError(
        `Invalid frontmatter in ${options.skillMdPath}: ${error.message}`,
        error,
      );
    }
    throw error;
  }

  const frontmatter = parsed.data ?? {};
  if (!isRecord(frontmatter)) {
    throw new SkillParseError(
      `Frontmatter in ${options.skillMdPath} must be a mapping at the top level`,
    );
  }

  const normalizedMetadata = normalizeMetadata(frontmatter);
  const metadata: SkillMetadata = promptCommand
    ? { ...normalizedMetadata, type: 'prompt', promptCommand: true, disableModelInvocation: true }
    : normalizedMetadata;
  if (!isSupportedSkillType(metadata.type)) {
    throw new UnsupportedSkillTypeError(metadata.type ?? String(frontmatter['type']));
  }

  const name = nonEmptyString(metadata.name);
  if (promptCommand && !/^[^\s/:\\]+$/u.test(name ?? options.skillDirName)) {
    throw new SkillParseError(`Invalid prompt command name in ${options.skillMdPath}`);
  }
  const description = nonEmptyString(metadata.description);
  if (isDirectorySkill && (name === undefined || description === undefined)) {
    const field = name === undefined ? '"name"' : '"description"';
    throw new SkillParseError(
      `Missing required frontmatter field ${field} in ${options.skillMdPath}`,
    );
  }

  const skillPath = path.resolve(options.skillMdPath);
  const skillDir = path.dirname(skillPath);
  const hooks = parseSkillHooks(frontmatter['hooks'], skillDir, options.skillMdPath);
  const content = parsed.body.trim();
  return {
    name: name ?? options.skillDirName,
    description: description ?? descriptionFromBody(content),
    path: skillPath,
    dir: skillDir,
    content,
    metadata,
    source: options.source,
    mermaid: parseMermaidFlowchart(content),
    d2: parseD2Flowchart(content),
    hooks,
  };
}

const SkillHooksSchema = z.array(HookDefSchema);
const SAFE_UNQUOTED_PATH = /^[A-Za-z0-9_./:@+=,-]+$/;

export function resolveSkillHookCommand(command: string, skillDir: string): string {
  if (!command.includes('./')) return command;
  const dirPrefix = `${skillDir.replace(/\/+$/, '')}/`;
  const isWindows = process.platform === 'win32';
  let out = '';
  let i = 0;
  while (i < command.length) {
    const ch = command[i]!;
    if (ch === "'" || ch === '"') {
      const quote = ch;
      let j = i + 1;
      while (j < command.length) {
        if (quote === '"' && command[j] === '\\' && j + 1 < command.length) {
          j += 2;
          continue;
        }
        if (command[j] === quote) break;
        j += 1;
      }
      if (j < command.length) {
        const inner = command.slice(i + 1, j);
        if (inner.startsWith('./')) {
          const rest = inner.slice(2);
          const prefix = quote === '"' ? escapeForDoubleQuotes(dirPrefix, isWindows) : escapeForSingleQuotes(dirPrefix);
          out += `${quote}${prefix}${rest}${quote}`;
        } else {
          out += command.slice(i, j + 1);
        }
        i = j + 1;
        continue;
      }
    }
    if (ch === '.' && command[i + 1] === '/' && isTokenBoundary(i === 0 ? undefined : command[i - 1])) {
      let j = i;
      let token = '';
      while (j < command.length) {
        if (!isWindows && command[j] === '\\' && j + 1 < command.length) {
          token += command[j + 1]!;
          j += 2;
          continue;
        }
        if (isTokenDelimiter(command[j]!)) break;
        token += command[j]!;
        j += 1;
      }
      const resolved = path.resolve(skillDir, token);
      out += quoteShellPath(resolved, isWindows);
      i = j;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function parseSkillHooks(raw: unknown, skillDir: string, skillMdPath: string): readonly HookDef[] | undefined {
  if (raw === undefined) return undefined;
  let defs: readonly HookDefConfig[];
  if (Array.isArray(raw)) {
    const parsed = SkillHooksSchema.safeParse(hooksFromToml(raw));
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const detail = issue === undefined ? 'invalid format' : `${issue.path.join('.')}: ${issue.message}`;
      throw new SkillParseError(`Invalid frontmatter field "hooks" in ${skillMdPath}: ${detail}`, parsed.error);
    }
    defs = parsed.data;
  } else if (isRecord(raw)) {
    const parsed = parseClaudeHookGroups(raw);
    if (parsed.unsupported.length > 0) {
      throw new SkillParseError(
        `Invalid frontmatter field "hooks" in ${skillMdPath}: unsupported entries (${parsed.unsupported.join(', ')})`,
      );
    }
    defs = parsed.hooks;
  } else {
    throw new SkillParseError(
      `Invalid frontmatter field "hooks" in ${skillMdPath}: expected an array or event mapping`,
    );
  }
  if (defs.length === 0) return undefined;
  return defs.map((hook) => ({
    ...hook,
    command: resolveSkillHookCommand(hook.command, skillDir),
    env: { KIKI_SKILL_DIR: skillDir, CLAUDE_SKILL_DIR: skillDir },
  }));
}

function quoteShellPath(resolved: string, isWindows: boolean): string {
  if (SAFE_UNQUOTED_PATH.test(resolved)) return resolved;
  if (isWindows) {
    return `"${resolved.replaceAll('"', '\\"')}"`;
  }
  return `'${resolved.replaceAll("'", "'\\''")}'`;
}

function escapeForDoubleQuotes(value: string, isWindows: boolean): string {
  if (isWindows) {
    return value.replaceAll('"', '\\"');
  }
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('$', '\\$').replaceAll('`', '\\`');
}

function escapeForSingleQuotes(value: string): string {
  return value.replaceAll("'", "'\\''");
}

function isTokenBoundary(ch: string | undefined): boolean {
  return ch === undefined || /\s|[;|&><(=]/.test(ch);
}

function isTokenDelimiter(ch: string): boolean {
  return /\s|[;|&><)'"]/.test(ch);
}

export function parseMermaidFlowchart(markdown: string): string | undefined {
  return /```mermaid\r?\n([\s\S]*?)\r?\n```/.exec(markdown)?.[1];
}

export function parseD2Flowchart(markdown: string): string | undefined {
  return /```d2\r?\n([\s\S]*?)\r?\n```/.exec(markdown)?.[1];
}

export function skillArgumentNames(metadata: SkillMetadata): readonly string[] {
  const value = metadata.arguments;
  const isValidName = (name: string): boolean =>
    name.trim() !== '' && !/^\d+$/.test(name);
  if (typeof value === 'string') return value.split(/\s+/).filter(isValidName);
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && isValidName(item));
}

function normalizeMetadata(raw: Record<string, unknown>): SkillMetadata {
  const out: Record<string, unknown> = {};
  for (const [rawKey, value] of Object.entries(raw)) {
    const key = METADATA_ALIASES[rawKey] ?? rawKey;
    out[key] = value;
  }

  const type = nonEmptyString(out['type']);
  if (type !== undefined) out['type'] = type;

  const name = nonEmptyString(out['name']);
  if (name !== undefined) out['name'] = name;

  const description = nonEmptyString(out['description']);
  if (description !== undefined) out['description'] = description;
  out['argumentHint'] = nonEmptyString(out['argumentHint']);

  return out as SkillMetadata;
}

export function descriptionFromBody(body: string): string {
  const firstLine = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (firstLine === undefined) return 'No description provided.';
  return firstLine.length > 240 ? `${sliceUtf16(firstLine, 0, 239)}…` : firstLine;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
