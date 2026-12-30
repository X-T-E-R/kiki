import { analyzeEgoScriptBindings, type EgoScriptBindingAnalysis } from './scriptBindings';

export { analyzeEgoScriptBindings, type EgoScriptBindingAnalysis };

export interface EgoBound {
  readonly spaceId?: number | string;
  readonly name: string;
  readonly label?: string;
  readonly profileId?: string;
  readonly connectionId: string;
  readonly url?: string;
  readonly explicitProfileId?: string;
  readonly selectedProfileId?: string;
  readonly configuredProfileId?: string;
  readonly expectedProfileId?: string;
  readonly expectedSpaceId?: number;
  readonly pageInstance?: string;
  readonly sessionId?: string;
  readonly agentId?: string;
  readonly place?: string;
  readonly profileSpaces?: Readonly<Record<string, { readonly spaceId?: number; readonly name: string }>>;
  readonly selectedBound?: boolean;
}

export interface EgoCleanupTarget {
  readonly name: string;
  readonly spaceId?: number;
  readonly profileId?: string;
}

export const PRELUDE = 'KIKI_EGO_PRELUDE ';
export const FINISH = 'KIKI_EGO_FINISH ';
export const TABS = 'KIKI_EGO_TABS ';
export const PAGE = 'KIKI_EGO_PAGE ';
export const OWNED = 'KIKI_EGO_OWNED ';
export const REFUSED = 'KIKI_EGO_REFUSED';
export const PROFILES = 'KIKI_EGO_PROFILES ';
export const PROFILE_REQUIRED = 'KIKI_EGO_PROFILE_REQUIRED ';
export const PROFILE_MISMATCH = 'KIKI_EGO_PROFILE_MISMATCH ';
export const PAGE_MISMATCH = 'KIKI_EGO_PAGE_MISMATCH ';

