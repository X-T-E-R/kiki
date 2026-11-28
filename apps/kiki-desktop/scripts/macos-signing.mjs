import { spawnSync } from 'node:child_process';

const SECURITY_BIN = '/usr/bin/security';
const CODESIGN_BIN = '/usr/bin/codesign';
const SECURITY_IDENTITY_RE = /^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"([^"]+)"(.*)$/;
const TEAM_ID_SUFFIX_RE = /\(([A-Z0-9]{10})\)\s*$/;
const INVALID_IDENTITY_MARKER_RE = /(?:CSSMERR_[A-Z0-9_]+|\bREVOKED\b|\bEXPIRED\b)/i;

export function defaultRunCommand(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    timeout: options.timeoutMs ?? 30_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) {
    return {
      status: 1,
      stdout: typeof result.stdout === 'string' ? result.stdout : '',
      stderr:
        typeof result.stderr === 'string' && result.stderr.length > 0
          ? result.stderr
          : result.error.message,
      error: result.error,
    };
  }
  return {
    status: typeof result.status === 'number' ? result.status : 1,
    stdout: typeof result.stdout === 'string' ? result.stdout : '',
    stderr: typeof result.stderr === 'string' ? result.stderr : '',
    error: null,
  };
}

export function parseDeveloperIdIdentities(securityOutput) {
  if (typeof securityOutput !== 'string' || securityOutput.trim() === '') {
    return [];
  }
  const identities = [];
  for (const line of securityOutput.split(/\r?\n/)) {
    const match = SECURITY_IDENTITY_RE.exec(line);
    if (!match) continue;
    const hash = match[1].toUpperCase();
    const name = match[2].trim();
    const trailing = match[3] ?? '';
    if (!name.startsWith('Developer ID Application:')) continue;
    if (INVALID_IDENTITY_MARKER_RE.test(trailing)) continue;
    const teamId = TEAM_ID_SUFFIX_RE.exec(name)?.[1] ?? null;
    identities.push({ hash, name, teamId });
  }
  return identities;
}

export function probeDeveloperIdIdentities(options = {}) {
  const runCommand = options.runCommand ?? defaultRunCommand;
  const timeoutMs = options.timeoutMs ?? 5_000;
  const result = runCommand(SECURITY_BIN, ['find-identity', '-v', '-p', 'codesigning'], {
    timeoutMs,
  });
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || 'unknown error').trim();
    return { identities: [], error: detail };
  }
  return {
    identities: parseDeveloperIdIdentities(result.stdout),
    error: null,
  };
}

export function resolvePackageDirSigningConfig(options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const adhocSign = Boolean(options.adhocSign);
  const probeIdentities = options.probeIdentities ?? probeDeveloperIdIdentities;

  const hasCscCredentials = Boolean(env['CSC_LINK']?.trim() || env['CSC_NAME']?.trim());
  const explicitAutoDiscovery = env['CSC_IDENTITY_AUTO_DISCOVERY']?.trim();

  if (platform !== 'darwin') {
    if (hasCscCredentials) {
      return {
        cscAutoDiscovery: explicitAutoDiscovery || undefined,
        macConfig: undefined,
        mode: 'env-credentials',
        discoveredIdentity: null,
        summary: 'Using caller CSC_LINK/CSC_NAME signing credentials',
      };
    }
    return {
      cscAutoDiscovery: 'false',
      macConfig: undefined,
      mode: 'disabled',
      discoveredIdentity: null,
      summary: 'Non-macOS packaging without CSC_LINK/CSC_NAME; disabling signing auto-discovery',
    };
  }

  if (adhocSign || explicitAutoDiscovery === 'false') {
    return {
      cscAutoDiscovery: 'false',
      macConfig: { identity: null },
      mode: 'adhoc-explicit',
      discoveredIdentity: null,
      summary: adhocSign
        ? 'Ad-hoc macOS signing requested via --adhoc-sign'
        : 'Ad-hoc macOS signing requested via CSC_IDENTITY_AUTO_DISCOVERY=false',
    };
  }

  if (hasCscCredentials) {
    const label = env['CSC_NAME']?.trim()
      ? `CSC_NAME="${env['CSC_NAME'].trim()}"`
      : 'CSC_LINK';
    return {
      cscAutoDiscovery: explicitAutoDiscovery || 'true',
      macConfig: undefined,
      mode: 'env-credentials',
      discoveredIdentity: null,
      summary: `Using caller macOS signing credentials (${label})`,
    };
  }

  const probe = probeIdentities();
  if (probe.identities.length > 0) {
    const primary = probe.identities[0];
    const extra =
      probe.identities.length > 1 ? ` (+${probe.identities.length - 1} more)` : '';
    return {
      cscAutoDiscovery: 'true',
      macConfig: undefined,
      mode: 'keychain-developer-id',
      discoveredIdentity: primary,
      summary: `Discovered macOS Keychain signing identity: "${primary.name}"${extra}`,
    };
  }

  const reason = probe.error
    ? `Keychain probe failed (${probe.error})`
    : 'No valid "Developer ID Application" identity found in macOS Keychain';
  return {
    cscAutoDiscovery: 'false',
    macConfig: { identity: null },
    mode: 'adhoc-fallback',
    discoveredIdentity: null,
    summary: `${reason}; falling back to ad-hoc signing`,
  };
}

