import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  handleDoctor,
  registerDoctorCommand,
  type DoctorDeps,
} from '#/cli/sub/doctor';

let dir: string;

beforeEach(async () => {
  vi.stubEnv('KIKI_EXPERIMENTAL_FLAG', '');
  dir = join(tmpdir(), `kimi-doctor-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(dir, { recursive: true });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
});

function makeDeps(): {
  deps: DoctorDeps;
  stdout: string[];
  stderr: string[];
  exitCodes: number[];
} {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const exitCodes: number[] = [];
  return {
    deps: {
      cwd: () => dir,
      defaultConfigPath: () => join(dir, 'config.toml'),
      defaultTuiConfigPath: () => join(dir, 'tui.toml'),
      kimiHomeDir: () => join(dir, 'kimi-home'),
      osHomeDir: () => join(dir, 'os-home'),
      stdout: { write: (chunk) => stdout.push(chunk) > 0 },
      stderr: { write: (chunk) => stderr.push(chunk) > 0 },
      exit: (code) => {
        exitCodes.push(code);
        throw new Error(`exit ${String(code)}`);
      },
    },
    stdout,
    stderr,
    exitCodes,
  };
}

async function writeValidConfig(path = join(dir, 'config.toml')): Promise<void> {
  await writeFile(
    path,
    `
[providers.kimi]
type = "kimi"
base_url = "https://api.example.com/v1"
api_key = "YOUR_API_KEY"

[models.kimi]
provider = "kimi"
model = "kimi"
max_context_size = 262144
`,
    'utf-8',
  );
}

async function writeValidTuiConfig(path = join(dir, 'tui.toml')): Promise<void> {
  await writeFile(
    path,
    `
theme = "dark"

[editor]
command = "code --wait"

[notifications]
enabled = true
notification_condition = "unfocused"
`,
    'utf-8',
  );
}

async function writeAgentFile(fileName: string, frontmatter: string): Promise<string> {
  const agentsDir = join(dir, '.kiki', 'agents');
  await mkdir(agentsDir, { recursive: true });
  const path = join(agentsDir, fileName);
  await writeFile(path, `---\n${frontmatter.trim()}\n---\n\nAgent prompt.\n`, 'utf-8');
  return path.replaceAll('\\', '/');
}

async function writeUserAgentFile(relativePath: string, frontmatter: string): Promise<string> {
  const path = join(dir, 'kimi-home', 'agents', relativePath);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `---\n${frontmatter.trim()}\n---\n\nAgent prompt.\n`, 'utf-8');
  return path.replaceAll('\\', '/');
}

describe('kimi doctor', () => {
  it('skips missing default config files without failing', async () => {
    const { deps, stdout, stderr } = makeDeps();

    const code = await handleDoctor(deps, {});

    expect(code).toBe(0);
    expect(stderr.join('')).toBe('');
    const out = stdout.join('');
    expect(out).toContain('SKIP config.toml');
    expect(out).toContain('SKIP tui.toml');
    expect(out).toContain('SKIP agents');
    expect(out).toContain('No agent profile files found.');
    expect(out).toContain('built-in defaults will apply');
  });


  it.each(['credentials/credentials.toml', 'credentials.toml'])(
    'validates split CDP credentials from %s without changing files or printing secrets',
    async (relativePath) => {
      const configPath = join(dir, 'config.toml');
      const credentialsPath = join(dir, relativePath);
      const configText = '[browser_control.connections.example]\nname = "Example browser"\ntype = "agent-browser-cdp"\n';
      const endpoint = 'wss://example.test/cdp?token=YOUR_API_KEY';
      const credentialsText = `[browser_control.connections.example]\nendpointSecret = "${endpoint}"\n`;
      await mkdir(dirname(credentialsPath), { recursive: true });
      await writeFile(configPath, configText);
      await writeFile(credentialsPath, credentialsText);
      const { deps, stdout, stderr } = makeDeps();

      const code = await handleDoctor(deps, { target: 'config' });

      expect(code).toBe(0);
      expect(stderr.join('')).toBe('');
      expect(stdout.join('')).toContain('OK config.toml');
      expect(stdout.join('')).not.toContain(endpoint);
      expect(stdout.join('')).not.toContain('YOUR_API_KEY');
      expect(await readFile(configPath, 'utf-8')).toBe(configText);
      expect(await readFile(credentialsPath, 'utf-8')).toBe(credentialsText);
    },
  );

  it.each([undefined, 'file:///YOUR_API_KEY'])(
    'still diagnoses a missing or invalid split CDP endpoint (%s)',
    async (endpoint) => {
      await writeFile(join(dir, 'config.toml'), '[browser_control.connections.example]\nname = "Example browser"\ntype = "agent-browser-cdp"\n');
      if (endpoint !== undefined) {
        await mkdir(join(dir, 'credentials'));
        await writeFile(join(dir, 'credentials/credentials.toml'), `[browser_control.connections.example]\nendpointSecret = "${endpoint}"\n`);
      }
      const { deps, stdout, stderr } = makeDeps();

      const code = await handleDoctor(deps, { target: 'config' });

      expect(code).toBe(1);
      expect(stdout.join('')).toBe('');
      expect(stderr.join('')).toContain('browser_control.connections.example.endpoint_secret:');
      if (endpoint !== undefined) expect(stderr.join('')).toContain('Expected a CDP HTTP or WebSocket endpoint');
      expect(stderr.join('')).not.toContain('YOUR_API_KEY');
    },
  );

  it('validates the credentials override rather than a valid inline CDP endpoint', async () => {
    await writeFile(join(dir, 'config.toml'), '[browser_control.connections.example]\nname = "Example browser"\ntype = "agent-browser-cdp"\nendpointSecret = "wss://example.test/cdp"\n');
    await mkdir(join(dir, 'credentials'));
    await writeFile(join(dir, 'credentials/credentials.toml'), '[browser_control.connections.example]\nendpointSecret = "file:///YOUR_API_KEY"\n');
    const { deps, stderr } = makeDeps();

    expect(await handleDoctor(deps, { target: 'config' })).toBe(1);

    expect(stderr.join('')).toContain('browser_control.connections.example.endpoint_secret:');
    expect(stderr.join('')).toContain('Expected a CDP HTTP or WebSocket endpoint');
    expect(stderr.join('')).not.toContain('YOUR_API_KEY');
  });

  it('rejects malformed credentials without printing their source text', async () => {
    await writeValidConfig();
    await mkdir(join(dir, 'credentials'));
    await writeFile(join(dir, 'credentials/credentials.toml'), '[providers.example]\napi_key = "YOUR_API_KEY" trailing\n');
    const { deps, stderr } = makeDeps();

    expect(await handleDoctor(deps, { target: 'config' })).toBe(1);

    expect(stderr.join('')).toContain('Invalid TOML in');
    expect(stderr.join('')).toContain('credentials.toml');
    expect(stderr.join('')).toContain('line 2');
    expect(stderr.join('')).not.toContain('YOUR_API_KEY');
  });

  it('rejects conflicting old and new credentials without printing either value', async () => {
    await writeValidConfig();
    await mkdir(join(dir, 'credentials'));
    await writeFile(join(dir, 'credentials/credentials.toml'), '[providers.example]\napi_key = "YOUR_NEW_API_KEY"\n');
    await writeFile(join(dir, 'credentials.toml'), '[providers.example]\napi_key = "YOUR_OLD_API_KEY"\n');
    const { deps, stderr } = makeDeps();

    expect(await handleDoctor(deps, { target: 'config' })).toBe(1);

    expect(stderr.join('')).toContain('Old and new credentials.toml differ');
    expect(stderr.join('')).not.toContain('YOUR_NEW_API_KEY');
    expect(stderr.join('')).not.toContain('YOUR_OLD_API_KEY');
  });

  it('checks only config.toml when the config target is selected', async () => {
    const { deps, stdout, stderr } = makeDeps();
    const loadAgentProfileModules = vi.fn(() => Promise.reject(new Error('validator unavailable')));

    const code = await handleDoctor(
      { ...deps, loadAgentProfileModules },
      { target: 'config' },
    );

    expect(code).toBe(0);
    expect(loadAgentProfileModules).not.toHaveBeenCalled();
    expect(stderr.join('')).toBe('');
    const out = stdout.join('');
    expect(out).toContain('SKIP config.toml');
    expect(out).not.toContain('tui.toml');
  });

  it('checks only tui.toml when the tui target is selected', async () => {
    const { deps, stdout, stderr } = makeDeps();

    const code = await handleDoctor(deps, { target: 'tui' });

    expect(code).toBe(0);
    expect(stderr.join('')).toBe('');
    const out = stdout.join('');
    expect(out).toContain('SKIP tui.toml');
    expect(out).not.toContain('config.toml');
  });

  it('treats a missing explicit target path as an error', async () => {
    const { deps, stdout, stderr } = makeDeps();

    const code = await handleDoctor(deps, { target: 'config', path: './missing.toml' });

    expect(code).toBe(1);
    expect(stdout.join('')).toBe('');
    const err = stderr.join('');
    expect(err).toContain('Kiki doctor found 1 issue.');
    expect(err).toContain(`ERROR config.toml  ${resolve(dir, 'missing.toml')}`);
    expect(err).toContain('File does not exist.');
    expect(err).not.toContain('tui.toml');
  });

  it('checks a valid explicit config path routed through commander', async () => {
    const configPath = join(dir, 'candidate-config.toml');
    await writeValidConfig(configPath);
    const { deps, stdout, stderr, exitCodes } = makeDeps();
    const program = new Command('kimi');
    registerDoctorCommand(program, deps);

    await program.parseAsync(['node', 'kimi', 'doctor', 'config', './candidate-config.toml']);

    expect(exitCodes).toEqual([]);
    expect(stderr.join('')).toBe('');
    const out = stdout.join('');
    expect(out).toContain(`OK config.toml  ${configPath}`);
    expect(out).not.toContain('tui.toml');
    expect(out).toContain('All checked config files are valid.');
  });

  it('does not resolve the default config path when an explicit config path is provided', async () => {
    const configPath = join(dir, 'candidate-config.toml');
    await writeValidConfig(configPath);
    const { deps, stdout, stderr } = makeDeps();

    const code = await handleDoctor(
      {
        ...deps,
        defaultConfigPath: () => {
          throw new Error('default config path should not be resolved');
        },
      },
      { target: 'config', path: './candidate-config.toml' },
    );

    expect(code).toBe(0);
    expect(stderr.join('')).toBe('');
    expect(stdout.join('')).toContain(`OK config.toml  ${configPath}`);
  });

  it('checks a valid explicit tui path routed through commander', async () => {
    const tuiConfigPath = join(dir, 'candidate-tui.toml');
    await writeValidTuiConfig(tuiConfigPath);
    const { deps, stdout, stderr, exitCodes } = makeDeps();
    const program = new Command('kimi');
    registerDoctorCommand(program, deps);

    await program.parseAsync(['node', 'kimi', 'doctor', 'tui', './candidate-tui.toml']);

    expect(exitCodes).toEqual([]);
    expect(stderr.join('')).toBe('');
    const out = stdout.join('');
    expect(out).toContain(`OK tui.toml     ${tuiConfigPath}`);
    expect(out).not.toContain('config.toml');
    expect(out).toContain('All checked config files are valid.');
  });

  it('aggregates config.toml and tui.toml parse errors', async () => {
    await writeFile(
      join(dir, 'config.toml'),
      `
[providers.kimi]
type = "kimi"

[models.kimi]
provider = "kimi"
model = "kimi"
max_context_size = 0
`,
      'utf-8',
    );
    await writeFile(join(dir, 'tui.toml'), 'editor = 123\n', 'utf-8');
    const { deps, stdout, stderr } = makeDeps();

    const code = await handleDoctor(deps, {});

    expect(code).toBe(1);
    expect(stdout.join('')).toBe('');
    const err = stderr.join('');
    expect(err).toContain('Kiki doctor found 2 issues.');
    expect(err).toContain(`ERROR config.toml  ${join(dir, 'config.toml')}`);
    expect(err).toContain('max_context_size');
    expect(err).toContain(`ERROR tui.toml     ${join(dir, 'tui.toml')}`);
    expect(err).toContain('editor');
  });

  it('formats Zod validation issues with field paths for tui.toml', async () => {
    await writeFile(
      join(dir, 'tui.toml'),
      `
editor = 123

[notifications]
enabled = "yes"
`,
      'utf-8',
    );
    const { deps, stderr } = makeDeps();

    const code = await handleDoctor(deps, { target: 'tui' });

    expect(code).toBe(1);
    const err = stderr.join('');
    expect(err).toContain('Validation issues:');
    expect(err).toContain('editor:');
    expect(err).toContain('notifications.enabled:');
  });

  it('formats wrapped Zod validation issues with TOML-style field paths for config.toml', async () => {
    await writeFile(
      join(dir, 'config.toml'),
      `
[providers.kimi]
type = "kimi"

[models.kimi]
provider = "kimi"
model = "kimi"
max_context_size = "large"
`,
      'utf-8',
    );
    const { deps, stderr } = makeDeps();

    const code = await handleDoctor(deps, { target: 'config' });

    expect(code).toBe(1);
    const err = stderr.join('');
    expect(err).toContain('Validation issues:');
    expect(err).toContain('models.kimi.max_context_size:');
  });
});

describe('kimi doctor agent profiles', () => {
  it('accepts valid agent profiles and builtin subagent references', async () => {
    await writeValidConfig();
    const agentPath = await writeAgentFile(
      'reviewer.md',
      `
name: reviewer
description: Reviews changes
main: true
model_alias: kimi
model_profiles:
  - alias: kimi
    when: Use for code review
service_tier: priority
request_params:
  seed: 42
can_spawn_subagents: true
allowed_subagents:
  - general
  - explore
preferred_subagents:
  - explore
deny_subagents:
  - coder
`,
    );
    const { deps, stdout, stderr } = makeDeps();

    const code = await handleDoctor(deps, {});

    expect(code).toBe(0);
    expect(stderr.join('')).toBe('');
    expect(stdout.join('')).toContain(`OK agents       ${agentPath}`);
    expect(stdout.join('')).not.toContain('Unknown frontmatter');
    expect(stdout.join('')).not.toContain('legacy agent engine');
  });

  it('accepts a mixed wildcard subagent list as unrestricted', async () => {
    await writeValidConfig();
    const agentPath = await writeAgentFile(
      'reviewer.md',
      `
name: reviewer
description: Reviews changes
allowed_subagents:
  - '*'
  - coder
`,
    );
    const { deps, stdout, stderr } = makeDeps();

    const code = await handleDoctor(deps, {});

    expect(code).toBe(0);
    expect(stderr.join('')).toBe('');
    expect(stdout.join('')).toContain(`OK agents       ${agentPath}`);
    expect(stdout.join('')).not.toContain('unknown agent profiles');
  });

  it('reports a missing model_alias as an error', async () => {
    await writeValidConfig();
    const agentPath = await writeAgentFile(
      'reviewer.md',
      `
name: reviewer
description: Reviews changes
model_alias: missing-model
`,
    );
    const { deps, stdout, stderr } = makeDeps();

    const code = await handleDoctor(deps, {});

    expect(code).toBe(1);
    expect(stdout.join('')).toBe('');
    const err = stderr.join('');
    expect(err).toContain(`ERROR agents       ${agentPath}`);
    expect(err).toContain(
      'model_alias "missing-model" does not name an entry in config.toml [models].',
    );
  });

  it('accepts a model_alias that resolves through the shared model-id rules', async () => {
    await writeFile(
      join(dir, 'config.toml'),
      `
[providers.kimi]
type = "kimi"
base_url = "https://api.example.com/v1"
api_key = "YOUR_API_KEY"

[models."openai/fast-model"]
provider = "openai"
model = "fast-model"
max_context_size = 262144
`,
      'utf-8',
    );
    const agentPath = await writeAgentFile(
      'reviewer.md',
      `
name: reviewer
description: Reviews changes
model_alias: fast-model
`,
    );
    const { deps, stdout, stderr } = makeDeps();

    const code = await handleDoctor(deps, {});

    expect(code).toBe(0);
    expect(stderr.join('')).toBe('');
    expect(stdout.join('')).toContain(`OK agents       ${agentPath}`);
  });

  it('accepts a provider-qualified model_alias that resolves to a bare table key', async () => {
    await writeFile(
      join(dir, 'config.toml'),
      `
[providers.kimi]
type = "kimi"
base_url = "https://api.example.com/v1"
api_key = "YOUR_API_KEY"

[models.fast-model]
provider = "openai"
model = "fast-model"
max_context_size = 262144
`,
      'utf-8',
    );
    const agentPath = await writeAgentFile(
      'reviewer.md',
      `
name: reviewer
description: Reviews changes
model_alias: openai/fast-model
`,
    );
    const { deps, stdout, stderr } = makeDeps();

    const code = await handleDoctor(deps, {});

    expect(code).toBe(0);
    expect(stderr.join('')).toBe('');
    expect(stdout.join('')).toContain(`OK agents       ${agentPath}`);
  });

  it('warns when an ambiguous model_alias resolves to the first configured candidate', async () => {
    await writeFile(
      join(dir, 'config.toml'),
      `
[providers.kimi]
type = "kimi"
base_url = "https://api.example.com/v1"
api_key = "YOUR_API_KEY"

[models."alpha/fast-model"]
provider = "alpha"
model = "fast-model"
max_context_size = 262144

[models."beta/fast-model"]
provider = "beta"
model = "fast-model"
max_context_size = 262144
`,
      'utf-8',
    );
    const agentPath = await writeAgentFile(
      'reviewer.md',
      `
name: reviewer
description: Reviews changes
model_alias: fast-model
`,
    );
    const { deps, stdout, stderr } = makeDeps();

    const code = await handleDoctor(deps, {});

    expect(code).toBe(0);
    expect(stderr.join('')).toBe('');
    const out = stdout.join('');
    expect(out).toContain(`WARN agents       ${agentPath}`);
    expect(out).toContain(
      'model_alias "fast-model" is ambiguous and resolves to "alpha/fast-model", the first configured candidate (alpha/fast-model, beta/fast-model).',
    );
  });

  it('reports unknown frontmatter keys as an error', async () => {
    await writeValidConfig();
    const agentPath = await writeAgentFile(
      'reviewer.md',
      `
name: reviewer
description: Reviews changes
future_field: true
`,
    );
    const { deps, stdout, stderr } = makeDeps();

    const code = await handleDoctor(deps, {});

    expect(code).toBe(1);
    expect(stdout.join('')).toBe('');
    const err = stderr.join('');
    expect(err).toContain(`ERROR agents       ${agentPath}`);
    expect(err).toContain('Unknown frontmatter field "future_field"');
    expect(err).not.toContain('ignored by the engine');
  });

  it('accepts frontmatter keys the engine defines', async () => {
    await writeValidConfig();
    const agentPath = await writeAgentFile(
      'reviewer.md',
      `
name: reviewer
description: Reviews changes
private: true
system_prompt_mode: append
context_budget: 1000
max_completion_tokens: 1000
`,
    );
    const { deps, stdout, stderr } = makeDeps();

    const code = await handleDoctor(deps, {});

    expect(code).toBe(0);
    expect(stderr.join('')).toBe('');
    const out = stdout.join('');
    expect(out).toContain(`OK agents       ${agentPath}`);
    expect(out).not.toContain('Unknown frontmatter');
  });

  it('accepts a user profile that shadows an installed builtin profile', async () => {
    await writeValidConfig();
    const builtinPath = await writeUserAgentFile(
      'builtin/explore.md',
      `
name: explore
description: Builtin explore
`,
    );
    const agentPath = await writeUserAgentFile(
      'explore.md',
      `
name: explore
description: Custom explore
`,
    );
    const { deps, stdout, stderr } = makeDeps();

    const code = await handleDoctor(deps, {});

    expect(code).toBe(0);
    expect(stderr.join('')).toBe('');
    const out = stdout.join('');
    expect(out).toContain(`OK agents       ${builtinPath}`);
    expect(out).toContain(`OK agents       ${agentPath}`);
    expect(out).not.toContain('conflicts with a builtin profile');
    expect(out).not.toContain('override');
  });

  it('reports dangling subagent allowlist entries as an error', async () => {
    await writeValidConfig();
    const agentPath = await writeAgentFile(
      'reviewer.md',
      `
name: reviewer
description: Reviews changes
allowed_subagents:
  - missing-agent
`,
    );
    const { deps, stdout, stderr } = makeDeps();

    const code = await handleDoctor(deps, {});

    expect(code).toBe(1);
    expect(stdout.join('')).toBe('');
    const err = stderr.join('');
    expect(err).toContain(`ERROR agents       ${agentPath}`);
    expect(err).toContain('allowed_subagents references unknown agent profiles: missing-agent.');
  });

  it.each(['subagents', 'subagent_policy'])('rejects removed delegation field %s with the four-key migration', async (field) => {
    await writeValidConfig();
    await writeAgentFile('reviewer.md', `name: reviewer\ndescription: Reviews changes\n${field}: []`);
    const { deps, stderr } = makeDeps();

    expect(await handleDoctor(deps, {})).toBe(1);
    expect(stderr.join('')).toContain(`Frontmatter field "${field}"`);
    expect(stderr.join('')).toContain('has been removed; use allowed_subagents, preferred_subagents, deny_subagents, and can_spawn_subagents');
  });

  it('fails when a profile still declares the removed model_preference field', async () => {
    await writeValidConfig();
    const agentPath = await writeAgentFile(
      'reviewer.md',
      `
name: reviewer
description: Reviews changes
model_preference: secondary
`,
    );
    const { deps, stdout, stderr } = makeDeps();

    const code = await handleDoctor(deps, {});

    expect(code).toBe(1);
    const err = stderr.join('');
    expect(err).toContain(`ERROR agents       ${agentPath}`);
    expect(err).toContain('model_preference');
  });

  it('fails when the agent profile validator modules cannot load', async () => {
    await writeValidConfig();
    const { deps, stdout, stderr } = makeDeps();

    const code = await handleDoctor(
      {
        ...deps,
        loadAgentProfileModules: () =>
          Promise.reject(
            new Error(
              "Cannot find module '@kiki/agent-core-v2/workspace/workspaceAgentProfileLoader/internal/agentRoots'",
            ),
          ),
      },
      {},
    );

    expect(code).toBe(1);
    expect(stdout.join('')).toBe('');
    const err = stderr.join('');
    expect(err).toContain('OK config.toml');
    expect(err).toContain('ERROR agents');
    expect(err).toContain('agent profile check unavailable');
    expect(err).toContain('Kiki doctor found 1 issue.');
  });

  it('surfaces parser conflict warnings and counts them in the summary', async () => {
    await writeValidConfig();
    const agentPath = await writeAgentFile(
      'reviewer.md',
      `
name: reviewer
description: Reviews changes
service_tier: priority
request_params:
  service_tier: flex
`,
    );
    const { deps, stdout, stderr } = makeDeps();

    const code = await handleDoctor(deps, {});

    expect(code).toBe(0);
    expect(stderr.join('')).toBe('');
    const out = stdout.join('');
    expect(out).toContain(`WARN agents       ${agentPath}`);
    expect(out).toContain(
      'overrides request_params.service_tier; ignoring the nested value',
    );
    expect(out).toContain('All checked config files are valid, 1 warning.');
  });

  it('skips native config.toml [models] lookup for external executor profiles', async () => {
    await writeValidConfig();
    const agentPath = await writeAgentFile(
      'agy-main.md',
      `
name: agy-main
description: External executor profile
executor: agy-cli
model_alias: external-only-model
`,
    );
    const { deps, stdout, stderr } = makeDeps();

    const code = await handleDoctor(deps, {});

    expect(code).toBe(0);
    expect(stderr.join('')).toBe('');
    expect(stdout.join('')).toContain(`OK agents       ${agentPath}`);
  });

  it('still validates model_alias against config.toml [models] when executor is explicitly native', async () => {
    await writeValidConfig();
    const agentPath = await writeAgentFile(
      'native-missing.md',
      `
name: native-missing
description: Explicit native profile
executor: native
model_alias: missing-model
`,
    );
    const { deps, stdout, stderr } = makeDeps();

    const code = await handleDoctor(deps, {});

    expect(code).toBe(1);
    expect(stdout.join('')).toBe('');
    const err = stderr.join('');
    expect(err).toContain(`ERROR agents       ${agentPath}`);
    expect(err).toContain(
      'model_alias "missing-model" does not name an entry in config.toml [models].',
    );
  });
});

describe('kimi doctor (default v2 config validation)', () => {
  afterEach(() => {
    delete process.env['KIKI_LOOP_MAX_ATTEMPTS_PER_STEP'];
  });

  it('accepts a config valid for the v2 engine, including schema-less keys', async () => {
    await writeFile(
      join(dir, 'config.toml'),
      `
default_model = "kimi"

[providers.kimi]
type = "kimi"
base_url = "https://api.example.com/v1"
api_key = "YOUR_API_KEY"

[models.kimi]
provider = "kimi"
model = "kimi"
max_context_size = 262144
`,
      'utf-8',
    );
    const { deps, stdout, stderr } = makeDeps();

    const code = await handleDoctor(deps, { target: 'config' });

    expect(code).toBe(0);
    expect(stderr.join('')).toBe('');
    expect(stdout.join('')).toContain(`OK config.toml  ${join(dir, 'config.toml')}`);
  });

  it('reports schema-invalid sections with TOML-style field paths', async () => {
    await writeFile(
      join(dir, 'config.toml'),
      `
[models.kimi]
provider = "kimi"
model = "kimi"
max_context_size = "large"
`,
      'utf-8',
    );
    const { deps, stderr } = makeDeps();

    const code = await handleDoctor(deps, { target: 'config' });

    expect(code).toBe(1);
    const err = stderr.join('');
    expect(err).toContain('Validation issues:');
    expect(err).toContain('models.kimi.max_context_size:');
  });

  it('warns about unknown top-level keys without failing', async () => {
    await writeFile(
      join(dir, 'config.toml'),
      `
[providrs.kimi]
type = "kimi"
`,
      'utf-8',
    );
    const { deps, stdout, stderr } = makeDeps();

    const code = await handleDoctor(deps, { target: 'config' });

    expect(code).toBe(0);
    expect(stderr.join('')).toBe('');
    const out = stdout.join('');
    expect(out).toContain(`OK config.toml  ${join(dir, 'config.toml')}`);
    expect(out).toContain('Unknown top-level key ignored by the v2 engine: providrs.');
  });

  it('reports TOML syntax errors with line and column', async () => {
    await writeFile(join(dir, 'config.toml'), '[providers.kimi\ntype = "kimi"\n', 'utf-8');
    const { deps, stderr } = makeDeps();

    const code = await handleDoctor(deps, { target: 'config' });

    expect(code).toBe(1);
    const err = stderr.join('');
    expect(err).toContain('Invalid TOML in');
    expect(err).toMatch(/\(line \d+, column \d+\)/);
  });

});