export function egoNumericSpaceId(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function serializeBound(bound: EgoBound, includeTaskMetadata = true): string {
  const spaceId = egoNumericSpaceId(bound.spaceId);
  return JSON.stringify(JSON.stringify({
    spaceId,
    name: bound.name,
    label: bound.label,
    profileId: bound.profileId,
    connectionId: bound.connectionId,
    url: bound.url,
    explicitProfileId: bound.explicitProfileId,
    selectedProfileId: bound.selectedProfileId,
    configuredProfileId: bound.configuredProfileId,
    expectedProfileId: includeTaskMetadata ? bound.expectedProfileId : undefined,
    expectedSpaceId: includeTaskMetadata ? bound.expectedSpaceId : undefined,
    pageInstance: includeTaskMetadata ? bound.pageInstance : undefined,
    sessionId: includeTaskMetadata ? bound.sessionId : undefined,
    agentId: includeTaskMetadata ? bound.agentId : undefined,
    place: includeTaskMetadata ? bound.place : undefined,
    profileSpaces: includeTaskMetadata ? bound.profileSpaces : undefined,
    selectedBound: includeTaskMetadata ? bound.selectedBound : undefined,
  }));
}

export function egoProfilesScript(): string {
  return [
    'const __kikiProfilesFn = typeof globalThis.profiles === "function"',
    '  ? globalThis.profiles',
    '  : (typeof globalThis.ego === "object" && globalThis.ego !== null && typeof globalThis.ego.profiles === "function" ? globalThis.ego.profiles.bind(globalThis.ego) : undefined);',
    'if (typeof __kikiProfilesFn !== "function") {',
    `  console.log(${JSON.stringify(PROFILES)} + JSON.stringify({ supported: false }));`,
    '} else {',
    '  try {',
    '    const __kikiRawProfiles = await __kikiProfilesFn();',
    '    if (!Array.isArray(__kikiRawProfiles)) {',
    `      console.log(${JSON.stringify(PROFILES)} + JSON.stringify({ supported: false }));`,
    '    } else {',
    `      console.log(${JSON.stringify(PROFILES)} + JSON.stringify({ supported: true, profiles: __kikiRawProfiles }));`,
    '    }',
    '  } catch (error) {',
    '    const __kikiMessage = error instanceof Error ? error.message : String(error);',
    '    if (/not supported|unsupported|unknown method|not implemented|not a function/i.test(__kikiMessage)) {',
    `      console.log(${JSON.stringify(PROFILES)} + JSON.stringify({ supported: false }));`,
    '    } else {',
    '      throw error;',
    '    }',
    '  }',
    '}',
    '',
  ].join('\n');
}

function egoRuntimeHooksLines(analysis?: Pick<EgoScriptBindingAnalysis, 'declaresTopLevelTaskSpace' | 'declaresTopLevelCreateTaskSpace'>): string[] {
  const lines = [
    'const __kikiCreatedSpaceIds = new Set();',
    'let __kikiOwnedPrinted = false;',
    'let __kikiExitHooked = false;',
    `const __kikiEmitOwned = () => { if (__kikiExitHooked && typeof process === "object" && process !== null && typeof process.removeListener === "function") { __kikiExitHooked = false; process.removeListener("exit", __kikiEmitOwned); } if (__kikiOwnedPrinted || __kikiCreatedSpaceIds.size === 0) return; __kikiOwnedPrinted = true; console.log(${JSON.stringify(OWNED)} + JSON.stringify({ spaceIds: [...__kikiCreatedSpaceIds] })); };`,
    'const __kikiListTaskSpacesFn = () => (typeof globalThis.listTaskSpaces === "function" ? globalThis.listTaskSpaces : (typeof globalThis.ego === "object" && globalThis.ego !== null && typeof globalThis.ego.listTaskSpaces === "function" ? globalThis.ego.listTaskSpaces.bind(globalThis.ego) : undefined));',
    'const __kikiIsBlankTabUrl = (url) => typeof url !== "string" || url.trim() === "" || /^(?:about:blank|chrome:\\/\\/newtab\\/?|chrome:\\/\\/new-tab-page\\/?)$/i.test(url.trim());',
    'const __kikiCloseBlankUnknownTabs = async (space) => {',
    '  if (!space || typeof space.tabs !== "function" || typeof space.cdp !== "function") return;',
    '  const tabs = await space.tabs().catch(() => undefined);',
    '  if (!Array.isArray(tabs) || tabs.length === 0) return;',
    '  if (tabs.some((tab) => tab && tab.openedBy !== "agent" && !__kikiIsBlankTabUrl(tab.url))) return;',
    '  for (const tab of tabs) {',
    '    if (tab && tab.openedBy !== "agent" && __kikiIsBlankTabUrl(tab.url) && typeof tab.targetId === "string" && tab.targetId !== "") {',
    '      await space.cdp("Target.closeTarget", { targetId: tab.targetId }).catch(() => undefined);',
    '    }',
    '  }',
    '};',
    'const __kikiWrapSpace = (space) => {',
    '  if (!space || typeof space !== "object" || space.__kikiWrapped === true) return space;',
    '  Object.defineProperty(space, "__kikiWrapped", { value: true, configurable: true });',
    '  if (typeof space.finish === "function") {',
    '    const origFinish = space.finish.bind(space);',
    '    space.finish = async (options) => {',
    '      const closeAll = options !== null && typeof options === "object" && Array.isArray(options.keep) && options.keep.length === 0;',
    '      if (closeAll) await __kikiCloseBlankUnknownTabs(space);',
    '      try {',
    '        const out = await origFinish(options);',
    '        if (closeAll) __kikiCreatedSpaceIds.delete(Number(space.spaceId ?? space.id));',
    '        return out;',
    '      } catch (error) {',
    '        if (!closeAll) throw error;',
    '        const sid = Number(space.spaceId ?? space.id);',
    '        const listFn = __kikiListTaskSpacesFn();',
    '        const alive = typeof listFn === "function" && Number.isSafeInteger(sid)',
    '          ? (await listFn().catch(() => [])).some((item) => item && item.closed !== true && Number(item.spaceId ?? item.id) === sid)',
    '          : true;',
    '        if (alive) throw error;',
    '        __kikiCreatedSpaceIds.delete(sid);',
    '        try { Object.defineProperty(space, "closed", { value: true, configurable: true }); } catch {}',
    '        return { closed: true };',
    '      }',
    '    };',
    '  }',
    '  return space;',
    '};',
    'const __kikiRecordCreatedSpace = (opened) => {',
    '  const sid = Number(opened && (opened.spaceId ?? opened.id));',
    '  if (Number.isSafeInteger(sid) && sid >= 0) {',
    '    __kikiCreatedSpaceIds.add(sid);',
    '    if (!__kikiExitHooked && typeof process === "object" && process !== null && typeof process.once === "function") { __kikiExitHooked = true; process.once("exit", __kikiEmitOwned); }',
    '  }',
    '  return opened;',
    '};',
    'const __kikiWrapTaskSpaceFn = (orig) => async (target, ...rest) => {',
    '  const targetName = typeof target === "string" ? target : (target !== null && typeof target === "object" && typeof target.name === "string" ? target.name : undefined);',
    '  let existed = true;',
    '  const listFn = __kikiListTaskSpacesFn();',
    '  if (targetName !== undefined && targetName !== __kikiBound.name && typeof listFn === "function") {',
    '    const before = await listFn().catch(() => undefined);',
    '    if (Array.isArray(before)) existed = before.some((item) => item && item.closed !== true && item.name === targetName);',
    '  }',
    '  const opened = __kikiWrapSpace(await orig(target, ...rest));',
    '  if (!existed) __kikiRecordCreatedSpace(opened);',
    '  return opened;',
    '};',
    'const __kikiWrapCreateTaskSpaceFn = (orig) => async (...args) => {',
    '  const opened = __kikiWrapSpace(await orig(...args));',
    '  return __kikiRecordCreatedSpace(opened);',
    '};',
    'if (typeof globalThis.taskSpace === "function") globalThis.taskSpace = __kikiWrapTaskSpaceFn(globalThis.taskSpace);',
    'if (typeof globalThis.ego === "object" && globalThis.ego !== null && typeof globalThis.ego.taskSpace === "function") {',
    '  globalThis.ego.taskSpace = __kikiWrapTaskSpaceFn(globalThis.ego.taskSpace.bind(globalThis.ego));',
    '}',
    'if (typeof globalThis.createTaskSpace === "function") globalThis.createTaskSpace = __kikiWrapCreateTaskSpaceFn(globalThis.createTaskSpace);',
    'if (typeof globalThis.ego === "object" && globalThis.ego !== null && typeof globalThis.ego.createTaskSpace === "function") {',
    '  globalThis.ego.createTaskSpace = __kikiWrapCreateTaskSpaceFn(globalThis.ego.createTaskSpace.bind(globalThis.ego));',
    '}',
  ];
  if (analysis?.declaresTopLevelTaskSpace !== true) {
    lines.push('if (typeof taskSpace === "function" && taskSpace !== globalThis.taskSpace) { try { taskSpace = __kikiWrapTaskSpaceFn(taskSpace); } catch {} }');
  }
  if (analysis?.declaresTopLevelCreateTaskSpace !== true) {
    lines.push('if (typeof createTaskSpace === "function" && createTaskSpace !== globalThis.createTaskSpace) { try { createTaskSpace = __kikiWrapCreateTaskSpaceFn(createTaskSpace); } catch {} }');
  }
  return lines;
}

function egoProfileHelpersLines(): string[] {
  return [
    'const __kikiProfileOf = (item) => {',
    '  if (!item || typeof item !== "object") return undefined;',
    '  const raw = typeof item.profileId === "string" ? item.profileId.trim() : "";',
    '  return raw !== "" ? raw : undefined;',
    '};',
    'const __kikiPageInstanceOf = (item) => {',
    '  if (!item || typeof item !== "object") return undefined;',
    '  const raw = item.pageInstance ?? item.targetId ?? item.pageId ?? item.id;',
    '  if (typeof raw === "string" && raw.trim() !== "") return raw.trim();',
    '  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0) return String(raw);',
    '  return undefined;',
    '};',
    'const __kikiNormalizeProfiles = (raw) => {',
    '  if (!Array.isArray(raw)) return undefined;',
    '  const out = [];',
    '  const seen = new Set();',
    '  for (const entry of raw) {',
    '    if (!entry || typeof entry !== "object") continue;',
    '    const id = typeof entry.id === "string" ? entry.id.trim() : (typeof entry.profileId === "string" ? entry.profileId.trim() : "");',
    '    if (id === "" || id.length > 256 || /[\\r\\n\\0]/.test(id) || seen.has(id)) continue;',
    '    seen.add(id);',
    '    const name = typeof entry.name === "string" && entry.name.trim() !== "" ? entry.name.trim() : (typeof entry.label === "string" && entry.label.trim() !== "" ? entry.label.trim() : undefined);',
    '    const row = { profileId: id };',
    '    if (name !== undefined) row.label = name;',
    '    if (typeof entry.isDefault === "boolean") row.isDefault = entry.isDefault;',
    '    if (typeof entry.active === "boolean") row.active = entry.active;',
    '    out.push(row);',
    '  }',
    '  return out;',
    '};',
    'let __kikiLiveProfiles;',
    'const __kikiResolveProfile = async () => {',
    '  const explicit = typeof __kikiBound.explicitProfileId === "string" && __kikiBound.explicitProfileId.trim() !== "" ? __kikiBound.explicitProfileId.trim() : undefined;',
    '  const selected = typeof __kikiBound.selectedProfileId === "string" && __kikiBound.selectedProfileId.trim() !== "" ? __kikiBound.selectedProfileId.trim() : undefined;',
    '  const configured = typeof __kikiBound.configuredProfileId === "string" && __kikiBound.configuredProfileId.trim() !== "" ? __kikiBound.configuredProfileId.trim() : (typeof __kikiBound.profileId === "string" && __kikiBound.profileId.trim() !== "" ? __kikiBound.profileId.trim() : undefined);',
    '  const fn = typeof globalThis.profiles === "function" ? globalThis.profiles : (typeof globalThis.ego === "object" && globalThis.ego !== null && typeof globalThis.ego.profiles === "function" ? globalThis.ego.profiles.bind(globalThis.ego) : undefined);',
    '  if (typeof fn !== "function") return explicit ?? selected ?? configured;',
    '  let liveProfiles;',
    '  try {',
    '    liveProfiles = __kikiNormalizeProfiles(await fn());',
    '  } catch (error) {',
    '    const msg = error instanceof Error ? error.message : String(error);',
    '    if (/not supported|unsupported|unknown method|not implemented|not a function/i.test(msg)) return explicit ?? selected ?? configured;',
    '    throw error;',
    '  }',
    '  if (liveProfiles === undefined) return explicit ?? selected ?? configured;',
    '  __kikiLiveProfiles = liveProfiles;',
    '  const has = (pid) => liveProfiles.some((item) => item.profileId === pid);',
    '  if (explicit !== undefined) {',
    '    if (!has(explicit)) {',
    `      console.log(${JSON.stringify(PROFILE_REQUIRED)} + JSON.stringify({ reason: "profile_not_found", requestedProfileId: explicit, profiles: liveProfiles }));`,
    '      throw new Error(`Ego Lite profile "${explicit}" was not found`);',
    '    }',
    '    return explicit;',
    '  }',
    '  if (selected !== undefined) {',
    '    if (has(selected)) return selected;',
    '    if (__kikiBound.selectedBound === true) {',
    `      console.log(${JSON.stringify(PROFILE_REQUIRED)} + JSON.stringify({ reason: "profile_not_found", requestedProfileId: selected, profiles: liveProfiles }));`,
    '      throw new Error(`Selected Ego Lite profile "${selected}" is no longer available`);',
    '    }',
    '  }',
    '  if (configured !== undefined) {',
    '    if (!has(configured)) {',
    `      console.log(${JSON.stringify(PROFILE_REQUIRED)} + JSON.stringify({ reason: "profile_not_found", requestedProfileId: configured, profiles: liveProfiles }));`,
    '      throw new Error(`Configured Ego Lite profile "${configured}" was not found`);',
    '    }',
    '    return configured;',
    '  }',
    '  if (liveProfiles.length === 1) return liveProfiles[0].profileId;',
    '  const defaults = liveProfiles.filter((item) => item.isDefault === true);',
    '  if (defaults.length === 1) return defaults[0].profileId;',
    '  if (liveProfiles.length > 1) {',
    `    console.log(${JSON.stringify(PROFILE_REQUIRED)} + JSON.stringify({ reason: "profile_ambiguous", profiles: liveProfiles }));`,
    '    throw new Error("Multiple Ego Lite profiles are available and no unique default is set; choose a profileId explicitly");',
    '  }',
    '  return undefined;',
    '};',
  ];
}

function egoOpenTaskLines(analysis?: Pick<EgoScriptBindingAnalysis, 'declaresTopLevelTaskSpace' | 'declaresTopLevelListTaskSpaces'>): string[] {
  const openSpaceCall = analysis?.declaresTopLevelTaskSpace === true ? 'globalThis.taskSpace' : 'taskSpace';
  const spacesLine = analysis?.declaresTopLevelListTaskSpaces === true
    ? '  const __kikiListFn = __kikiListTaskSpacesFn();\n  const spaces = typeof __kikiListFn === "function" ? await __kikiListFn() : undefined;'
    : '  const spaces = typeof listTaskSpaces === "function" ? await listTaskSpaces() : undefined;';
  const afterSpacesLines = analysis?.declaresTopLevelListTaskSpaces === true
    ? [
        '  const __kikiAfterListFn = __kikiListTaskSpacesFn();',
        '  if (actualProfile === undefined && typeof __kikiAfterListFn === "function" && openedId !== undefined) {',
        '    const afterSpaces = await __kikiAfterListFn();',
      ]
    : [
        '  if (actualProfile === undefined && typeof listTaskSpaces === "function" && openedId !== undefined) {',
        '    const afterSpaces = await listTaskSpaces();',
      ];
  return [
    ...egoProfileHelpersLines(),
    '  let __kikiResolvedProfile;',
    '  let __kikiOpenedProfile;',
    '  let __kikiCreatedPrimary;',
    'const __kikiOpenTask = async () => {',
    '  __kikiResolvedProfile = await __kikiResolveProfile();',
    '  const expectedProfile = typeof __kikiBound.expectedProfileId === "string" && __kikiBound.expectedProfileId.trim() !== "" ? __kikiBound.expectedProfileId.trim() : undefined;',
    '  if (expectedProfile !== undefined && __kikiResolvedProfile !== expectedProfile) {',
    `    console.log(${JSON.stringify(PROFILE_MISMATCH)} + JSON.stringify({ reason: "profile_mismatch", expectedProfileId: expectedProfile, actualProfileId: __kikiResolvedProfile, ...(Array.isArray(__kikiLiveProfiles) ? { profiles: __kikiLiveProfiles } : {}) }));`,
    '    throw new Error(`Ego Lite default profile changed after approval from "${expectedProfile}" to "${String(__kikiResolvedProfile ?? "none")}"`);',
    '  }',
    '  let targetName = __kikiBound.name;',
    '  let id = typeof __kikiBound.spaceId === "number" && Number.isSafeInteger(__kikiBound.spaceId) && __kikiBound.spaceId >= 0',
    '    ? __kikiBound.spaceId',
    '    : typeof __kikiBound.spaceId === "string" && /^\\d+$/.test(__kikiBound.spaceId) ? Number(__kikiBound.spaceId) : undefined;',
    '  if (__kikiResolvedProfile !== undefined && __kikiResolvedProfile !== __kikiBound.profileId) {',
    '    const mapped = __kikiBound.profileSpaces && typeof __kikiBound.profileSpaces === "object" ? __kikiBound.profileSpaces[__kikiResolvedProfile] : undefined;',
    '    if (mapped && typeof mapped.name === "string" && mapped.name !== "") {',
    '      targetName = mapped.name;',
    '      id = typeof mapped.spaceId === "number" && Number.isSafeInteger(mapped.spaceId) && mapped.spaceId >= 0 ? mapped.spaceId : undefined;',
    '    } else if (typeof __kikiBound.sessionId === "string" && typeof __kikiBound.agentId === "string") {',
    '      const { createHash } = await import("node:crypto");',
    '      const __kikiParts = [__kikiBound.sessionId, __kikiBound.agentId, `profile:${__kikiResolvedProfile}`];',
    '      if (typeof __kikiBound.connectionId === "string" && __kikiBound.connectionId !== "" && __kikiBound.connectionId !== "ego-lite") __kikiParts.push(`conn:${__kikiBound.connectionId}`);',
    '      if (typeof __kikiBound.place === "string" && __kikiBound.place !== "") __kikiParts.push(`place:${__kikiBound.place}`);',
    '      targetName = `kiki-${createHash("sha256").update(__kikiParts.join("\\0")).digest("hex")}`.slice(0, 80);',
    '      id = undefined;',
    '    }',
    '  }',
    '  const expectedSpaceId = typeof __kikiBound.expectedSpaceId === "number" && Number.isSafeInteger(__kikiBound.expectedSpaceId) && __kikiBound.expectedSpaceId >= 0 ? __kikiBound.expectedSpaceId : undefined;',
    spacesLine,
    '  let opened;',
    '  if (expectedSpaceId !== undefined) {',
    '    const pinnedLive = Array.isArray(spaces) ? spaces.find((item) => item !== null && typeof item === "object" && item.closed !== true && Number(item.spaceId ?? item.id) === expectedSpaceId) : undefined;',
    '    if (Array.isArray(spaces) && !pinnedLive) {',
    `      console.log(${JSON.stringify(PROFILE_MISMATCH)} + JSON.stringify({ reason: "space_changed", expectedSpaceId, expectedProfileId: __kikiResolvedProfile }));`,
    '      throw new Error(`Pinned Ego Lite space ${String(expectedSpaceId)} is no longer live`);',
    '    }',
    '    const pinnedProfile = __kikiProfileOf(pinnedLive);',
    '    if (__kikiResolvedProfile !== undefined && pinnedProfile !== undefined && pinnedProfile !== __kikiResolvedProfile) {',
    `      console.log(${JSON.stringify(PROFILE_MISMATCH)} + JSON.stringify({ reason: "profile_mismatch", expectedProfileId: __kikiResolvedProfile, actualProfileId: pinnedProfile, spaceId: expectedSpaceId, name: pinnedLive && pinnedLive.name }));`,
    '      throw new Error(`Ego Lite space ${String(expectedSpaceId)} belongs to profile "${pinnedProfile}" instead of "${__kikiResolvedProfile}"`);',
    '    }',
    `    opened = await ${openSpaceCall}(expectedSpaceId);`,
    '    __kikiCreatedPrimary = false;',
    '  } else {',
    '    if (id !== undefined) {',
    '      if (!Array.isArray(spaces)) {',
    `        opened = await ${openSpaceCall}(id);`,
    '      } else {',
    '        const live = spaces.find((item) => item !== null && typeof item === "object" && item.closed !== true && Number(item.spaceId ?? item.id) === id);',
    '        if (live) {',
    '          const liveProfile = __kikiProfileOf(live);',
    '          if (__kikiResolvedProfile !== undefined && liveProfile !== undefined && liveProfile !== __kikiResolvedProfile) {',
    `            console.log(${JSON.stringify(PROFILE_MISMATCH)} + JSON.stringify({ reason: "profile_mismatch", expectedProfileId: __kikiResolvedProfile, actualProfileId: liveProfile, spaceId: id, name: live.name }));`,
    '            throw new Error(`Ego Lite space ${String(id)} belongs to profile "${liveProfile}" instead of "${__kikiResolvedProfile}"`);',
    '          }',
    `          opened = await ${openSpaceCall}(id);`,
    '          __kikiCreatedPrimary = false;',
    '        }',
    '      }',
    '    }',
    '    if (opened === undefined) {',
    '      const byName = Array.isArray(spaces)',
    '        ? spaces.find((item) => item !== null && typeof item === "object" && item.closed !== true && item.name === targetName)',
    '        : undefined;',
    '      if (byName) {',
    '        const byNameProfile = __kikiProfileOf(byName);',
    '        if (__kikiResolvedProfile !== undefined && byNameProfile !== undefined && byNameProfile !== __kikiResolvedProfile) {',
    `          console.log(${JSON.stringify(PROFILE_MISMATCH)} + JSON.stringify({ reason: "profile_mismatch", expectedProfileId: __kikiResolvedProfile, actualProfileId: byNameProfile, spaceId: Number(byName.spaceId ?? byName.id), name: byName.name }));`,
    '          throw new Error(`Ego Lite space "${byName.name}" belongs to profile "${byNameProfile}" instead of "${__kikiResolvedProfile}"`);',
    '        }',
    '      }',
    '      const existingId = byName && byName.ownership === "agent" ? Number(byName.spaceId ?? byName.id) : NaN;',
    '      if (Number.isSafeInteger(existingId) && existingId >= 0) {',
    `        opened = await ${openSpaceCall}(existingId);`,
    '        __kikiCreatedPrimary = false;',
    '      } else if (!byName && typeof __kikiResolvedProfile === "string" && __kikiResolvedProfile !== "") {',
    `        opened = await ${openSpaceCall}(targetName, { profileId: __kikiResolvedProfile });`,
    '        if (Array.isArray(spaces)) __kikiCreatedPrimary = true;',
    '      } else {',
    `        opened = await ${openSpaceCall}(targetName);`,
    '        if (Array.isArray(spaces)) __kikiCreatedPrimary = !byName;',
    '      }',
    '    }',
    '  }',
    '  const openedId = opened && (opened.spaceId ?? opened.id);',
    '  let actualProfile = __kikiProfileOf(opened);',
    ...afterSpacesLines,
    '    if (Array.isArray(afterSpaces)) {',
    '      const matched = afterSpaces.find((item) => item !== null && typeof item === "object" && item.closed !== true && Number(item.spaceId ?? item.id) === Number(openedId));',
    '      actualProfile = __kikiProfileOf(matched);',
    '    }',
    '  }',
    '  if (expectedSpaceId !== undefined && Number(openedId) !== expectedSpaceId) {',
    `    console.log(${JSON.stringify(PROFILE_MISMATCH)} + JSON.stringify({ reason: "space_changed", expectedSpaceId, actualSpaceId: openedId, expectedProfileId: __kikiResolvedProfile, actualProfileId: actualProfile, ...(Array.isArray(__kikiLiveProfiles) ? { profiles: __kikiLiveProfiles } : {}) }));`,
    '    throw new Error(`Ego Lite opened space ${String(openedId)} instead of pinned space ${String(expectedSpaceId)}`);',
    '  }',
    '  if (__kikiResolvedProfile !== undefined) {',
    '    if (actualProfile === undefined) {',
    `      console.log(${JSON.stringify(PROFILE_MISMATCH)} + JSON.stringify({ reason: "profile_unverified", expectedProfileId: __kikiResolvedProfile, spaceId: openedId, name: opened && opened.name, ...(Array.isArray(__kikiLiveProfiles) ? { profiles: __kikiLiveProfiles } : {}) }));`,
    '      throw new Error(`Ego Lite could not verify that space ${String(openedId ?? targetName)} belongs to profile "${__kikiResolvedProfile}"`);',
    '    }',
    '    if (actualProfile !== __kikiResolvedProfile) {',
    `      console.log(${JSON.stringify(PROFILE_MISMATCH)} + JSON.stringify({ reason: "profile_mismatch", expectedProfileId: __kikiResolvedProfile, actualProfileId: actualProfile, spaceId: openedId, name: opened && opened.name, ...(Array.isArray(__kikiLiveProfiles) ? { profiles: __kikiLiveProfiles } : {}) }));`,
    '      throw new Error(`Ego Lite opened profile "${actualProfile}" instead of expected profile "${__kikiResolvedProfile}"`);',
    '    }',
    '  }',
    '  __kikiOpenedProfile = actualProfile;',
    '  return opened;',
    '};',
    'const task = await __kikiOpenTask();',
  ];
}

export function egoPrelude(bound: EgoBound, includePage = true, analysis?: Pick<EgoScriptBindingAnalysis, 'declaresTopLevelTaskSpace' | 'declaresTopLevelCreateTaskSpace' | 'declaresTopLevelListTaskSpaces'>): string {
  const lines = [
    `const __kikiBound = JSON.parse(${serializeBound(bound)});`,
    ...egoRuntimeHooksLines(analysis),
    ...egoOpenTaskLines(analysis),
  ];
  if (bound.label !== undefined && bound.label !== '' && bound.pageInstance !== undefined && bound.pageInstance !== '') {
    lines.push(
      'if (typeof task.tabs !== "function") {',
      `  console.log(${JSON.stringify(PAGE_MISMATCH)} + JSON.stringify({ label: __kikiBound.label, expectedPageInstance: __kikiBound.pageInstance, reason: "tabs_unavailable" }));`,
      '  throw new Error(`Cannot verify page instance for selected Ego Lite tab "${__kikiBound.label}"`);',
      '}',
      'const __kikiLiveTabs = await task.tabs();',
      'if (!Array.isArray(__kikiLiveTabs)) {',
      `  console.log(${JSON.stringify(PAGE_MISMATCH)} + JSON.stringify({ label: __kikiBound.label, expectedPageInstance: __kikiBound.pageInstance, reason: "tabs_unavailable" }));`,
      '  throw new Error(`Cannot verify page instance for selected Ego Lite tab "${__kikiBound.label}"`);',
      '}',
      'const __kikiMatchedTab = __kikiLiveTabs.find((tab) => tab && tab.label === __kikiBound.label);',
      'const __kikiActualPageInstance = __kikiPageInstanceOf(__kikiMatchedTab);',
      'if (!__kikiMatchedTab || __kikiActualPageInstance !== __kikiBound.pageInstance) {',
      `  console.log(${JSON.stringify(PAGE_MISMATCH)} + JSON.stringify({ label: __kikiBound.label, expectedPageInstance: __kikiBound.pageInstance, actualPageInstance: __kikiActualPageInstance }));`,
      '  throw new Error(`Selected Ego Lite tab "${__kikiBound.label}" changed page instance; list and select the tab again`);',
      '}',
    );
  }
  if (includePage && bound.label !== undefined && bound.label !== '') {
    lines.push('const page = task.page(__kikiBound.label);');
  }
  lines.push(`console.log(${JSON.stringify(PRELUDE)} + JSON.stringify({ spaceId: task.spaceId ?? task.id, name: task.name, closed: task.closed === true, ...(__kikiOpenedProfile !== undefined ? { profileId: __kikiOpenedProfile } : {}), ...(__kikiCreatedPrimary !== undefined ? { created: __kikiCreatedPrimary } : {}) }));`);
  return lines.join('\n');
}

export interface EgoScriptRequirements {
  readonly analysis: EgoScriptBindingAnalysis;
  readonly needsPage: boolean;
  readonly needsTask: boolean;
}

export function egoScriptRequirements(body: string, label?: string): EgoScriptRequirements {
  const analysis = analyzeEgoScriptBindings(body);
  const hasLabel = label !== undefined && label !== '';
  const needsPage = hasLabel && !analysis.declaresTopLevelPage && (analysis.usesFreePage || analysis.usesFreeEval);
  const needsTask = !analysis.declaresTopLevelTask && (analysis.usesFreeTask || needsPage || analysis.usesFreeEval);
  return { analysis, needsPage, needsTask };
}

export function egoProgram(bound: EgoBound, body: string, shotDir?: string, requirements?: EgoScriptRequirements): string {
  const { analysis, needsPage, needsTask } = requirements ?? egoScriptRequirements(body, bound.label);
  const shot = shotDir === undefined || shotDir === '' ? '' : `const shotDir = ${JSON.stringify(shotDir)};\n`;
  if (!needsTask) {
    const headerLines = [
      `const __kikiBound = JSON.parse(${serializeBound(bound, false)});`,
      ...egoRuntimeHooksLines(analysis),
    ];
    if (bound.explicitProfileId !== undefined && bound.explicitProfileId !== '') {
      headerLines.push(...egoProfileHelpersLines(), 'await __kikiResolveProfile();');
    }
    return `${headerLines.join('\n')}\n${shot}${body}\n__kikiEmitOwned();\n`;
  }
  return `${egoPrelude(bound, needsPage, analysis)}\n${shot}${body}\n__kikiEmitOwned();\nconsole.log(${JSON.stringify(FINISH)} + JSON.stringify({ spaceId: task.spaceId ?? task.id, closed: task.closed === true }));\n`;
}

export function egoCleanupScript(input: {
  readonly name: string;
  readonly targets?: readonly EgoCleanupTarget[];
  readonly spaceIds: readonly number[];
  readonly ownedSpaceIds?: readonly number[];
}): string {
  const targets = input.targets ?? [{ name: input.name }];
  const ownedSpaceIds = input.ownedSpaceIds ?? input.spaceIds;
  const payload = JSON.stringify(JSON.stringify({ name: input.name, targets, ownedSpaceIds }));
  return [
    `const __kikiBound = JSON.parse(${payload});`,
    ...egoRuntimeHooksLines(),
    'const __kikiProfileOf = (item) => (item && typeof item === "object" && typeof item.profileId === "string" && item.profileId.trim() !== "" ? item.profileId.trim() : undefined);',
    'const __kikiMatchesPrimary = (entry, sid, targets) => targets.some((target) => {',
    '  if (!target || typeof target.name !== "string" || entry.name !== target.name) return false;',
    '  const targetSid = typeof target.spaceId === "number" && Number.isSafeInteger(target.spaceId) && target.spaceId >= 0 ? target.spaceId : undefined;',
    '  if (targetSid !== undefined && sid !== targetSid) return false;',
    '  const liveProfile = __kikiProfileOf(entry);',
    '  if (typeof target.profileId === "string" && target.profileId !== "" && liveProfile !== undefined && liveProfile !== target.profileId) return false;',
    '  return true;',
    '});',
    'const __kikiMatchesOwned = (sid, ownedIds) => ownedIds.has(sid);',
    'const __kikiSpaces = typeof listTaskSpaces === "function" ? await listTaskSpaces() : [];',
    'const __kikiTargets = Array.isArray(__kikiBound.targets) ? __kikiBound.targets : [];',
    'const __kikiOwnedIds = new Set(Array.isArray(__kikiBound.ownedSpaceIds) ? __kikiBound.ownedSpaceIds : []);',
    'const __kikiFinishErrors = [];',
    'for (const __kikiEntry of Array.isArray(__kikiSpaces) ? __kikiSpaces : []) {',
    '  if (!__kikiEntry || typeof __kikiEntry !== "object" || __kikiEntry.closed === true) continue;',
    '  if (__kikiEntry.ownership !== "agent") continue;',
    '  const __kikiSid = Number(__kikiEntry.spaceId ?? __kikiEntry.id);',
    '  if (!Number.isSafeInteger(__kikiSid) || __kikiSid < 0) continue;',
    '  if (!__kikiMatchesPrimary(__kikiEntry, __kikiSid, __kikiTargets) && !__kikiMatchesOwned(__kikiSid, __kikiOwnedIds)) continue;',
    '  const __kikiSpace = await taskSpace(__kikiSid);',
    '  await __kikiCloseBlankUnknownTabs(__kikiSpace);',
    '  try {',
    '    await __kikiSpace.finish({ keep: [] });',
    '  } catch (error) {',
    '    __kikiFinishErrors.push({ spaceId: __kikiSid, message: error instanceof Error ? error.message : String(error) });',
    '  }',
    '}',
    'const __kikiAfter = typeof listTaskSpaces === "function" ? await listTaskSpaces() : [];',
    'if (!Array.isArray(__kikiAfter)) throw new Error("Ego Lite listTaskSpaces did not return an array after cleanup");',
    'const __kikiStillAliveEntries = __kikiAfter',
    '  .filter((item) => item && typeof item === "object" && item.closed !== true)',
    '  .map((item) => ({ item, id: Number(item.spaceId ?? item.id) }))',
    '  .filter(({ item, id }) => Number.isSafeInteger(id) && id >= 0 && (__kikiMatchesPrimary(item, id, __kikiTargets) || __kikiMatchesOwned(id, __kikiOwnedIds)));',
    'const __kikiStillAlive = __kikiStillAliveEntries.map(({ id }) => id);',
    'const __kikiStillAgentIds = new Set(__kikiStillAliveEntries.filter(({ item }) => item.ownership === "agent").map(({ id }) => id));',
    'const __kikiFailed = __kikiFinishErrors.filter((entry) => __kikiStillAgentIds.has(entry.spaceId));',
    `console.log(${JSON.stringify(OWNED)} + JSON.stringify({ spaceIds: __kikiStillAlive }));`,
    `console.log(${JSON.stringify(FINISH)} + JSON.stringify({ closed: __kikiStillAlive.length === 0, ...(__kikiFailed.length > 0 ? { errors: __kikiFailed } : {}) }));`,
    '',
  ].join('\n');
}