export function parseCodesignDetails(output) {
  const text = typeof output === 'string' ? output : '';
  const identifierMatch = /^Identifier=(.+)$/m.exec(text);
  const sigEqMatch = /^Signature=(.+)$/m.exec(text);
  const sigSpaceMatch = /^Signature\s+(.+)$/m.exec(text);
  const signature = (sigEqMatch?.[1] ?? sigSpaceMatch?.[1])?.trim() || null;
  const teamMatch = /^TeamIdentifier=(.+)$/m.exec(text);
  const rawTeamIdentifier = teamMatch?.[1]?.trim() || null;
  const teamId =
    rawTeamIdentifier && rawTeamIdentifier.toLowerCase() !== 'not set'
      ? rawTeamIdentifier
      : null;
  const authorities = [];
  for (const match of text.matchAll(/^Authority=(.+)$/gm)) {
    const value = match[1]?.trim();
    if (value) authorities.push(value);
  }
  const isAdhoc =
    (signature !== null && signature.toLowerCase() === 'adhoc') ||
    /^CodeDirectory\b.*\(adhoc\)/im.test(text);

  return {
    identifier: identifierMatch?.[1]?.trim() || null,
    signature,
    rawTeamIdentifier,
    teamId,
    authorities,
    isAdhoc,
  };
}

export function formatCodesignSummary(details) {
  const signatureLabel = details.isAdhoc
    ? 'adhoc'
    : details.signature ?? 'unknown';
  const teamLabel = details.teamId ?? 'not set';
  const authorityPart =
    details.authorities.length > 0 ? ` Authority="${details.authorities[0]}"` : '';
  return `Signature=${signatureLabel} TeamIdentifier=${teamLabel}${authorityPart}`;
}

export function inspectCodesign(appPath, options = {}) {
  const runCommand = options.runCommand ?? defaultRunCommand;
  const inspect = runCommand(CODESIGN_BIN, ['-dv', '--verbose=2', appPath], {
    timeoutMs: options.timeoutMs ?? 30_000,
  });
  if (inspect.status !== 0) {
    const detail = (inspect.stderr || inspect.stdout || 'unknown error').trim();
    throw new Error(`codesign -dv --verbose=2 failed for ${appPath}: ${detail}`);
  }
  return parseCodesignDetails(`${inspect.stdout}\n${inspect.stderr}`);
}

export function verifyAndInspectCodesign(appPath, options = {}) {
  const runCommand = options.runCommand ?? defaultRunCommand;
  const verify = runCommand(CODESIGN_BIN, ['--verify', '--deep', '--strict', appPath], {
    timeoutMs: options.verifyTimeoutMs ?? 60_000,
  });
  if (verify.status !== 0) {
    const detail = (verify.stderr || verify.stdout || 'unknown error').trim();
    throw new Error(`codesign --verify --deep --strict failed for ${appPath}: ${detail}`);
  }
  return inspectCodesign(appPath, {
    runCommand,
    timeoutMs: options.inspectTimeoutMs ?? 30_000,
  });
}
