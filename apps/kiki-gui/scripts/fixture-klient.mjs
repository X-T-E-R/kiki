import { createHash } from 'node:crypto';
import { tsImport } from 'tsx/esm/api';
import { filterOpsForGrade, gradeFor, redactSnapshotForGrade } from './fixture-transcript.mjs';
import { browseFolder } from './fixture-worktrees.mjs';
import { callImportService } from './fixture-plugin-import.mjs';
import { callAgentMediaService, callMediaService } from './fixture-media.mjs';

function now() { return new Date().toISOString(); }

// Load the production wire validators, not the engine/dispatcher or a user home.
/** Stable digest for the ids and revisions the fixture mints. */
const fixtureHash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** The resolved projection a fixture package reports; prose lives in the files map. */
const fixtureRecipeResolved = (summary) => ({
  revision: summary.revision,
  branches: {
    main: { system: 'Ship the result and name the evidence.', steering: 'Take the next useful step.', steering_on_turn: true, steering_on_input: true, steering_interval_steps: 0, fields: {} },
    sub: { system: 'Ship the result and name the evidence.', steering: 'Take the next useful step.', fields: {} },
    independent: { fields: {} },
  },
  dependencies: [],
  origins: [
    { position: 'main', slot: 'system', source: summary.source.locator, manifest_id: summary.manifest_id, version: summary.version, file: 'main.md' },
    { position: 'main', slot: 'steering', source: summary.source.locator, manifest_id: summary.manifest_id, version: summary.version, file: 'steer.md' },
  ],
  model: { temperature: 0.2 },
  model_origins: { temperature: { source: summary.source.locator, manifest_id: summary.manifest_id, version: summary.version } },
});

/** A minimal canonical manifest, so the author workbench has real TOML to edit. */
const fixtureRecipeToml = (summary) => [
  'schema_version = 1',
  `id = "${summary.manifest_id}"`,
  `name = "${summary.name}"`,
  `version = "${summary.version}"`,
  '',
  '[prompts]',
  'system = { file = "main.md" }',
  'steering = { file = "steer.md" }',
  '',
  '[model]',
  'temperature = 0.2',
  '',
].join('\n');

const codec = await tsImport('../../../packages/klient/src/transports/codec.ts', import.meta.url);
const view = await tsImport('../../../packages/klient/src/contract/session/view.ts', import.meta.url);
const { globalContract } = await tsImport('../../../packages/klient/src/contract/index.ts', import.meta.url);
const { globalEvents } = await tsImport('../../../packages/klient/src/contract/global/events.ts', import.meta.url);
const { agentEvents } = await tsImport('../../../packages/klient/src/contract/agent/events.ts', import.meta.url);
const busEvents = new Map(Object.values(globalEvents).filter((event) => event.kind === 'bus').map((event) => [event.type, event.schema]));
const agentStreamEvents = new Map(Object.values(agentEvents).filter((event) => event.kind === 'stream').map((event) => [event.type, event.schema]));
const terminalWire = await tsImport('../../../packages/protocol/src/ws-control.ts', import.meta.url);
const { modelCatalogItemSchema } = await tsImport('../../../packages/protocol/src/modelCatalog.ts', import.meta.url);
// The production bounded-content functions: a fixture that cuts a body must cut
// it exactly the way kap-server does, and read segments back the same way.
const bounded = await tsImport('../../../packages/kap-server/src/transport/klient/boundedContent.ts', import.meta.url);
// The production page and reset windows: a page is cut to the same byte window
// kap-server answers with, so a long history opens in bounded pages and its
// older items arrive through `next_cursor`, never as one oversized body.
const boundedTranscript = await tsImport('../../../packages/kap-server/src/transport/klient/boundedTranscript.ts', import.meta.url);
const { SessionViewTarget } = await tsImport('../../../packages/kap-server/src/transport/klient/sessionViewTarget.ts', import.meta.url);

function toViewEnvelope(sessionId, frame) {
  const payload = frame.payload !== null && typeof frame.payload === 'object'
    ? { type: frame.type, ...frame.payload }
    : frame.payload;
  return {
    type: frame.type,
    session_id: frame.session_id ?? sessionId,
    seq: frame.seq ?? 0,
    epoch: frame.epoch ?? '',
    timestamp: frame.timestamp ?? now(),
    volatile: frame.volatile,
    payload,
  };
}
/** kap-server `readSessionViewTranscriptPage` window (sessionViewReads.ts). */
const TRANSCRIPT_PAGE_WINDOW_BYTES = 64 * 1024;
const transcriptModel = await tsImport('../../../packages/transcript/src/index.ts', import.meta.url);
const inlineMedia = await tsImport('../../../packages/kap-server/src/services/inlineMedia.ts', import.meta.url);
/** Whether a page's `next_cursor` (an item key or its digest anchor) names this item key. */
export const historyAnchorMatches = boundedTranscript.historyAnchorMatches;
export const transcriptItemId = transcriptModel.itemId;
const terminalControls = {
  terminal_attach: terminalWire.terminalAttachMessageSchema,
  terminal_detach: terminalWire.terminalDetachMessageSchema,
  terminal_input: terminalWire.terminalInputMessageSchema,
  terminal_resize: terminalWire.terminalResizeMessageSchema,
};

const GOAL_AGENT_PANEL = {
  context: 'live',
  owner: { profile: 'agent', agent_id: 'main' },
  available: true,
  profile: {
    name: 'agent',
    description: 'Fixture release coordinator.',
    source: 'builtin',
    model: 'fixture/kiki-pro',
    thinking_effort: 'high',
    profile_source: 'registered',
    subagent_policy: 'advisory',
  },
  targets: [
    {
      profile: 'researcher',
      route: 'researcher',
      description: 'Research release evidence.',
      executor: 'native',
      model_alias: 'fixture/kiki-lite',
      model_source: 'profile',
      thinking_effort: 'low',
      effort_source: 'model',
      dispatch_policy: 'advisory',
      recommendation_status: 'preferred',
      advisory_deviation: false,
      defaults_available: true,
      launch_allowed: true,
    },
    {
      profile: 'reviewer',
      route: 'reviewer',
      description: 'Review release evidence.',
      executor: 'native',
      model_alias: 'fixture/kiki-pro',
      model_source: 'profile',
      thinking_effort: 'high',
      effort_source: 'profile',
      dispatch_policy: 'strict',
      recommendation_status: 'allowed_nonpreferred',
      advisory_deviation: true,
      defaults_available: true,
      launch_allowed: true,
    },
  ],
  tools: [],
  skills: [],
};

function invalid(message, code = 40001) { return Object.assign(new Error(message), { code }); }
/**
 * A machine with nothing signed in: the answer a scenario gets for free, so a
 * scenario that wants to show a stored credential seeds only the fields it
 * cares about. Never invents an account — an unknown account stays unknown.
 */
function originalProbeDefaults(request) {
  return {
    provider: request?.provider,
    home_dir: request?.home_dir ?? '/home/fixture/.original',
    storage_backend: null,
    state: 'signed_out',
    account: { state: 'unknown' },
    can_connect: false,
  };
}
function parse(schema, value) {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw invalid(parsed.error.message);
  return parsed.data;
}

function catchUp(session, agentId, since) {
  const result = session.transcript.catchup(agentId, since.seq);
  // The legacy projector asks for an entry *at* since; ordered views only need
  // consecutive entries after it, including a baseline not present in the journal.
  let next = since.seq;
  const complete = (since.epoch === undefined || since.epoch === result.epoch)
    && since.seq <= result.through_seq
    && result.batches.every((batch) => batch.seq === ++next)
    && next === result.through_seq;
  return { ...result, complete, batches: complete ? result.batches : [] };
}


/**
 * Re-derives `usage_effective` / `usage_sources` from the stored branches using
 * the engine's own rule: a branch value applies unless it would widen the
 * shared cap, in which case the shared value stands. This is the projection the
 * read path reports, not a second place where usage is decided.
 */
function resolveUsageProjection(model) {
  const shared = {
    thinking_effort: model.parameters?.thinking_effort,
    service_tier: model.parameters?.service_tier ?? model.service_tier,
    max_completion_tokens: model.parameters?.max_completion_tokens,
    auto_compact: model.overrides?.autoCompact ?? model.auto_compact,
    context_budget: model.overrides?.contextBudget ?? model.context_budget,
  };
  const positions = {
    sub: {},
    main: model.usage?.main,
    independent: model.usage?.independent,
  };
  for (const position of ['main', 'sub', 'independent']) {
    const values = {};
    const sources = {};
    for (const key of Object.keys(shared)) {
      if (shared[key] !== undefined) {
        values[key] = shared[key];
        sources[key] = key === 'auto_compact' ? '[models.*.auto_compact]'
          : key === 'context_budget' ? '[models.*.context_budget]'
          : '[models.*.parameters]';
      }
    }
    for (const key of Object.keys(shared)) {
      const value = positions[position]?.[key];
      if (value === undefined) continue;
      if ((key === 'context_budget' || key === 'max_completion_tokens')
        && typeof value === 'number' && typeof shared[key] === 'number' && shared[key] < value) continue;
      values[key] = value;
      sources[key] = `[models.*.usage.${position}.${key}]`;
    }
    model.usage_effective = { ...model.usage_effective, [position]: values };
    model.usage_sources = { ...model.usage_sources, [position]: sources };
  }
}

/**
 * The usage policy patch merges field by field, the way the engine stores it:
 * a `null` field clears that one difference, a `null` branch clears every
 * difference for that position, and a `null` `usage` clears the whole layer.
 * Nothing else about the model is touched, so one branch can be edited without
 * disturbing the other.
 */
function mergeUsagePolicy(model, patch) {
  if (patch === undefined || patch === null) {
    if (patch === null) delete model.usage;
    return;
  }
  const usage = { ...(model.usage ?? {}) };
  for (const [position, branch] of Object.entries(patch)) {
    if (branch === null) { delete usage[position]; continue; }
    const next = { ...(usage[position] ?? {}) };
    for (const [field, value] of Object.entries(branch)) {
      if (value === null) delete next[field];
      else next[field] = value;
    }
    usage[position] = next;
  }
  model.usage = usage;
}

/**
 * The two prompt objects are whole objects with a branch per identity, and the
 * engine reads four states apart. A patch therefore replaces the object it
 * names and leaves the other one alone; a `null` clears only what it names.
 */
function applyPromptObjects(model, patch) {
  for (const key of ['cognition', 'prompt_overrides']) {
    if (patch[key] === undefined) continue;
    if (patch[key] === null) delete model[key];
    else model[key] = structuredClone(patch[key]);
  }
}

const COGNITION_SLOTS = ['overlay', 'steering', 'anchor'];
const COGNITION_CHANNELS = {
  overlay: 'cognition_overlay',
  steering: 'cognition_steering',
  anchor: 'cognition_anchor',
};

/** The author files a fixture model already refers to; a real home reads them. */
function fixtureCognitionFileSources(model) {
  return model.__cognition_files ?? {};
}

function cognitionSlotBody(slot, value, files) {
  const channel = COGNITION_CHANNELS[slot];
  if (value === undefined) {
    return { channel, source: 'unset', writable: true, source_read_only: false };
  }
  if (typeof value === 'object' && !Array.isArray(value)) {
    // `{text}` is a body stored on the model; an empty string is an explicit
    // empty body, not an absent one.
    return { channel, source: 'inline', text: value.text, writable: true, source_read_only: false };
  }
  const refs = Array.isArray(value) ? value : [value];
  const resolved = refs.map((ref) => {
    const file = files[ref];
    return file === undefined
      ? { path: ref, text: '', error: 'The referenced file could not be read.' }
      : { path: ref, text: file };
  });
  const failed = resolved.some((file) => file.error !== undefined);
  return {
    channel,
    source: 'files',
    text: resolved.map((file) => file.text).join('\n'),
    files: resolved,
    // `writable` means "may be edited into a body stored on the model", not
    // "the referenced file may be written" — that stays read-only always. A
    // slot whose file could not be read is never a save target, because an
    // empty box would look like a decision the person made.
    writable: !failed,
    source_read_only: true,
    ...(failed ? { error: 'The referenced file could not be read.' } : {}),
  };
}

/**
 * The manual prompt bodies, projected from what the model stores.
 *
 * This is the saved manual text, not the aggregate a Recipe or a profile
 * produces: the effective source of a channel is the resolver's answer, not this
 * projection's. Each identity picks a declared source — its own content, the
 * shared level, or nothing — and the identity that was actually chosen is what
 * `source_scope` reports.
 */
function projectCognitionBodies(model) {
  const files = fixtureCognitionFileSources(model);
  const cognition = model.cognition ?? {};
  const common = {};
  for (const slot of COGNITION_SLOTS) {
    common[slot] = cognitionSlotBody(slot, cognition[slot], files);
  }
  const branches = { common: { selection: 'common', source_scope: 'common', slots: common } };
  for (const position of ['main', 'independent']) {
    const branch = cognition[position];
    if (branch === 'off' || branch === undefined && !hasCommonSlot(cognition)) {
      branches[position] = {
        selection: 'off',
        source_scope: position,
        slots: Object.fromEntries(COGNITION_SLOTS.map((slot) => [slot, cognitionSlotBody(slot, undefined, files)])),
      };
      continue;
    }
    if (branch === undefined) {
      branches[position] = { selection: 'common', source_scope: 'common', slots: common };
      continue;
    }
    // A custom branch is a whole object: a slot it does not declare stays unset
    // rather than quietly falling back to the shared value.
    branches[position] = {
      selection: 'custom',
      source_scope: position,
      slots: Object.fromEntries(COGNITION_SLOTS.map((slot) => [slot, cognitionSlotBody(slot, branch[slot], files)])),
    };
  }
  return { revision: revisionOf(model), branches };
}

const hasCommonSlot = (cognition) => COGNITION_SLOTS.some((slot) => cognition[slot] !== undefined);

/**
 * A Recipe binding is a reference plus the snapshot that reference resolved to.
 *
 * `null` removes the reference and the snapshot with it: turning a recipe off
 * withdraws that package's contribution and nothing else, so any value the model
 * saved itself is left exactly as it was.
 */
function applyRecipeBinding(model, recipe, recipes) {
  if (recipe === undefined) return;
  if (recipe === null) {
    delete model.recipe;
    delete model.recipe_model_binding;
    return;
  }
  const found = recipes.find((entry) => entry.summary.installation_id === recipe);
  if (found === undefined) throw invalid('recipe.not_installed', 40414);
  model.recipe = recipe;
  model.recipe_model_binding = {
    installation_id: recipe,
    revision: found.resolved.revision,
    model: structuredClone(found.resolved.model),
    model_origins: structuredClone(found.resolved.model_origins),
    references: [{ surface: 'model', installation_id: recipe, revision: found.resolved.revision }],
  };
}

const MODEL_PROTOCOLS = new Set(['anthropic', 'openai', 'openai_responses', 'google-genai']);
const VENDOR_BASE_PROTOCOLS = {
  kimi: 'openai',
  vertexai: 'google-genai',
};

function explainFixtureModelProtocol(model, provider) {
  if (typeof model?.protocol === 'string' && MODEL_PROTOCOLS.has(model.protocol)) {
    return { effective_protocol: model.protocol, protocol_source: 'model' };
  }
  const providerType = provider?.type;
  if (typeof providerType === 'string') {
    if (MODEL_PROTOCOLS.has(providerType)) {
      return { effective_protocol: providerType, protocol_source: 'provider' };
    }
    const vendorProtocol = VENDOR_BASE_PROTOCOLS[providerType];
    if (vendorProtocol !== undefined) {
      return { effective_protocol: vendorProtocol, protocol_source: 'vendor' };
    }
  }
  if (typeof model?.effective_protocol === 'string' && MODEL_PROTOCOLS.has(model.effective_protocol)) {
    return {
      effective_protocol: model.effective_protocol,
      protocol_source: typeof model.protocol_source === 'string' ? model.protocol_source : undefined,
    };
  }
  return {};
}

function projectModelCatalogItem(model) {
  return modelCatalogItemSchema.parse(model);
}

function applyFixtureNativeToolsPatch(current, patch) {
  if (patch === undefined) return current;
  if (patch === null) return undefined;
  const next = current === undefined ? {} : structuredClone(current);
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (value === null) delete next[key];
    else next[key] = structuredClone(value);
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

function projectFixtureNativeTools(model, provider) {
  const providerTools = provider?.native_tools;
  const modelTools = model?.native_tools;
  const effective = {};
  const sources = { openai_responses: 'none', anthropic: 'none', 'google-genai': 'none' };
  for (const slot of ['openai_responses', 'anthropic', 'google-genai']) {
    if (modelTools?.[slot] !== undefined) {
      effective[slot] = structuredClone(modelTools[slot]);
      sources[slot] = 'model';
    } else if (providerTools?.[slot] !== undefined) {
      effective[slot] = structuredClone(providerTools[slot]);
      sources[slot] = 'provider';
    } else if (model?.native_tool_sources?.[slot] !== undefined) {
      sources[slot] = model.native_tool_sources[slot];
      if (model.effective_native_tools?.[slot] !== undefined) {
        effective[slot] = structuredClone(model.effective_native_tools[slot]);
      }
    }
  }
  const replay = modelTools?.replay_scope_headers ?? providerTools?.replay_scope_headers;
  if (replay !== undefined) effective.replay_scope_headers = [...replay];
  const maxPauseTurns = modelTools?.max_pause_turns ?? providerTools?.max_pause_turns;
  if (maxPauseTurns !== undefined) effective.max_pause_turns = maxPauseTurns;
  const summaryLimits = modelTools?.summary_limits ?? providerTools?.summary_limits;
  if (summaryLimits !== undefined) effective.summary_limits = structuredClone(summaryLimits);
  return {
    ...(providerTools === undefined ? {} : { provider_native_tools: structuredClone(providerTools) }),
    ...(Object.keys(effective).length > 0 ? { effective_native_tools: effective } : {}),
    native_tool_sources: sources,
  };
}

function revisionOf(value) {
  // Derived projections are the server's own answer rather than stored state, so
  // they must not move the revision: two reads of the same model have to produce
  // the same base_revision or every CAS would conflict with itself.
  const {
    usage_effective: _effective,
    usage_sources: _sources,
    effective_parameters: _effectiveParameters,
    parameter_sources: _parameterSources,
    cognition_bodies: _cognitionBodies,
    effective_protocol: _effectiveProtocol,
    protocol_source: _protocolSource,
    provider_native_tools: _providerNativeTools,
    effective_native_tools: _effectiveNativeTools,
    native_tool_sources: _nativeToolSources,
    issues: _issues,
    revision: _revision,
    ...stored
  } = value;
  return revisionOfValue(stored);
}

function revisionOfValue(value) {
  const canonical = (entry) => {
    if (Array.isArray(entry)) return `[${entry.map(canonical).join(',')}]`;
    if (entry !== null && typeof entry === 'object') {
      return `{${Object.entries(entry)
        .filter(([, item]) => item !== undefined)
        .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
        .sort()
        .join(',')}}`;
    }
    return JSON.stringify(entry) ?? 'null';
  };
  return canonical(value);
}

const MODEL_SWITCH_METHODS = new Set([
  'listModelSwitches', 'switchModel', 'getModelSwitch', 'updateModelSwitch',
  'cancelModelSwitch', 'recoverModelSwitch',
]);

function modelSwitchSeed(server, sessionId, agentId) {
  const seeded = server.scenario?.data.modelSwitches?.[sessionId]
    ?? server.scenario?.data.model_switches?.[sessionId];
  if (Array.isArray(seeded)) return seeded;
  if (seeded !== null && typeof seeded === 'object') {
    return seeded[agentId] ?? seeded.main ?? [];
  }
  return [];
}

/**
 * One conversation's MCP selection, remembered for the life of the fixture the
 * way the engine remembers it in the session document. The scenario declares what
 * each choice leads to (`connectionAfter` and `errorAfter`); nothing here
 * re-derives admission, which belongs to the engine.
 */
function mcpSessionOverrides(server, sessionId) {
  server.mcpOverrides ??= new Map();
  let store = server.mcpOverrides.get(sessionId);
  if (store !== undefined) return store;
  store = new Map();
  for (const entry of mcpCapabilitySeed(server, sessionId)) {
    if (entry.override === 'on' || entry.override === 'off') store.set(mcpLocatorKey(entry.locator), entry.override);
  }
  server.mcpOverrides.set(sessionId, store);
  return store;
}

function mcpLocatorKey(locator) {
  return locator.source === 'global' ? `global:${locator.name}` : `plugin:${locator.pluginId}:${locator.serverName}`;
}

function sameMcpLocator(left, right) {
  return left !== undefined
    && right !== undefined
    && left.source === right.source
    && mcpLocatorKey(left) === mcpLocatorKey(right);
}

/** The catalog this fixture serves, including what a rebuild would add. */
function mcpCapabilitySeed(server, sessionId) {
  const data = server.scenario?.data;
  const declared = data?.mcpSessionCapabilities?.[sessionId] ?? [];
  const added = server.mcpRebuilt === true ? data?.mcpSessionCapabilitiesAdded ?? [] : [];
  return [...declared, ...added];
}

/** One entry with this conversation's override applied. */
function mcpCapabilityAnswer(server, sessionId, entry) {
  const override = mcpSessionOverrides(server, sessionId).get(mcpLocatorKey(entry.locator)) ?? 'inherit';
  const capability = {
    ...entry,
    override,
    connection: entry.connectionAfter?.[override] ?? entry.connection,
  };
  // The declared error describes the source's own state. A choice this
  // conversation made replaces it, unless the scenario declares one for it.
  if (override === 'inherit') capability.error = entry.error;
  else capability.error = entry.errorAfter?.[override];
  // Fixture-only keys never reach the wire, which is what the contract parses.
  delete capability.connectionAfter;
  delete capability.errorAfter;
  delete capability.refusesOn;
  return structuredClone(capability);
}

function mcpCapabilityAnswers(server, sessionId) {
  return mcpCapabilitySeed(server, sessionId).map((entry) => mcpCapabilityAnswer(server, sessionId, entry));
}

function modelSwitchStore(server, session, agentId) {
  session.modelSwitches ??= new Map();
  let store = session.modelSwitches.get(agentId);
  if (store !== undefined) return store;
  store = new Map();
  for (const entry of modelSwitchSeed(server, session.record.id, agentId)) {
    if (entry?.input?.operationId !== undefined) store.set(entry.input.operationId, structuredClone(entry));
  }
  session.modelSwitches.set(agentId, store);
  return store;
}

function modelSwitchBinding(input, server) {
  const model = typeof input.selectedFromModel === 'string' && input.selectedFromModel !== ''
    ? input.selectedFromModel
    : typeof server.config.default_model === 'string' && server.config.default_model !== ''
      ? server.config.default_model
      : 'fixture/kiki-pro';
  return { model, thinking: input.thinking ?? 'high' };
}

function nextModelSwitchQueueIndex(session, store) {
  const operationIndexes = [...store.values()]
    .map((entry) => entry.queueIndex)
    .filter((index) => Number.isInteger(index) && index >= 0);
  const promptIndexes = (session.queuedPrompts ?? [])
    .map((entry) => entry.queue_position ?? entry.queuePosition)
    .filter((index) => Number.isInteger(index) && index >= 0);
  return Math.max(-1, ...operationIndexes, ...promptIndexes) + 1;
}

/** The canonical body of one scenario entity, reused by every read of it. */
export function canonicalEntity(session, key, entity) {
  const existing = session.boundedCanonical.get(key);
  if (existing !== undefined) return existing;
  session.boundedCanonical.set(key, entity);
  return entity;
}

/**
 * Cut the entities a scenario asked for with the production `boundedEntity`,
 * keeping one canonical body per entity so every preview and every segment
 * read agrees on the same revision. Entities outside the scenario's list pass
 * through untouched.
 */
export function boundScenarioEntities(session, snapshot) {
  const spec = session.boundedContent;
  if (spec === null || spec === undefined) return snapshot;
  const frames = new Set(spec.frames ?? []);
  const turns = new Set(spec.turns ?? []);
  const tasks = new Set(spec.tasks ?? []);
  const markers = new Set(spec.markers ?? []);
  const items = snapshot.items.map((item) => {
    if (item.kind === 'marker') {
      if (!markers.has(item.markerId)) return item;
      return bounded.boundedEntity(canonicalEntity(session, `marker:${item.markerId}`, item), { kind: 'marker', id: item.markerId });
    }
    if (item.kind !== 'turn') return item;
    const steps = item.steps.map((step) => ({
      ...step,
      frames: step.frames.map((frame) => frames.has(frame.frameId)
        ? bounded.boundedEntity(canonicalEntity(session, `frame:${frame.frameId}`, frame), { kind: 'frame', id: frame.frameId, turnId: item.turnId, stepId: step.stepId })
        : frame),
    }));
    const rebuilt = { ...item, steps };
    if (!turns.has(item.turnId)) return rebuilt;
    return bounded.boundedEntity(canonicalEntity(session, `turn:${item.turnId}`, rebuilt), { kind: 'turn', id: item.turnId });
  });
  return {
    ...snapshot,
    items,
    tasks: snapshot.tasks.map((task) => tasks.has(task.taskId)
      ? bounded.boundedEntity(canonicalEntity(session, `task:${task.taskId}`, task), { kind: 'task', id: task.taskId })
      : task),
  };
}

/**
 * The session snapshot is a bounded entity of its own: its root fields arrive
 * as previews with their refs, and the rest of a cut field is read through the
 * same content route. A scenario opts in with `bounded_content.root`.
 */
export function boundScenarioSnapshot(session, snapshot) {
  const normalized = Array.isArray(snapshot.subagents)
    ? {
        ...snapshot,
        subagents: snapshot.subagents.map((entry, index) => ({
          id: entry.id ?? `task-${entry.agent_id ?? index}`,
          session_id: entry.session_id ?? session.record.id,
          kind: entry.kind ?? 'subagent',
          created_at: entry.created_at ?? entry.started_at ?? now(),
          ...entry,
        })),
      }
    : snapshot;
  if (session.boundedContent?.root !== true) return normalized;
  return bounded.boundedEntity(
    canonicalEntity(session, 'snapshot:root', normalized),
    { kind: 'snapshot', id: '' },
    24 * 1024,
  );
}

export class FixtureKlient {
  constructor(server) { this.server = server; this.connections = new Map(); }

  /** The canonical entity a ref addresses, by the same source the ref names. */
  canonicalFor(session, ref, agentId = 'main') {
    const source = ref.source;
    if (source.kind === 'snapshot') return session.boundedCanonical.get('snapshot:root');
    if (source.kind === 'frame' || source.kind === 'turn' || source.kind === 'task' || source.kind === 'marker') {
      const seeded = session.boundedCanonical.get(`${source.kind}:${source.id}`);
      if (seeded !== undefined) return seeded;
    }
    return this.entityFor(session, agentId, source);
  }

  /**
   * The bytes behind an `inline:` / `inline-content:` media id a bounded page
   * substituted for a data URL, resolved through the production reader against
   * the same unbounded entity — undefined when the id names no current media.
   */
  async inlineMediaBytes(session, fileId) {
    if (inlineMedia.parseInlineMediaIdentity(fileId) === undefined) return undefined;
    const file = await inlineMedia.openPublishedInlineMedia(fileId, async (agentId, source) => this.entityFor(session, agentId, source));
    if (file === undefined) return undefined;
    const parts = [];
    for await (const chunk of file.stream()) parts.push(chunk);
    return { bytes: Buffer.concat(parts), mime: file.mediaType, name: file.name };
  }

  /**
   * An unbounded entity from the transcript the page is served from — what
   * kap-server's canonical read returns for a ref or inline media id the page
   * window cut.
   */
  entityFor(session, agentId, source) {
    const snapshot = this.server.transcriptSource(session, agentId);
    if (snapshot === undefined) return undefined;
    const turnOf = (turnId) => snapshot.items.find((item) => item.kind === 'turn' && item.turnId === turnId);
    switch (source.kind) {
      case 'turn': return turnOf(source.id);
      case 'marker': return snapshot.items.find((item) => item.kind === 'marker' && item.markerId === source.id);
      case 'frame': return turnOf(source.turnId)?.steps.find((step) => step.stepId === source.stepId)?.frames.find((frame) => frame.frameId === source.id);
      case 'task': return snapshot.tasks.find((task) => task.taskId === source.id);
      case 'attachment': return snapshot.attachments.find((attachment) => attachment.attachmentId === source.id);
      case 'prompt': return snapshot.prompts.find((prompt) => prompt.promptId === source.id);
      case 'interaction': return snapshot.interactions.find((interaction) => interaction.interactionId === source.id);
      case 'todo': return snapshot.todos.find((todo) => todo.todoId === source.id);
      case 'meta': return snapshot.meta;
      default: return undefined;
    }
  }

  executeProcedureCall(body) {
    const { procedure, params } = codec.parseKlientCallRequest(body);
    const agentPanelRead =
      procedure.scope === 'agent' &&
      procedure.service === 'agentPanelService' &&
      procedure.method === 'read';
    const agentPlanStatus =
      procedure.scope === 'agent' &&
      procedure.service === 'agentPlanService' &&
      procedure.method === 'status';
    const agentModelSwitchCall =
      procedure.scope === 'agent' &&
      procedure.service === 'agentPromptService' &&
      MODEL_SWITCH_METHODS.has(procedure.method);
    const sessionSideQuestion =
      procedure.scope === 'session' &&
      ((procedure.service === 'sessionBtwService' && procedure.method === 'start') ||
        (procedure.service === 'sessionMetadata' && (procedure.method === 'read' || procedure.method === 'getAgentExecutor')));
    // Execution pause/resume is a session-scope read+write pair: the same
    // klient call route admits it, and the per-session state lives on the
    // fixture session record so a scenario's seed and a GUI pause agree.
    const sessionExecutionCall =
      procedure.scope === 'session' &&
      procedure.service === 'sessionExecutionControl' &&
      (procedure.method === 'read' || procedure.method === 'pause' || procedure.method === 'cancelPause' || procedure.method === 'resume');
    // Media: the global surface is core-scoped like every other global
    // service, but a job's stop and resume belong to the session and agent
    // that own it, so the agent-scoped pair is admitted here.
    const agentMediaCall =
      procedure.scope === 'agent' && procedure.service === 'agentPluginMediaService';
    // What one conversation holds today: the composer's MCP list reads this
    // session-merged agent view, retries a server through it, and — where the
    // build has the session port — reads and writes this conversation's own
    // selection.
    const agentMcpCall =
      procedure.scope === 'agent' &&
      procedure.service === 'agentMcpService' &&
      (procedure.method === 'list'
        || procedure.method === 'reconnect'
        || procedure.method === 'listMcpSessionCapabilities'
        || procedure.method === 'setMcpSessionOverride');
    // Rebuilding context re-reads what the conversation carries, including the
    // MCP servers enabled since it started. The drawer reads the toggle state
    // (`control`) and writes it (`setEnabled`) beside the rebuild itself.
    const contextRebuildCall =
      procedure.scope === 'agent' &&
      procedure.service === 'agentContextRebuildService' &&
      (procedure.method === 'rebuild' || procedure.method === 'control' || procedure.method === 'setEnabled');
    if (procedure.scope !== 'core' && !agentPanelRead && !agentPlanStatus && !agentModelSwitchCall && !sessionSideQuestion && !agentMediaCall && !agentMcpCall && !contextRebuildCall && !sessionExecutionCall) {
      throw invalid(`Unsupported fixture procedure scope: ${procedure.scope}`, 40401);
    }
    const serviceContract = globalContract[procedure.service];
    const contract = serviceContract?.[procedure.method];
    if (contract === undefined || contract.chunk !== undefined) {
      throw invalid(`Unsupported fixture procedure: ${procedure.service}.${procedure.method}`, 40401);
    }
    const input = parse(contract.input, params);
    const result = this.callGlobal(procedure, input);
    if (result !== null && typeof result === 'object' && result.__deferred === true) {
      return { deferred: true, delayMs: result.delayMs, settled: parse(contract.output, result.settled) };
    }
    return { deferred: false, settled: parse(contract.output, result) };
  }

  route(res, url, body, method) {
    const server = this.server;
    try {
      if (url.pathname === '/api/klient/call' && method === 'POST') {
        const outcome = this.executeProcedureCall(body);
        // A fixture that wants a call to arrive late says so by returning a
        // marker: the response is written when the timer fires, so the browser
        // genuinely has an open request. That is the only way a synchronous
        // fixture can show an in-flight write — and it is the situation a
        // read-back-as-proof cannot survive.
        if (outcome.deferred) {
          setTimeout(() => { server.envelope(res, outcome.settled); }, outcome.delayMs);
          return true;
        }
        return server.envelope(res, outcome.settled);
      }
      if (url.pathname === '/api/klient/batch' && method === 'POST') {
        const calls = Array.isArray(body?.calls) ? body.calls : null;
        if (calls === null) throw invalid('Invalid klient batch request', 40001);
        res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8' });
        if (calls.length === 0) {
          res.end();
          return true;
        }
        let remaining = calls.length;
        const writeEntry = (id, envelope) => {
          if (!res.writableEnded) res.write(`${JSON.stringify({ id, envelope })}\n`);
          remaining -= 1;
          if (remaining === 0 && !res.writableEnded) res.end();
        };
        for (const item of calls) {
          const id = typeof item?.id === 'string' ? item.id : '';
          try {
            const outcome = this.executeProcedureCall(item);
            if (outcome.deferred) {
              setTimeout(() => {
                writeEntry(id, { code: 0, msg: 'success', data: outcome.settled, request_id: `batch-${id}` });
              }, outcome.delayMs);
            } else {
              writeEntry(id, { code: 0, msg: 'success', data: outcome.settled, request_id: `batch-${id}` });
            }
          } catch (error) {
            writeEntry(id, {
              code: error?.code ?? 50001,
              msg: error instanceof Error ? error.message : String(error),
              data: null,
              request_id: `batch-${id}`,
              ...(error?.details === undefined ? {} : { details: error.details }),
            });
          }
        }
        return true;
      }
      const contentMatch = /^\/api\/klient\/session-view\/([^/]+)\/transcript\/content$/.exec(url.pathname);
      if (contentMatch !== null) {
        if (method !== 'POST') throw invalid(`Unsupported fixture route: ${method} ${url.pathname}`, 40401);
        const contentSession = server.sessions.get(decodeURIComponent(contentMatch[1]));
        if (contentSession === undefined) throw invalid('session not found', 40401);
        const input = parse(view.sessionViewTranscriptContentInputSchema, body);
        const canonical = this.canonicalFor(contentSession, input.ref, input.agentId);
        if (canonical === undefined) return server.envelope(res, null, 40401, 'content unavailable');
        return server.envelope(res, parse(view.sessionViewTranscriptContentOutputSchema, bounded.readContentSegment(canonical, input.ref)));
      }
      const match = /^\/api\/klient\/session-view\/([^/]+)\/(snapshot|transcript|transcript\/catch-up)$/.exec(url.pathname);
      if (match === null || method !== 'GET') throw invalid(`Unsupported fixture route: ${method} ${url.pathname}`, 40401);
      const sessionId = decodeURIComponent(match[1]);
      const session = server.sessions.get(sessionId);
      if (session === undefined) throw invalid('session not found', 40401);
      const query = url.searchParams;
      let suffix = match[2];
      let schema = view.sessionViewSnapshotOutputSchema;
      if (suffix === 'transcript') {
        parse(view.sessionViewTranscriptPageInputSchema, { agentId: query.get('agent_id'), beforeTurn: query.get('before_turn') ?? undefined,
          beforeItem: query.get('before_item') ?? undefined, afterTurn: query.get('after_turn') ?? undefined, afterItem: query.get('after_item') ?? undefined,
          pageSize: query.has('page_size') ? Number(query.get('page_size')) : undefined });
        schema = view.sessionViewTranscriptPageOutputSchema;
      } else if (suffix === 'transcript/catch-up') {
        parse(view.sessionViewTranscriptCatchUpInputSchema, { agentId: query.get('agent_id'), since: { epoch: query.get('epoch'), seq: Number(query.get('since_seq')) }, grade: query.get('grade') ?? undefined });
        suffix = 'transcript/ops';
        schema = view.sessionViewTranscriptCatchUpOutputSchema;
      }
      if (suffix !== 'snapshot' && query.get('transcript_coverage_version') !== '2') {
        throw invalid('Transcript coverage requires a newer client; upgrade Kiki before reading transcripts.');
      }
      // Reuse the existing routes/projector, validating their projection at the new boundary.
      const response = { writeHead() {}, end: (raw) => {
        const envelope = JSON.parse(raw);
        if (envelope.code !== 0) return server.envelope(res, null, envelope.code, envelope.msg);
        let data = envelope.data;
        if (suffix === 'snapshot') data = boundScenarioSnapshot(session, { ...data, messages: { items: [], has_more: false } });
        if (suffix === 'transcript') {
          const turns = data.items.filter((item) => item.kind === 'turn');
          data = boundScenarioEntities(session, { ...data, session_id: sessionId, cursor: { seq: data.seq, epoch: session.transcript.epoch },
            coverage: data.has_more ? { kind: 'tail', hasMoreOlder: true, fromTurnId: turns[0]?.turnId, throughTurnId: turns.at(-1)?.turnId } : { kind: 'full', hasMoreOlder: false } });
          const forward = query.has('after_turn') || query.has('after_item');
          data = boundedTranscript.boundedTranscriptResponse(data, forward ? 'head' : 'tail', TRANSCRIPT_PAGE_WINDOW_BYTES);
        }
        if (suffix === 'transcript/ops') {
          data = catchUp(session, query.get('agent_id'), { epoch: query.get('epoch') ?? undefined, seq: Number(query.get('since_seq')) });
          data = { ...data, batches: data.batches.map((batch) => ({ ...batch, ops: filterOpsForGrade(query.get('grade') ?? 'delta', batch.ops) })).filter((batch) => batch.ops.length > 0) };
        }
        const validated = parse(schema, data);
        server.envelope(res, suffix === 'snapshot' ? validated : { ...validated, transcript_coverage_version: 2 });
      } };
      return server.route(response, `/sessions/${encodeURIComponent(sessionId)}/${suffix}`, query, undefined, 'GET');
    } catch (error) {
      return server.envelope(res, null, error.code ?? 50001, error.message, error.details);
    }
  }

  callGlobal(procedure, input) {
    const server = this.server;
    const args = Array.isArray(input) ? input : [];
    const modelItems = () => structuredClone(server.models.length > 0 || server.modelsDeclared ? server.models : [
      { id: 'fixture/kiki-pro', provider_id: 'fixture', remote_id: 'kiki-pro', display_name: 'Kiki Pro', max_context_size: 262144, support_efforts: ['low', 'high'], default_effort: 'high' },
      { id: 'fixture/kiki-lite', provider_id: 'fixture', remote_id: 'kiki-lite', display_name: 'Kiki Lite', max_context_size: 131072 },
    ]);
    const providerItems = () => structuredClone(server.providers);
    const timestamp = (value) => {
      const parsed = typeof value === 'number' ? value : Date.parse(value ?? '');
      return Number.isFinite(parsed) ? parsed : Date.now();
    };
    const workspaceItems = () => structuredClone(server.workspaces).map((workspace) => ({
      id: workspace.id,
      root: workspace.root,
      name: workspace.name,
      createdAt: timestamp(workspace.created_at ?? workspace.createdAt),
      lastOpenedAt: timestamp(workspace.last_opened_at ?? workspace.lastOpenedAt),
      pinned: workspace.pinned === true,
    }));
    const key = `${procedure.service}.${procedure.method}`;
    switch (key) {
      case 'agentMcpService.list':
        // The conversation's own entries. A scenario that wants a retry to show
        // a new state rewrites this list the way the engine would.
        return structuredClone(server.scenario?.data.mcpServerEntries?.[procedure.sessionId] ?? []);
      case 'agentMcpService.reconnect':
        return null;
      case 'agentMcpService.listMcpSessionCapabilities':
        return mcpCapabilityAnswers(server, procedure.sessionId);
      case 'agentMcpService.setMcpSessionOverride': {
        const input = args[0];
        const entry = mcpCapabilitySeed(server, procedure.sessionId)
          .find((candidate) => sameMcpLocator(candidate.locator, input.locator));
        if (entry === undefined) {
          throw invalid(`MCP server locator ${mcpLocatorKey(input.locator)} is unknown or no longer available`, 40401);
        }
        if (input.override === 'on' && entry.refusesOn === true) {
          // A plugin that turned its own server off owns that decision: the real
          // engine rejects the locator, so the fixture answers the same way.
          throw invalid(`MCP server locator ${mcpLocatorKey(input.locator)} does not own runtime name "${entry.runtimeName}"`, 40401);
        }
        const store = mcpSessionOverrides(server, procedure.sessionId);
        if (input.override === 'inherit') store.delete(mcpLocatorKey(input.locator));
        else store.set(mcpLocatorKey(input.locator), input.override);
        return mcpCapabilityAnswer(server, procedure.sessionId, entry);
      }
      case 'agentContextRebuildService.rebuild': {
        // A rebuild re-reads the sources the conversation carries. The fixture
        // answers the visible part of that: servers enabled since the session
        // started join the list, and every selection the reader made survives.
        server.mcpRebuilt = true;
        const capabilities = mcpCapabilityAnswers(server, procedure.sessionId);
        return {
          rebuilt: ['profile', 'prompt_fields', 'skills', 'instructions', 'plugins', 'mcp', 'injections'],
          changed: true,
          outcome: 'applied',
          unsupported: [],
          appliesOn: 'next_request',
          changes: {
            profile: false,
            // The wire spells this one in camel case; the surface list beside it
            // keeps the engine's snake_case word.
            promptFields: false,
            skills: false,
            instructions: false,
            plugins: false,
            mcp: true,
            injections: false,
          },
          readiness: {
            mcp: capabilities.map(({ runtimeName, connection, error }) => ({ runtimeName, connection, error })),
            plugins: { state: 'ready', errors: [] },
          },
        };
      }
      case 'agentContextRebuildService.control': {
        server.contextRebuildEnabled ??= false;
        return {
          enabled: server.contextRebuildEnabled,
          rebuilt: server.mcpRebuilt === true ? ['profile', 'prompt_fields', 'skills', 'instructions', 'plugins', 'mcp', 'injections'] : [],
          unsupported: [],
          ...(server.mcpRebuilt === true ? { outcome: 'applied', trigger: 'manual', at: now() } : {}),
        };
      }
      case 'agentContextRebuildService.setEnabled': {
        server.contextRebuildEnabled = args[0] === true;
        return null;
      }
      case 'mcpManagementService.listServers':
        return server.managedMcpServers();
      case 'agentPromptService.listModelSwitches': {
        const session = server.sessions.get(procedure.sessionId);
        if (session === undefined) throw invalid('session not found', 40401);
        const store = modelSwitchStore(server, session, procedure.agentId);
        return [...store.values()].map((entry) => structuredClone(entry));
      }
      case 'agentPromptService.getModelSwitch': {
        const session = server.sessions.get(procedure.sessionId);
        if (session === undefined) throw invalid('session not found', 40401);
        const store = modelSwitchStore(server, session, procedure.agentId);
        return structuredClone(store.get(args[0])?.receipt ?? null);
      }
      case 'agentPromptService.switchModel': {
        const session = server.sessions.get(procedure.sessionId);
        if (session === undefined) throw invalid('session not found', 40401);
        const store = modelSwitchStore(server, session, procedure.agentId);
        const input = args[0];
        const existing = store.get(input.operationId);
        if (existing !== undefined) return structuredClone(existing.receipt);
        const originalBinding = modelSwitchBinding(input, server);
        const receipt = {
          operationId: input.operationId,
          agentId: procedure.agentId,
          state: 'pending',
          fromModel: originalBinding.model,
          toModel: input.model,
          mode: input.mode,
        };
        const setting = input.intent === 'setting' && input.mode === 'direct' && nextModelSwitchQueueIndex(session, store) === 0;
        if (setting) for (const previous of store.values()) {
          if (previous.placement !== 'setting' || previous.receipt.state !== 'pending') continue;
          previous.receipt = { ...previous.receipt, state: 'cancelled' };
          this.emitAgentModelSwitch(procedure.sessionId, procedure.agentId, 'prompt.model_switch_status', { operationId: previous.input.operationId, receipt: structuredClone(previous.receipt) });
        }
        const entry = { input: structuredClone(input), receipt, revision: 0, originalBinding, placement: setting ? 'setting' : undefined, queueIndex: setting ? -1 : nextModelSwitchQueueIndex(session, store) };
        store.set(input.operationId, entry);
        this.emitAgentModelSwitch(procedure.sessionId, procedure.agentId, 'prompt.model_switch_queued', {
          entry: { input: structuredClone(entry.input), receipt: structuredClone(entry.receipt), revision: entry.revision, originalBinding: structuredClone(entry.originalBinding), placement: entry.placement },
          queueIndex: Math.max(0, entry.queueIndex),
        });
        if (setting && session.record.busy !== true && session.inFlightTurn === null && session.activePrompt === null) {
          this.applyBindingSettings(procedure.sessionId, procedure.agentId);
        }
        this.emitAgentModelSwitch(procedure.sessionId, procedure.agentId, 'prompt.model_switch_status', {
          operationId: input.operationId,
          receipt: structuredClone(entry.receipt),
        });
        return structuredClone(entry.receipt);
      }
      case 'agentPromptService.updateModelSwitch': {
        const session = server.sessions.get(procedure.sessionId);
        if (session === undefined) throw invalid('session not found', 40401);
        const store = modelSwitchStore(server, session, procedure.agentId);
        const input = args[0];
        const entry = store.get(input.operationId);
        if (entry === undefined) throw invalid('model_switch.not_found', 40402);
        const expectedRevision = args[1];
        if (expectedRevision !== undefined && expectedRevision !== entry.revision) throw invalid('model_switch.revision_conflict', 40941);
        entry.input = structuredClone(input);
        entry.revision += 1;
        entry.receipt = {
          ...entry.receipt,
          state: 'pending',
          toModel: input.model,
          mode: input.mode,
          error: undefined,
        };
        if (entry.queueIndex < 0) entry.queueIndex = nextModelSwitchQueueIndex(session, store);
        this.emitAgentModelSwitch(procedure.sessionId, procedure.agentId, 'prompt.model_switch_status', {
          operationId: input.operationId,
          receipt: structuredClone(entry.receipt),
        });
        return structuredClone(entry.receipt);
      }
      case 'agentPromptService.cancelModelSwitch': {
        const session = server.sessions.get(procedure.sessionId);
        if (session === undefined) throw invalid('session not found', 40401);
        const store = modelSwitchStore(server, session, procedure.agentId);
        const operationId = args[0];
        const entry = store.get(operationId);
        if (entry === undefined) throw invalid('model_switch.not_found', 40402);
        entry.receipt = { ...entry.receipt, state: 'cancelled', error: undefined };
        entry.queueIndex = -1;
        this.emitAgentModelSwitch(procedure.sessionId, procedure.agentId, 'prompt.model_switch_status', {
          operationId,
          receipt: structuredClone(entry.receipt),
        });
        return structuredClone(entry.receipt);
      }
      case 'agentPromptService.recoverModelSwitch': {
        const session = server.sessions.get(procedure.sessionId);
        if (session === undefined) throw invalid('session not found', 40401);
        const store = modelSwitchStore(server, session, procedure.agentId);
        const operationId = args[0];
        const action = args[1];
        const mode = args[2];
        const entry = store.get(operationId);
        if (entry === undefined) throw invalid('model_switch.not_found', 40402);
        if (action === 'retry' && mode !== undefined) entry.input = { ...entry.input, mode };
        entry.receipt = {
          ...entry.receipt,
          state: 'pending',
          toModel: entry.input.model,
          mode: entry.input.mode,
          error: undefined,
        };
        if (entry.queueIndex < 0) entry.queueIndex = nextModelSwitchQueueIndex(session, store);
        this.emitAgentModelSwitch(procedure.sessionId, procedure.agentId, 'prompt.model_switch_status', {
          operationId,
          receipt: structuredClone(entry.receipt),
        });
        return structuredClone(entry.receipt);
      }
      case 'agentPlanService.status':
        return null;
      case 'sessionBtwService.start': {
        const session = server.sessions.get(procedure.sessionId);
        if (session === undefined) throw invalid('session not found', 40401);
        session.sideAgents ??= [];
        const agentId = `btw-${session.sideAgents.length + 1}`;
        session.sideAgents.push(agentId);
        return agentId;
      }
      // The persisted session read model the paused-discovery path lists: one
      // summary per session with the cold `executionPhase` projected from the
      // session record's durable execution state (never an activation).
      case 'sessionIndex.listRecent': {
        const items = [...server.sessions.values()].map((session) => ({
          id: session.record.id,
          workspaceId: session.record.workspace_id ?? 'wd_fixture_000000000000',
          createdAt: Date.parse(session.record.created_at) || Date.now(),
          updatedAt: Date.parse(session.record.updated_at) || Date.now(),
          archived: session.record.archived === true,
          title: session.record.title,
          executionPhase: session.executionControl === undefined ? undefined : session.executionControl.phase,
        }));
        return { items };
      }
      case 'sessionIndex.get': {
        const session = server.sessions.get(args[0]);
        if (session === undefined) return null;
        return {
          id: session.record.id,
          workspaceId: session.record.workspace_id ?? 'wd_fixture_000000000000',
          createdAt: Date.parse(session.record.created_at) || Date.now(),
          updatedAt: Date.parse(session.record.updated_at) || Date.now(),
          archived: session.record.archived === true,
          title: session.record.title,
          executionPhase: session.executionControl === undefined ? undefined : session.executionControl.phase,
        };
      }
      // Session execution pause/resume. The fixture keeps the contract's real
      // semantics on the session record: pause is idempotent per operationId,
      // settle happens in the background (so the answer is `pausing` first and
      // the poll sees `paused`), and resume only acts on the durably paused
      // operation it names. A scenario seeds `executionControl` to open in any
      // phase (e.g. already `paused` for the restart-recovery view).
      case 'sessionExecutionControl.read': {
        const session = server.sessions.get(procedure.sessionId);
        if (session === undefined) throw invalid('session not found', 40401);
        session.executionControl ??= { phase: 'running', agents: [] };
        return structuredClone(session.executionControl);
      }
      case 'sessionExecutionControl.pause': {
        const session = server.sessions.get(procedure.sessionId);
        if (session === undefined) throw invalid('session not found', 40401);
        session.executionControl ??= { phase: 'running', agents: [] };
        const input = args[0];
        const current = session.executionControl;
        if (current.pauseOperationId === input.operationId) return structuredClone(current);
        if (current.phase !== 'running') throw invalid('Execution is already held; use its pause operation ID', 40001);
        const pausing = {
          phase: 'pausing',
          pauseOperationId: input.operationId,
          requestedAt: now(),
          agents: [{ agentId: 'main', state: 'settling', resumable: false }],
        };
        session.executionControl = pausing;
        this.emitExecution(procedure.sessionId, pausing);
        // The background settle: the current step finishes, then the session is
        // durably paused. The GUI's 1s poll and the emitter both observe it.
        setTimeout(() => {
          if (session.executionControl?.phase !== 'pausing' || session.executionControl.pauseOperationId !== input.operationId) return;
          session.executionControl = {
            ...pausing,
            phase: 'paused',
            pausedAt: now(),
            agents: [{ agentId: 'main', state: 'paused', resumable: true, turnId: 3 }],
          };
          this.emitExecution(procedure.sessionId, session.executionControl);
        }, 600);
        return structuredClone(pausing);
      }
      case 'sessionExecutionControl.cancelPause': {
        const session = server.sessions.get(procedure.sessionId);
        if (session === undefined) throw invalid('session not found', 40401);
        session.executionControl ??= { phase: 'running', agents: [] };
        const input = args[0];
        const current = session.executionControl;
        if (current.cancelPauseOperationId === input.operationId) return structuredClone(current);
        if (current.pauseOperationId !== input.pauseOperationId) {
          throw invalid('Cancel pause requires the current pause operation', 40001);
        }
        if (current.phase !== 'pausing' && current.phase !== 'paused') {
          throw invalid('Cancel pause requires a pausing or paused execution', 40001);
        }
        // A cancellation only retracts the pause request. It leaves the task and
        // its current turn untouched, and the phase is authoritative from here.
        const cancelled = { ...current, phase: 'running', cancelPauseOperationId: input.operationId, agents: [], error: undefined };
        session.executionControl = cancelled;
        this.emitExecution(procedure.sessionId, cancelled);
        return structuredClone(cancelled);
      }
      case 'sessionExecutionControl.resume': {
        const session = server.sessions.get(procedure.sessionId);
        if (session === undefined) throw invalid('session not found', 40401);
        session.executionControl ??= { phase: 'running', agents: [] };
        const input = args[0];
        const current = session.executionControl;
        if (current.resumeOperationId === input.operationId) return structuredClone(current);
        if (current.phase !== 'paused' || current.pauseOperationId !== input.pauseOperationId) {
          throw invalid('Resume requires the current durably paused operation', 40001);
        }
        const resumed = { ...current, phase: 'running', resumeOperationId: input.operationId, resumedAt: now(), agents: [], error: undefined };
        session.executionControl = resumed;
        this.emitExecution(procedure.sessionId, resumed);
        return structuredClone(resumed);
      }
      // App-scope session lifecycle, as far as the client's transport needs it:
      // every runtime action (prompt submit, edit, regenerate, steer, approval)
      // resumes the session first. A fixture session is already live, so a known
      // id answers its own handle — the engine's `{ id, kind }` — and an unknown
      // id answers the contract's empty case, which the caller reads as "this
      // session does not exist" instead of a failed fixture procedure.
      case 'sessionManager.resume': {
        const [sessionId] = args;
        return server.sessions.has(sessionId) ? { id: sessionId, kind: 'session' } : null;
      }
      case 'sessionMetadata.getAgentExecutor': {
        const session = server.sessions.get(procedure.sessionId);
        if (session === undefined) throw invalid('session not found', 40401);
        const agentId = args[0];
        if (agentId === 'main') return session.record.executor_id ?? null;
        if (session.sideAgents?.includes(agentId)) return 'native';
        const row = session.subagents.find((agent) => (agent.agent_id ?? agent.id) === agentId);
        return row?.executor_id ?? null;
      }
      case 'sessionMetadata.read': {
        const session = server.sessions.get(procedure.sessionId);
        if (session === undefined) throw invalid('session not found', 40401);
        const agents = { main: { type: 'main' } };
        for (const row of session.subagents) {
          if (!row.agent_id || row.agent_id === 'main') continue;
          agents[row.agent_id] = {
            type: 'sub', parentAgentId: row.parent_agent_id ?? 'main', displayName: row.label, executor: row.executor_id,
          };
        }
        for (const id of session.sideAgents ?? []) agents[id] = { type: 'sub', parentAgentId: 'main', displayName: 'btw', executor: 'native' };
        return {
          id: session.record.id,
          title: session.record.title,
          createdAt: Date.parse(session.record.created_at) || Date.now(),
          updatedAt: Date.parse(session.record.updated_at) || Date.now(),
          archived: session.record.archived === true,
          agents,
        };
      }
      case 'agentPanelService.read': {
        const [query] = args;
        const session = query.session_id === undefined ? undefined : server.sessions.get(query.session_id);
        if (query.session_id !== undefined && session === undefined) throw invalid('session not found', 40401);
        const scoped = server.scenario?.data.agentPanels?.[query.session_id]?.[query.agent_id ?? 'main'];
        const seeded = scoped ?? server.scenario?.data.agentPanel;
        if (seeded !== undefined) return seeded;
        if (server.scenario?.name === 'goal') return GOAL_AGENT_PANEL;
        return {
          context: session === undefined ? 'draft' : 'live',
          owner: { profile: query.profile, agent_id: query.agent_id },
          available: false,
          unavailable_reason: 'This fixture does not seed agent capability policy.',
          profile: {
            name: query.profile ?? 'agent',
            description: 'Fixture general-purpose agent.',
            source: 'builtin',
            model: 'fixture/kiki-pro',
            thinking_effort: 'high',
            profile_source: 'registered',
            subagent_policy: 'advisory',
          },
          targets: [],
        };
      }
      case 'modelResolver.listModels':
        return modelItems().map(projectModelCatalogItem);
      case 'modelResolver.listProviders':
        return providerItems();
      case 'modelResolver.getProvider': {
        const [providerId] = args;
        const provider = providerItems().find((entry) => entry.id === providerId);
        if (provider === undefined) throw invalid('provider.not_found', 40413);
        return provider;
      }
      case 'modelResolver.setDefaultModel': {
        const [modelId] = args;
        const model = modelItems().find((entry) => entry.id === modelId);
        if (model === undefined) throw invalid('model.not_found', 40412);
        server.config.default_model = modelId;
        if (server.auth !== null) server.auth.default_model = modelId;
        return { default_model: modelId, model: projectModelCatalogItem(model) };
      }
      case 'modelCatalogMutation.readModel': {
        const [modelId] = args;
        const item = modelItems().find((entry) => entry.id === modelId);
        if (item === undefined) throw invalid('model.not_found', 40413);
        const provider = providerItems().find((entry) => entry.id === item.provider_id);
        return {
          effective_parameters: {},
          parameter_sources: {},
          ...item,
          ...explainFixtureModelProtocol(item, provider),
          ...projectFixtureNativeTools(item, provider),
          max_input_size: item.max_input_size,
          issues: item.issues ?? [],
          revision: revisionOf(item),
          provider_source: 'provider',
          cognition_bodies: projectCognitionBodies(item),
        };
      }
      case 'modelCatalogMutation.updateModel': {
        const [modelId, patch] = args;
        const items = modelItems();
        const index = items.findIndex((entry) => entry.id === modelId);
        if (index === -1) throw invalid('model.not_found', 40413);
        const current = items[index];
        if (patch.base_revision !== undefined && patch.base_revision !== revisionOf(current)) {
          throw invalid('model_catalog.revision_conflict', 40941);
        }
        const next = { ...current };
        if (patch.remote_id !== undefined) next.remote_id = patch.remote_id;
        if (patch.display_name !== undefined) next.display_name = patch.display_name ?? undefined;
        if (patch.max_context_size !== undefined) next.max_context_size = patch.max_context_size ?? 0;
        if (patch.capabilities !== undefined) next.capabilities = patch.capabilities ?? undefined;
        if (patch.support_efforts !== undefined) next.support_efforts = patch.support_efforts ?? undefined;
        if (patch.auto_compact !== undefined) {
          if (patch.auto_compact === null) delete next.auto_compact;
          else next.auto_compact = patch.auto_compact;
        }
        if (patch.context_strategy !== undefined) {
          if (patch.context_strategy === null) delete next.context_strategy;
          else next.context_strategy = patch.context_strategy;
        }
        if (patch.pricing_model !== undefined) {
          if (patch.pricing_model === null) delete next.pricing_model;
          else next.pricing_model = patch.pricing_model;
        }
        if (patch.protocol !== undefined) {
          if (patch.protocol === null) delete next.protocol;
          else next.protocol = patch.protocol;
          const provider = providerItems().find((entry) => entry.id === next.provider_id);
          Object.assign(next, explainFixtureModelProtocol(next, provider));
        }
        if (patch.native_tools !== undefined) {
          const updatedNative = applyFixtureNativeToolsPatch(next.native_tools, patch.native_tools);
          if (updatedNative === undefined) delete next.native_tools;
          else next.native_tools = updatedNative;
        }
        mergeUsagePolicy(next, patch.usage);
        applyPromptObjects(next, patch);
        applyRecipeBinding(next, patch.recipe, server.recipes);
        // The resolved projection is the server's own answer, so it has to move
        // with the branch that was just saved. Leaving the seeded value in place
        // makes a correct write look like it did not take.
        resolveUsageProjection(next);
        items[index] = next;
        server.models = items;
        server.modelsDeclared = true;
        const provider = providerItems().find((entry) => entry.id === next.provider_id);
        return {
          effective_parameters: {},
          parameter_sources: {},
          ...next,
          ...explainFixtureModelProtocol(next, provider),
          ...projectFixtureNativeTools(next, provider),
          issues: next.issues ?? [],
          revision: revisionOf(next),
          provider_source: 'provider',
          cognition_bodies: projectCognitionBodies(next),
        };
      }
      case 'modelCatalogMutation.createModel': {
        const [input] = args;
        const id = input.id ?? `${input.provider_id}/${input.remote_id}`;
        const items = modelItems();
        if (items.some((entry) => entry.id === id)) throw invalid('model.already_exists', 40942);
        const provider = providerItems().find((entry) => entry.id === input.provider_id);
        const created = {
          id,
          provider_id: input.provider_id,
          remote_id: input.remote_id,
          display_name: input.display_name,
          max_context_size: input.max_context_size ?? 0,
          auto_compact: input.auto_compact,
          context_strategy: input.context_strategy,
          capabilities: input.capabilities,
          support_efforts: input.support_efforts,
          protocol: input.protocol,
        };
        Object.assign(created, explainFixtureModelProtocol(created, provider));
        server.models = [...items, created];
        server.modelsDeclared = true;
        return {
          effective_parameters: {},
          parameter_sources: {},
          ...created,
          issues: [],
          revision: revisionOf(created),
          provider_source: 'provider',
        };
      }
      case 'modelCatalogMutation.deleteModel': {
        const [modelId] = args;
        server.models = modelItems().filter((entry) => entry.id !== modelId);
        server.modelsDeclared = true;
        return undefined;
      }
      case 'modelCatalogMutation.readProvider': {
        const [providerId] = args;
        const provider = providerItems().find((entry) => entry.id === providerId);
        if (provider === undefined) throw invalid('provider.not_found', 40412);
        return { ...provider, revision: revisionOf(provider) };
      }
      case 'modelCatalogMutation.updateProvider': {
        const [providerId, patch] = args;
        const index = server.providers.findIndex((entry) => entry.id === providerId);
        if (index === -1) throw invalid('provider.not_found', 40412);
        const current = server.providers[index];
        if (patch.base_revision !== undefined && patch.base_revision !== revisionOf(current)) {
          throw invalid('model_catalog.revision_conflict', 40941);
        }
        const next = { ...current };
        if (patch.type !== undefined) next.type = patch.type;
        if (patch.base_url !== undefined) next.base_url = patch.base_url ?? undefined;
        if (patch.default_model !== undefined) next.default_model = patch.default_model ?? undefined;
        if (patch.api_key !== undefined) next.has_api_key = patch.api_key !== '';
        if (patch.model_source !== undefined) next.model_source = patch.model_source ?? undefined;
        if (patch.decision_endpoint !== undefined) next.decision_endpoint = patch.decision_endpoint ?? undefined;
        if (patch.decision_capabilities !== undefined) {
          if (patch.decision_capabilities === null) {
            delete next.decision_capabilities;
          } else {
            const caps = { ...(next.decision_capabilities ?? {}) };
            for (const [proto, value] of Object.entries(patch.decision_capabilities)) {
              if (value === null) delete caps[proto];
              else caps[proto] = value;
            }
            next.decision_capabilities = Object.keys(caps).length === 0 ? undefined : caps;
          }
        }
        if (patch.native_tools !== undefined) {
          const updatedNative = applyFixtureNativeToolsPatch(next.native_tools, patch.native_tools);
          if (updatedNative === undefined) delete next.native_tools;
          else next.native_tools = updatedNative;
        }
        // Header/env values are write-only: keep only the names, like kap-server.
        for (const [field, keys] of [['custom_headers', 'custom_header_keys'], ['env', 'env_keys']]) {
          if (patch[field] === undefined) continue;
          const names = new Set(next[keys] ?? []);
          for (const [name, value] of Object.entries(patch[field])) value === null ? names.delete(name) : names.add(name);
          next[keys] = names.size === 0 ? undefined : [...names];
        }
        server.providers[index] = next;
        return { ...next, revision: revisionOf(next) };
      }
      case 'modelCatalogMutation.createProvider': {
        const [input] = args;
        if (server.providers.some((entry) => entry.id === input.id)) throw invalid('provider.already_exists', 40921);
        const provider = {
          id: input.id,
          type: input.type,
          base_url: input.base_url,
          default_model: input.default_model === undefined ? undefined : `${input.id}/${input.default_model}`,
          has_api_key: input.api_key !== undefined && input.api_key !== '',
          status: 'connected',
          models: (input.models ?? []).map((entry) => `${input.id}/${entry.remote_id}`),
        };
        server.providers.push(provider);
        if ((input.models ?? []).length > 0) {
          server.models = [
            ...modelItems(),
            ...input.models.map((entry) => ({
              id: `${input.id}/${entry.remote_id}`,
              provider_id: input.id,
              remote_id: entry.remote_id,
              display_name: entry.display_name,
              max_context_size: entry.max_context_size ?? 0,
              capabilities: entry.capabilities,
              support_efforts: entry.support_efforts,
            })),
          ];
          server.modelsDeclared = true;
        }
        // Mirror kap-server's modelCatalogMutationService.createProvider: the
        // first provider with models seeds the global default model (an empty
        // string counts as unset); an existing default is never modified.
        const firstEntry = (input.models ?? [])[0];
        if ((server.config.default_model === undefined || server.config.default_model === '') && firstEntry !== undefined) {
          server.config.default_model = provider.default_model ?? `${input.id}/${firstEntry.remote_id}`;
          if (server.auth !== null) server.auth.default_model = server.config.default_model;
        }
        if (server.auth !== null) server.auth.providers_count = server.providers.length;
        return { ...provider, revision: revisionOf(provider) };
      }
      case 'modelCatalogMutation.deleteProvider': {
        const [providerId] = args;
        server.providers = server.providers.filter((entry) => entry.id !== providerId);
        server.models = modelItems().filter((entry) => entry.provider_id !== providerId);
        server.modelsDeclared = true;
        return undefined;
      }
      case 'providerDiscovery.refreshProviderModels': {
        const [options] = args;
        const seeded = server.scenario?.data.refreshProviderModels;
        if (seeded !== undefined) return structuredClone(seeded);
        const selected = options?.providerId === undefined
          ? providerItems().map((entry) => entry.id)
          : providerItems().filter((entry) => entry.id === options.providerId).map((entry) => entry.id);
        return { changed: [], unchanged: selected, failed: [] };
      }
      case 'providerDiscovery.listDiscoveredModels':
        return { items: structuredClone(server.scenario?.data.discoveredModels ?? []) };
      case 'oauthService.listMethods': {
        // The contract requires `account` / `quota`; older scenario seeds omit
        // them, which reads as unknown (the real server's answer when it
        // cannot tell).
        const unknown = { state: 'unknown' };
        const methods = server.scenario?.data.oauthMethods ?? [
          { id: 'kimi-code', label: 'Kimi Code', provider: 'managed:kimi-code', protocol: 'openai', signed_in: false },
          { id: 'github-copilot', label: 'GitHub Copilot', provider: 'managed:github-copilot', protocol: 'openai', signed_in: false },
          { id: 'openai-codex', label: 'ChatGPT', provider: 'managed:openai-codex', protocol: 'openai_responses', signed_in: false },
        ];
        return structuredClone(methods).map((method) => {
          // A connection attached to the machine's own sign-in reports where it
          // came from, so the row reads the real source back rather than the one
          // it optimistically wrote.
          const attached = server.originalConnected?.provider === method.id ? server.originalConnected : undefined;
          const base = {
            account: unknown, quota: unknown, ...method,
            ...(attached === undefined ? {} : {
              signed_in: true,
              connection_state: 'ready',
              account: attached.account,
              auth_source: { kind: 'local_original', home_dir: attached.home_dir, storage_backend: attached.storage_backend, source_state: attached.state },
            }),
          };
          return base;
        });
      }
      // Recipe packages: the installed set is scenario data, and every write
      // here goes through the same list the GUI reads back, so browsing a
      // package cannot drift from what a later apply would send.
      case 'recipeService.list': {
        // The real service reports which models bind each package; the list
        // carries it so the library can say who uses what without a get per row.
        return structuredClone(server.recipes.map((entry) => {
          const usedBy = server.models.filter((model) => model.recipe === entry.summary.installation_id).map((model) => model.id);
          return usedBy.length === 0 ? entry.summary : { ...entry.summary, used_by: usedBy };
        }));
      }
      case 'recipeService.get': {
        const [installationId] = args;
        const found = server.recipes.find((entry) => entry.summary.installation_id === installationId);
        if (found === undefined) return undefined;
        /*
          A read that fails on request. This is the one failure mode a save has
          to be able to survive on its own: the write landed, and only the read
          that would bring the editor up to date did not.
        */
        if (server.recipeReadFailures > 0) {
          server.recipeReadFailures -= 1;
          throw Object.assign(new Error('The recipe could not be read right now.'), { code: 50001 });
        }
        const usedBy = server.models.filter((model) => model.recipe === installationId).map((model) => model.id);
        return { ...structuredClone(found), used_by: usedBy };
      }
      case 'recipeService.preview': {
        const [{ source, installation_id: targetId, expected_revision: expectedRevision, files }] = args;
        const match = server.recipes.find((entry) => entry.summary.source.locator === source.locator);
        const shared = match === undefined ? server.sharedHookPackages.get(source.locator) : undefined;
        // A preview of something not installed yet still resolves: it reports
        // what the source would provide, which is what the import screen shows.
        const summary = match?.summary ?? {
          installation_id: `preview-${fixtureHash(source.locator)}`,
          manifest_id: source.locator.split('/').pop()?.replace(/\.toml$/u, '') ?? 'recipe',
          name: shared?.name ?? source.locator.split('/').pop()?.replace(/\.toml$/u, '') ?? 'Recipe',
          version: '1.0.0',
          revision: `sha256:${'0'.repeat(64)}`,
          source,
          update_mode: 'follow',
          health: 'ready',
        };
        const resolved = match?.resolved ?? {
          revision: summary.revision,
          branches: {
            main: { fields: {}, steering_on_turn: true, steering_on_input: true, steering_interval_steps: 0 },
            sub: { fields: {} },
            independent: { fields: {} },
          },
          dependencies: [],
          origins: [],
          model: {},
          model_origins: {},
        };
        /*
          Script hooks are the one thing a preview has to decide about. A package
          whose commands this machine already trusts reports the fingerprint it
          matched and asks for nothing; anything else reports the commands with
          their sizes and digests, and asks for consent.
        */
        const declared = match?.hooks ?? shared?.hooks;
        /*
          A targeted preview carries the edited files, so what it reports has to
          come from those files rather than from what is installed. Editing a
          command changes what would run, which is the whole reason this path
          exists at all — a preview that answered from the installed copy would
          ask about commands the person is not trying to save.
        */
        const targeted = targetId === undefined ? undefined : server.recipes.find((entry) => entry.summary.installation_id === targetId);
        const baseScripts = targeted?.hooks?.scripts ?? declared?.scripts;
        const hooks = baseScripts === undefined
          ? undefined
          : {
            // A targeted preview is asking about content that is not installed
            // yet, so it has no fingerprint to match against this machine's
            // trust and always asks. Trust is what the install records, not
            // something a preview can claim on the package's behalf.
            fingerprint: targetId === undefined ? declared.fingerprint : undefined,
            // Trust is keyed on the exact execution content. Content this machine
            // has a fingerprint for and trusts is silent; content it has never
            // authorized — including a shared package, which arrives with no
            // fingerprint at all — is what has to ask.
            consent_required: targetId !== undefined
              ? true
              : declared.fingerprint !== undefined
                ? !server.trustedHookFingerprints.has(declared.fingerprint)
                : true,
            scripts: baseScripts,
          };
        const candidate = {
          preview_id: `preview-${fixtureHash(JSON.stringify({ source, targetId, files: files ?? null }))}`,
          digest: summary.revision,
          summary: targetId === undefined ? summary : { ...summary, installation_id: targetId },
          resolved,
          diagnostics: [],
          ...(hooks === undefined ? {} : { hooks }),
        };
        /*
          The whole candidate is cached, not just its id: installing publishes
          the bytes that were previewed, so nothing is re-resolved and no new
          content is fetched at install time.
        */
        server.recipePreviews.set(candidate.preview_id, { candidate, match, files, expectedRevision, targetId });
        return structuredClone(candidate);
      }
      case 'recipeService.install': {
        const [{ preview_id: previewId, consent }] = args;
        const cached = server.recipePreviews.get(previewId);
        // A candidate is consumed when it publishes. Replaying one must fail
        // rather than resolve: a second publish of the same candidate is exactly
        // the duplicate authorization this path is shaped to prevent, and an
        // unknown id must not quietly mint another installation either.
        if (cached === undefined && previewId.startsWith('preview-')) {
          throw Object.assign(new Error('That preview is no longer available.'), { code: 40001 });
        }
        if (cached?.candidate.hooks?.consent_required === true && consent !== true) {
          // The rule the whole surface exists for: untrusted execution content is
          // refused until the same request carries the explicit agreement.
          throw Object.assign(new Error('Confirm installation to authorize new Recipe scripts'), {
            code: 40001, details: { code: 'recipe-hook-consent-required', path: 'hooks' },
          });
        }
        // A targeted preview names the installation it publishes into; anything
        // else resolves through the source the candidate was read from. Looking
        // the target up by id is what makes an edited local package update in
        // place instead of appearing as a second installation.
        const existing = (cached?.targetId === undefined
          ? cached?.match
          : server.recipes.find((entry) => entry.summary.installation_id === cached.targetId))
          ?? server.recipes.find((entry) => entry.summary.revision === previewId || entry.previewId === previewId);
        const summary = existing?.summary ?? {
          installation_id: `inst-${fixtureHash(previewId)}`,
          manifest_id: 'imported-recipe',
          name: 'Imported recipe',
          version: '1.0.0',
          revision: `sha256:${'1'.repeat(64)}`,
          source: { locator: 'https://example.com/recipes/imported/recipe.toml' },
          update_mode: 'follow',
          health: 'ready',
        };
        if (existing === undefined) {
          server.recipes.push({ previewId, summary, resolved: fixtureRecipeResolved(summary), files: { 'recipe.toml': fixtureRecipeToml(summary) }, history: [], editable: true });
        } else if (cached?.targetId !== undefined) {
          // A targeted install publishes in place: the same installation, at the
          // revision the candidate resolved, with the files that were previewed.
          if (cached.expectedRevision !== undefined && cached.expectedRevision !== existing.summary.revision) {
            throw Object.assign(new Error('That revision is no longer the installed one.'), { code: 40001 });
          }
          if (cached.files !== undefined) {
            existing.files = structuredClone(cached.files);
            // Content revision follows the files, exactly as a real publish does:
            // a save that changed bytes moves the installation to a new revision.
            const digest = `sha256:${fixtureHash(JSON.stringify(cached.files))}`;
            existing.summary = { ...existing.summary, revision: digest };
            existing.resolved = { ...existing.resolved, revision: digest };
            existing.history = [...new Set([...existing.history, digest])];
          }
        }
        /*
          Consent is what makes execution content trusted on this machine, so it
          is recorded for whichever installation the candidate resolved to. A
          targeted candidate has no fingerprint of its own — it is asking about
          content that is not installed — so what gets trusted is the fingerprint
          of the content that was actually published, which is the only thing a
          later preview of that installation can match against.
        */
        if (consent === true) {
          const fingerprint = cached?.candidate.hooks?.fingerprint
            ?? (existing !== undefined ? existing.hooks?.fingerprint : undefined);
          if (fingerprint !== undefined) {
            server.trustedHookFingerprints.add(fingerprint);
            if (existing !== undefined && existing.hooks !== undefined) {
              existing.summary = { ...existing.summary, hooks_fingerprint: fingerprint };
            }
          }
        }
        server.recipePreviews.delete(previewId);
        return structuredClone(summary);
      }

      case 'recipeService.checkUpdates': {
        return structuredClone(server.recipes.map((entry) => entry.summary));
      }
      case 'recipeService.update': {
        const [input] = args;
        const found = server.recipes.find((entry) => entry.summary.installation_id === input.installation_id);
        if (found === undefined) return undefined;
        // A failed update keeps the accepted copy: the summary stays usable and
        // records why, which is exactly what the row has to render.
        if (input.revision !== undefined && input.revision !== found.summary.revision) {
          found.summary.last_error = { code: 'recipe.update_unavailable', message: 'That revision is not available from the source.' };
          return structuredClone(found.summary);
        }
        if (input.update_mode !== undefined) found.summary.update_mode = input.update_mode;
        delete found.summary.last_error;
        return structuredClone(found.summary);
      }
      case 'recipeService.fork': {
        const [{ installation_id: installationId, mode, id, name }] = args;
        const source = server.recipes.find((entry) => entry.summary.installation_id === installationId);
        if (source === undefined) return undefined;
        const summary = {
          ...structuredClone(source.summary),
          installation_id: `inst-${fixtureHash(id + mode)}`,
          manifest_id: id,
          name,
          revision: `sha256:${fixtureHash(id + mode)}`,
          source: { locator: `installation:${fixtureHash(id + mode)}` },
          copied_from: source.summary.manifest_id,
        };
        delete summary.update_available;
        delete summary.last_error;
        const resolved = fixtureRecipeResolved(summary);
        // A copy is self-contained; an extend keeps the parent's chain, which is
        // the difference a reader has to be able to see. The chain belongs to
        // the resolved content, matching the detail schema the GUI reads.
        resolved.dependencies = mode === 'extend'
          ? [{ source: source.summary.source, manifest_id: source.summary.manifest_id, version: source.summary.version, revision: source.summary.revision }]
          : [];
        const forked = {
          summary,
          resolved,
          files: { 'recipe.toml': fixtureRecipeToml(summary) },
          history: [],
          editable: true,
        };
        server.recipes.push(forked);
        return { ...structuredClone(forked), used_by: [] };
      }
      case 'recipeService.saveLocal': {
        const [{ installation_id: installationId, expected_revision: expectedRevision, files }] = args;
        const found = server.recipes.find((entry) => entry.summary.installation_id === installationId);
        if (found === undefined) return undefined;
        // Another writer published first: refused on the one field the real
        // service names, so the editor can rebase instead of overwriting.
        if (expectedRevision !== undefined && expectedRevision !== found.summary.revision) {
          throw Object.assign(new Error('Recipe changed; reload before saving'), {
            code: 40001, details: { source: installationId, path: 'expected_revision' },
          });
        }
        /*
          A save that would publish script content this machine has not
          authorized is refused, exactly as the real service refuses it: the
          draft is left alone, and the GUI has to come back through the same
          preview and confirmation rather than writing around the question.
        */
        const manifest = files['recipe.toml'];
        if (typeof manifest === 'string' && found.hooks !== undefined && !server.trustedHookFingerprints.has(found.hooks.fingerprint)) {
          // Compare decoded commands, not their TOML spelling: `\"` in the file is
          // one quote in the command, and a refusal that turned on quoting style
          // would block a save that changed nothing executable.
          const commands = [...manifest.matchAll(/^command\s*=\s*"((?:[^"\\]|\\.)*)"/gmu)]
            .map((match) => match[1].replaceAll('\\"', '"').replaceAll('\\\\', '\\'));
          const unchanged = commands.length === found.hooks.scripts.length
            && commands.every((command, index) => command === found.hooks.scripts[index].command);
          if (commands.length > 0 && (!unchanged || server.forceHookConsentRefusal)) {
            throw Object.assign(new Error('Confirm installation to authorize new Recipe scripts'), {
              code: 40001, details: { code: 'recipe-hook-consent-required', path: 'hooks' },
            });
          }
        }
        found.files = structuredClone(files);
        found.summary.revision = `sha256:${fixtureHash(JSON.stringify(files))}`;
        found.resolved = fixtureRecipeResolved(found.summary);
        found.history = [...found.history, found.summary.revision];
        return { ...structuredClone(found), used_by: [] };
      }
      case 'recipeService.remove': {
        const [{ installation_id: installationId, disable_models: disableModels }] = args;
        const index = server.recipes.findIndex((entry) => entry.summary.installation_id === installationId);
        if (index >= 0) server.recipes.splice(index, 1);
        // Removing a package a model still points at would leave a dangling
        // reference; the caller says explicitly whether to detach first.
        if (disableModels === true) {
          for (const model of server.models) {
            if (model.recipe === installationId) delete model.recipe;
          }
        }
        return undefined;
      }
      case 'recipeService.export': {
        const [installationId] = args;
        const found = server.recipes.find((entry) => entry.summary.installation_id === installationId);
        if (found === undefined) return undefined;
        return {
          name: `${found.summary.manifest_id}-${found.summary.version}`,
          revision: found.summary.revision,
          files: structuredClone(found.files),
        };
      }
      case 'recipeService.listMarkets': {
        return structuredClone(server.recipeMarkets);
      }
      case 'recipeService.addMarket': {
        const [input] = args;
        const market = { ...input, offline: false };
        server.recipeMarkets.push(market);
        return structuredClone(market);
      }
      case 'recipeService.updateMarket': {
        const [input] = args;
        const index = server.recipeMarkets.findIndex((entry) => entry.id === input.id);
        if (index < 0) return undefined;
        server.recipeMarkets[index] = { ...server.recipeMarkets[index], ...input };
        return structuredClone(server.recipeMarkets[index]);
      }
      case 'recipeService.removeMarket': {
        const [id] = args;
        server.recipeMarkets = server.recipeMarkets.filter((entry) => entry.id !== id);
        return undefined;
      }
      // Config service: only the domains the Defaults card writes directly
      // (`subagent.defaultModel`, `fastModel`), mirrored into the REST config
      // projection so GET /config reads them back.
      case 'configService.inspect': {
        const [domain] = args;
        const value = domain === 'subagent' ? server.config.subagent : domain === 'fastModel' ? server.config.fast_model : undefined;
        return { value: structuredClone(value), userValue: structuredClone(value) };
      }
      case 'configService.set': {
        const [domain, patch] = args;
        if (domain !== 'subagent') throw invalid(`fixture: config.set(${domain}) is not mocked`, 40001);
        server.config.subagent = { ...(server.config.subagent ?? {}), ...patch };
        return undefined;
      }
      case 'configService.replace': {
        const [domain, value] = args;
        if (domain === 'fastModel') {
          if (value === null || value === undefined) delete server.config.fast_model;
          else server.config.fast_model = value;
          return undefined;
        }
        if (domain === 'subagent') {
          if (value === null || value === undefined) delete server.config.subagent;
          else server.config.subagent = structuredClone(value);
          return undefined;
        }
        throw invalid(`fixture: config.replace(${domain}) is not mocked`, 40001);
      }
      case 'oauthService.getFlow': {
        const [requested] = args;
        const current = server.oauthOverride ?? server.scenario?.data.oauth ?? null;
        return requested !== undefined && current?.provider !== requested ? null : structuredClone(current);
      }
      case 'oauthService.startLogin': {
        const [provider] = args;
        const started = structuredClone(server.scenario?.data.oauthStart ?? {
          flow_id: 'flow_fixture_default',
          provider: provider ?? 'fixture',
          status: 'authenticated',
        });
        if (provider !== undefined) started.provider = provider.startsWith('managed:') ? provider : `managed:${provider}`;
        server.oauthOverride = started;
        return started;
      }
      case 'oauthService.cancelLogin': {
        const [provider] = args;
        const current = server.oauthOverride ?? server.scenario?.data.oauth;
        if (current === undefined || current === null) return { cancelled: false, status: 'cancelled' };
        server.oauthOverride = { ...structuredClone(current), provider: provider ?? current.provider, status: 'cancelled' };
        return { cancelled: true, status: 'cancelled' };
      }
      case 'oauthService.logout': {
        const [provider] = args;
        return { logged_out: true, provider: provider ?? 'fixture' };
      }
      // Reusing the original vendor's sign-in on this machine. The scenario
      // seeds the answer so a scenario can show each of the states; a seed may
      // be keyed by `provider` alone or by `provider@home_dir`, so a scenario
      // can have the default directory hold one credential and another hold a
      // different one. Connecting refuses an account the server no longer
      // reports, which is the whole point of carrying expected_account_id.
      case 'oauthService.probeOriginal': {
        const [request] = args;
        const seeds = server.scenario?.data.oauthOriginal ?? {};
        const directed = request?.home_dir === undefined ? undefined : seeds[`${request.provider}@${request.home_dir}`];
        const seeded = directed ?? seeds[request?.provider];
        const probe = { ...originalProbeDefaults(request), ...(seeded ?? {}) };
        return { ...structuredClone(probe), provider: request?.provider };
      }
      case 'oauthService.connectOriginal': {
        const [request] = args;
        const seeds = server.scenario?.data.oauthOriginal ?? {};
        const directed = request?.home_dir === undefined ? undefined : seeds[`${request.provider}@${request.home_dir}`];
        const seeded = directed ?? seeds[request?.provider];
        const probe = { ...originalProbeDefaults(request), ...(seeded ?? {}) };
        if (request?.expected_account_id !== undefined && probe.account?.id !== request.expected_account_id) {
          throw invalid('fixture: the account on this machine changed since it was probed', 40012);
        }
        server.originalConnected = { ...structuredClone(probe), provider: request?.provider };
        return structuredClone(server.originalConnected);
      }
      case 'pluginService.listPlugins':
        return structuredClone(server.plugins);
      case 'pluginService.checkUpdates':
        // GitHub installs only, like the real manager; scenario data decides the answer.
        return structuredClone((server.scenario?.data.pluginGithubUpdates ?? [])
          .filter((status) => server.plugins.some((plugin) => plugin.id === status.id && plugin.source === 'github')));
      case 'pluginService.getPluginInfo': {
        const [inputValue] = args;
        const pluginId = inputValue.id;
        const plugin = server.plugins.find((entry) => entry.id === pluginId)
          ?? server.scenario?.data.pluginInfos?.[pluginId];
        if (plugin === undefined) throw invalid('plugin.not_found', 40419);
        return structuredClone(server.scenario?.data.pluginInfos?.[pluginId] ?? {
          ...plugin,
          root: plugin.originalSource ?? `C:/fixture/plugins/${plugin.id}`,
          installedAt: '2026-01-01T00:00:00.000Z',
          mcpServers: [],
          diagnostics: [],
        });
      }
      case 'pluginService.installPlugin': {
        const source = String(args[0].source ?? '').trim();
        if (source === 'https://example.test/broken.zip') throw invalid('Plugin marketplace zip returned HTTP 404', 40001);
        const id = source.includes('catalog-notes') ? 'catalog-notes' : 'installed-from-source';
        const plugin = {
          id,
          displayName: id,
          version: '1.0.0',
          enabled: false,
          state: 'ok',
          skillCount: 0,
          mcpServerCount: 0,
          enabledMcpServerCount: 0,
          hookCount: 0,
          commandCount: 0,
          hasErrors: false,
          source: source.startsWith('http') ? 'zip-url' : 'local-path',
          originalSource: source,
        };
        server.plugins = server.plugins.filter((entry) => entry.id !== id);
        server.plugins.push(plugin);
        return structuredClone(plugin);
      }
      case 'pluginService.setPluginEnabled': {
        const [inputValue] = args;
        const plugin = server.plugins.find((entry) => entry.id === inputValue.id);
        if (plugin === undefined) throw invalid('plugin.not_found', 40419);
        plugin.enabled = inputValue.enabled === true;
        const defaultOn = typeof inputValue.defaultEnabled === 'boolean' ? inputValue.defaultEnabled : plugin.enabled;
        plugin.defaultEnabled = defaultOn;
        plugin.globalEnabled = plugin.enabled && defaultOn;
        return undefined;
      }
      case 'pluginService.removePlugin': {
        const [inputValue] = args;
        const index = server.plugins.findIndex((entry) => entry.id === inputValue.id);
        if (index < 0) throw invalid('plugin.not_found', 40419);
        server.plugins.splice(index, 1);
        return undefined;
      }
      // Bootstrap scalars: the frozen startup snapshot the GUI reads for host
      // facts (the computer-control page's machine line). Unseeded stays
      // unsupported, like every other unseeded domain in this fixture.
      case 'bootstrapService.platform':
      case 'bootstrapService.arch':
      case 'bootstrapService.cwd':
      case 'bootstrapService.osHomeDir':
      case 'bootstrapService.homeDir':
      case 'bootstrapService.configPath':
      case 'bootstrapService.sessionsDir':
      case 'bootstrapService.blobsDir':
      case 'bootstrapService.storeDir':
      case 'bootstrapService.cacheDir':
      case 'bootstrapService.logsDir': {
        const value = server.scenario?.data.bootstrap?.[procedure.method];
        if (typeof value !== 'string') throw invalid(`no fixture bootstrap scalar for ${procedure.method}`, 40404);
        return value;
      }
      case 'bootstrapService.clientIdentity':
        return {
          productName: 'kiki',
          version: '0.31.1-fixture',
          platform: server.scenario?.data.bootstrap?.platform ?? 'linux',
        };
      case 'capabilityService.listCapabilities': {
        // A scenario seeds the capabilities its page reads: `computerCapability`
        // for the computer leaf, `browserCapabilities` for the bridge behind a
        // browser route.
        return [
          server.scenario?.data.computerCapability,
          ...(server.scenario?.data.browserCapabilities ?? []),
        ].filter((entry) => entry !== undefined).map((entry) => structuredClone(entry));
      }
      case 'capabilityService.getCapability': {
        const [id] = args;
        const capability = id === server.scenario?.data.computerCapability?.id
          ? server.scenario.data.computerCapability
          : server.scenario?.data.browserCapabilities?.find((entry) => entry.id === id);
        if (capability === undefined) throw invalid(`no fixture capability for ${String(id)}`, 40404);
        return structuredClone(capability);
      }
      case 'capabilityService.installCapability': {
        const capability = server.scenario?.data.computerCapability;
        if (capability === undefined) throw invalid('no fixture capability to install', 40404);
        const binary = capability.plan?.destination;
        // The managed install has two effects the page has to notice: the files
        // are verified, and the global connection now exists.
        if (typeof binary === 'string' && !server.mcpManaged.some((entry) => entry.name === 'kiki-computer')) {
          server.mcpManaged.push({
            name: 'kiki-computer',
            config: { transport: 'stdio', command: binary, args: ['mcp'], executor: 'local' },
            source: 'global',
            origin: 'C:/Users/fixture/.kimi/mcp.json',
            mutable: true,
          });
        }
        server.scenario.data.computerCapability = {
          ...capability,
          state: 'ready',
          version: capability.plan?.artifact.version,
          steps: [
            { id: 'binary', state: 'ok', detail: binary },
            { id: 'mcp', state: 'ok', detail: 'Global MCP entry kiki-computer' },
            { id: 'desktop-access', state: 'missing', detail: 'Not checked during install', optional: true },
          ],
        };
        return structuredClone(server.scenario.data.computerCapability);
      }
      case 'mcpManagementService.stopServer': {
        const [target] = args;
        const entry = server.mcpManaged.find((candidate) => candidate.name === target.name);
        if (entry === undefined) throw invalid('mcp.server_not_found', 40408);
        // The real service disables an editable global entry as part of stopping
        // and says so in `output`; a read-only source is left alone.
        const persistence = entry.mutable
          ? 'The global MCP configuration is disabled; all other fields were preserved.'
          : 'Read-only configuration was not changed; this stop applies only to this service process.';
        if (entry.mutable) entry.config = { ...entry.config, enabled: false };
        return {
          state: server.scenario?.data.stopState ?? 'stopped',
          output: `${server.scenario?.data.stopOutput ?? 'cua-driver exited'}\n${persistence}`,
        };
      }
      case 'mcpManagementService.listServers':
        return server.managedMcpServers();
      case 'mcpManagementService.getServer': {
        const [name] = args;
        const entry = server.mcpManaged.find((candidate) => candidate.name === name);
        if (entry === undefined) throw invalid('mcp.server_not_found', 40408);
        return structuredClone(entry);
      }
      case 'mcpManagementService.addServer': {
        const [config] = args;
        if (server.mcpManaged.some((entry) => entry.name === config.name)) {
          throw invalid(`MCP server "${config.name}" already exists`, 40001);
        }
        const { name, ...serverConfig } = config;
        server.mcpManaged.push({ name, config: structuredClone(serverConfig), source: 'global', origin: '/home/fixture/mcp.json', mutable: true });
        return server.managedMcpServers();
      }
      case 'mcpManagementService.updateServer': {
        const [config] = args;
        const index = server.mcpManaged.findIndex((entry) => entry.name === config.name);
        if (index < 0) throw invalid('mcp.server_not_found', 40408);
        if (!server.mcpManaged[index].mutable) throw invalid('MCP server is read-only', 40001);
        const { name, ...serverConfig } = config;
        server.mcpManaged[index] = { ...server.mcpManaged[index], config: structuredClone(serverConfig) };
        return server.managedMcpServers();
      }
      case 'mcpManagementService.removeServer': {
        const [name] = args;
        const index = server.mcpManaged.findIndex((entry) => entry.name === name);
        if (index < 0) throw invalid('mcp.server_not_found', 40408);
        if (!server.mcpManaged[index].mutable) throw invalid('MCP server is read-only', 40001);
        server.mcpManaged.splice(index, 1);
        return server.managedMcpServers();
      }
      case 'mcpManagementService.testServer': {
        const [target] = args;
        const name = target.name ?? target.server?.name ?? 'server';
        return { success: true, output: `fixture probe reached ${name}` };
      }
      case 'hostFolderBrowser.browse':
        return browseFolder(server, args[0]);
      case 'workspaceService.list':
        return workspaceItems();
      case 'workspaceService.get': {
        const [workspaceId] = args;
        return workspaceItems().find((workspace) => workspace.id === workspaceId);
      }
      case 'workspaceService.createOrTouch': {
        const [root, name] = args;
        let workspace = server.workspaces.find((entry) => entry.root === root);
        if (workspace === undefined) {
          workspace = { id: `wd_fixture_${Date.now().toString(36)}`, root, name: name ?? root, created_at: now(), last_opened_at: now(), session_count: 0, pinned: false };
          server.workspaces.push(workspace);
        } else {
          workspace.last_opened_at = now();
          if (name !== undefined) workspace.name = name;
        }
        return workspaceItems().find((entry) => entry.id === workspace.id);
      }
      case 'workspaceService.update': {
        const [workspaceId, patch] = args;
        const workspace = server.workspaces.find((entry) => entry.id === workspaceId);
        if (workspace === undefined) return undefined;
        if (patch.name !== undefined) workspace.name = patch.name;
        if (patch.pinned !== undefined) workspace.pinned = patch.pinned;
        return workspaceItems().find((entry) => entry.id === workspaceId);
      }
      case 'workspaceService.delete': {
        const [workspaceId] = args;
        server.workspaces = server.workspaces.filter((entry) => entry.id !== workspaceId);
        return undefined;
      }
      case 'fileService.save': {
        const [base64, filename, options] = args;
        const bytes = Buffer.from(base64, 'base64');
        const meta = {
          id: `file_fixture_${++server.fileCounter}`,
          name: options.name ?? filename,
          media_type: options.mimeType ?? 'application/octet-stream',
          size: bytes.length,
          created_at: now(),
        };
        server.files.set(meta.id, { meta, bytes });
        server.lastFileUpload = meta;
        return meta;
      }
      case 'fileService.get': {
        const [fileId] = args;
        const file = server.files.get(fileId);
        if (file === undefined) throw invalid('file.not_found', 40409);
        return { meta: structuredClone(file.meta), data: file.bytes.toString('base64') };
      }
      case 'fileService.delete': {
        const [fileId] = args;
        if (!server.files.delete(fileId)) throw invalid('file.not_found', 40409);
        return undefined;
      }
      // Contract-level task-board mock: a scenario seeds `taskBoard`
      // ({ storage, cards, detail? }) and every board read is served from it in
      // the real BoardResult / BoardPage / BoardCard shapes, so the production
      // GlobalTaskBoard → TaskBoardContainer path renders without special
      // casing. No board data seeded → the board reports an empty, valid page.
      case 'taskBoardService.read': {
        const [input] = args;
        const board = server.scenario?.data.taskBoard ?? { storage: undefined, cards: [], detail: {} };
        const ok = (value) => ({ ok: true, value });
        const summary = (entry) => structuredClone(entry);
        const cardsFor = (workspaceId) => (board.cards ?? []).filter((entry) => workspaceId === undefined || entry.workspaceId === workspaceId);
        if (input.action === 'preview') {
          return ok({
            mode: 'auto',
            workspaceId: input.workspaceId ?? cardsFor(undefined)[0]?.workspaceId ?? 'wd_unknown',
            root: board.storage?.root ?? 'C:/fixture',
            tasksDirectory: `${board.storage?.root ?? 'C:/fixture'}/.kiki/tasks`,
            existing: true,
            kind: board.storage?.kind ?? 'workspace',
            storageId: board.storage?.storageId,
            selectionOnly: true,
          });
        }
        if (input.action === 'list') {
          const workspaceId = input.workspaceId ?? board.cards?.[0]?.workspaceId ?? server.workspaces[0]?.id;
          const cards = cardsFor(workspaceId).map(summary);
          return ok({ workspaceId: workspaceId ?? 'wd_unknown', storage: structuredClone(board.storage), cards, issues: [] });
        }
        if (input.action === 'show') {
          const entry = (board.cards ?? []).find((row) => row.id === input.id && row.workspaceId === input.workspaceId);
          if (entry === undefined) return { ok: false, error: { code: 'BOARD_CARD_NOT_FOUND', message: `no card ${input.id}` } };
          const detail = board.detail?.[input.id] ?? { description: '', prd: '' };
          return ok({ ...summary(entry), description: detail.description ?? '', prd: detail.prd ?? '', handoff: detail.handoff });
        }
        if (input.action === 'overview') {
          const workspaceIds = input.workspaceIds ?? [];
          return ok(workspaceIds.map((workspaceId) => ({
            workspaceId,
            result: { ok: true, value: { workspaceId, storage: structuredClone(board.storage), cards: cardsFor(workspaceId).map(summary), issues: [] } },
          })));
        }
        return { ok: false, error: { code: 'BOARD_UNSUPPORTED', message: `unsupported read action ${input.action}` } };
      }
      case 'taskBoardService.write': {
        const [input] = args;
        const board = server.scenario?.data.taskBoard ?? { cards: [], detail: {} };
        board.cards ??= [];
        const ok = (value) => ({ ok: true, value });
        if (input.action === 'create') {
          const entry = {
            id: `board_fixture_${board.cards.length + 1}`,
            workspaceId: input.workspaceId ?? board.cards[0]?.workspaceId ?? 'wd_unknown',
            storage: structuredClone(board.storage),
            title: input.title,
            priority: input.priority ?? 'P2',
            status: 'active',
            revision: 1,
            createdAt: now(),
            updatedAt: now(),
            completedAt: null,
            archived: false,
            category: input.category ?? '',
            sessionIds: input.sessionIds ?? [],
            executionIds: [],
          };
          board.cards.push(entry);
          board.detail ??= {};
          board.detail[entry.id] = { description: input.description ?? '', prd: '' };
          return ok({ ...structuredClone(entry), description: input.description ?? '', prd: '' });
        }
        if (input.action === 'update') {
          const entry = (board.cards ?? []).find((row) => row.id === input.id);
          if (entry === undefined) return { ok: false, error: { code: 'BOARD_CARD_NOT_FOUND', message: `no card ${input.id}` } };
          const { description, ...summaryPatch } = input.patch;
          Object.assign(entry, { ...summaryPatch, revision: input.expectedRevision + 1, updatedAt: now() });
          // Writes answer with a full BoardCard (summary + detail), like `show`.
          board.detail ??= {};
          const detail = board.detail[input.id] ?? { description: '', prd: '' };
          if (description !== undefined) board.detail[input.id] = { ...detail, description };
          const current = board.detail[input.id] ?? detail;
          return ok({ ...structuredClone(entry), description: current.description ?? '', prd: current.prd ?? '', handoff: current.handoff });
        }
        return { ok: false, error: { code: 'BOARD_UNSUPPORTED', message: `unsupported write action ${input.action}` } };
      }
      case 'taskBoardService.overview': {
        const board = server.scenario?.data.taskBoard ?? { storage: undefined, cards: [] };
        // Cover every registered workspace so a multi-workspace board reads as a
        // healthy (possibly empty) overview instead of a per-workspace failure.
        const workspaceIds = [...new Set([
          ...(board.cards ?? []).map((entry) => entry.workspaceId),
          ...server.workspaces.map((workspace) => workspace.id),
        ])];
        return {
          ok: true,
          value: workspaceIds.map((workspaceId) => ({
            workspaceId,
            result: { ok: true, value: { workspaceId, storage: structuredClone(board.storage), cards: (board.cards ?? []).filter((entry) => entry.workspaceId === workspaceId).map((entry) => structuredClone(entry)), issues: [] } },
          })),
        };
      }
      case 'pluginImportService.sources':
      case 'pluginImportService.discover':
      case 'pluginImportService.preview':
      case 'pluginImportService.start':
      case 'pluginImportService.jobs':
      case 'pluginImportService.job':
      case 'pluginImportService.cancel':
      case 'pluginImportService.resume':
      case 'pluginImportService.archives':
      case 'pluginImportService.read': {
        // The import surface is a whole page, so its ten methods are answered
        // in one place rather than ten switch arms.
        return callImportService(server, procedure.method, args).data;
      }
      // Media: the whole source list and the four writes that change it, the
      // installed provider list, the discovery roster, and the on-demand
      // capability/voice reads. The agent-scoped pair is answered through the
      // job's own session and agent, so the fixture can prove the GUI reaches
      // them the way the contract requires.
      case 'pluginMediaService.sources':
      case 'pluginMediaService.setSources':
      case 'pluginMediaService.catalog':
      case 'pluginMediaService.providers':
      case 'pluginMediaService.managedSources':
      case 'pluginMediaService.sourceSettings':
      case 'pluginMediaService.updateSource':
      case 'pluginMediaService.addScriptSource':
      case 'pluginMediaService.capabilities':
      case 'pluginMediaService.voices':
      case 'pluginMediaService.jobs':
      case 'pluginMediaService.job': {
        return callMediaService(server, procedure.method, args);
      }
      case 'agentPluginMediaService.cancel':
      case 'agentPluginMediaService.resume': {
        return callAgentMediaService(server, procedure.method, args, procedure.sessionId, procedure.agentId);
      }
      default:
        throw invalid(`Unsupported fixture procedure: ${procedure.service}.${procedure.method}`, 40401);
    }
  }

  connect(socket) {
    const state = { views: new Map(), subscriptions: new Map(), terminals: new Map(), lastInbound: Date.now() };
    this.connections.set(socket, state);
    this.server.sockets.add(socket);
    const send = (frame) => this.server.sendFrame(socket, frame);
    const heartbeat = setInterval(() => {
      if (Date.now() - state.lastInbound > 30_000) return socket.terminate();
      send({ type: 'ping', data: { nonce: String(Date.now()), heartbeatMs: 10_000 } });
    }, 10_000);
    socket.on('close', () => {
      clearInterval(heartbeat);
      for (const [terminal, sink] of state.terminals) terminal.attachments.delete(sink);
      state.terminals.clear();
      this.connections.delete(socket);
      this.server.sockets.delete(socket);
    });
    socket.on('message', (raw) => {
      state.lastInbound = Date.now();
      const frame = codec.decodeJsonFrame(String(raw));
      if (frame === undefined) return;
      this.server.wsInbound.push(frame);
      if (this.server.wsInbound.length > 400) this.server.wsInbound.shift();
      try {
        if (frame.type === 'pong') return;
        if (typeof frame.id !== 'string' || frame.id.length === 0) throw invalid('id required');
        if (Object.hasOwn(terminalControls, frame.type)) { this.terminalControl(socket, state, frame); return; }
        if (frame.type === 'view_detach') { state.views.delete(frame.id); return; }
        if (frame.type === 'unsubscribe') { state.subscriptions.delete(frame.id); return; }
        if (frame.type === 'subscribe') {
          const coreEvents = frame.scope === 'core' && frame.service === undefined && frame.event === 'events';
          const agentEvents = frame.scope === 'agent' && frame.service === undefined && frame.event === 'events'
            && typeof frame.sessionId === 'string' && typeof frame.agentId === 'string';
          // A session-scope service emitter (execution.changed): the klient
          // observe() over `sessionExecutionControl.onDidChange` lands here.
          const sessionExecutionEmitter = frame.scope === 'session'
            && frame.service === 'sessionExecutionControl' && frame.event === 'onDidChange'
            && typeof frame.sessionId === 'string';
          if (!coreEvents && !agentEvents && !sessionExecutionEmitter) throw invalid(`Unsupported fixture subscription: ${frame.scope}.${frame.service ?? ''}.${frame.event}`, 40401);
          if (state.subscriptions.has(frame.id)) throw invalid('id already in use');
          state.subscriptions.set(frame.id, frame);
          send({ type: 'subscribed', id: frame.id });
          return;
        }
        if (frame.type !== 'view_attach') throw invalid(`Unsupported fixture frame: ${frame.type}`, 40401);
        const input = parse(view.sessionViewSubscribeInputSchema, frame.data?.input);
        const generation = frame.data?.generation;
        if (!Number.isInteger(generation) || generation < 0) throw invalid('invalid generation');
        const coverageVersion = frame.data?.transcript_coverage_version;
        if (Object.values(input.transcriptGrades).some((grade) => grade !== 'off') && coverageVersion !== 2) {
          throw invalid('Transcript coverage requires a newer client; upgrade Kiki before reading transcripts.');
        }
        const session = this.server.sessions.get(frame.sessionId);
        if (session === undefined) throw invalid('session not found', 40401);
        const previous = state.views.get(frame.id);
        const active = { id: frame.id, sessionId: frame.sessionId, input, generation, coverageVersion, target: null };
        const target = new SessionViewTarget(frame.sessionId, (signal) => this.signal(socket, active, signal));
        active.target = target;
        state.views.set(frame.id, active);
        const currentSessionCursor = { seq: session.seq, epoch: session.epoch };
        const cursor = input.sessionCursor;
        const bootstrap = input.bootstrap === true;
        target.begin(generation, bootstrap);
        if (bootstrap) {
          for (const entry of session.journal) {
            if (entry.seq > cursor.seq) target.replay(toViewEnvelope(frame.sessionId, entry.frame));
          }
          void target.drain();
          this.seedTranscript(session, active, previous);
          const snapshot = boundScenarioSnapshot(session, {
            as_of_seq: session.seq,
            epoch: session.epoch,
            session: session.record,
            messages: { items: [], has_more: false },
            in_flight_turn: session.inFlightTurn,
            subagents: session.subagents,
            contentRefs: session.contentRefs.length > 0 ? session.contentRefs : undefined,
            pending_approvals: session.pendingApprovals,
            pending_questions: session.pendingQuestions,
          });
          target.seedSnapshot(snapshot);
          target.finish({ seq: snapshot.as_of_seq, epoch: snapshot.epoch }, frame.data?.reconnected === true);
        } else {
          const reason = cursor.epoch !== undefined && cursor.epoch !== session.epoch ? 'epoch_changed'
            : cursor.seq > session.seq ? 'session_recreated'
            : cursor.seq < (session.journal[0]?.seq ?? session.seq + 1) - 1 ? 'buffer_overflow' : undefined;
          if (reason !== undefined) {
            target.sendControl({
              type: 'resync_required',
              payload: { reason, current_seq: currentSessionCursor.seq, epoch: currentSessionCursor.epoch },
            });
          } else {
            for (const entry of session.journal) {
              if (entry.seq > cursor.seq) target.replay(toViewEnvelope(frame.sessionId, entry.frame));
            }
          }
          void target.drain();
          this.seedTranscript(session, active, previous);
          target.finish(currentSessionCursor, frame.data?.reconnected === true);
        }
      } catch (error) {
        if (frame.type === 'view_attach') state.views.delete(frame.id);
        send({ type: frame.type === 'view_attach' ? 'view_error' : frame.type === 'stream' ? 'stream_error' : frame.type.startsWith('terminal_') ? 'terminal_ack' : 'error', id: frame.id, code: error.code ?? 50001, msg: error.message });
      }
    });
  }

  terminalControl(socket, state, frame) {
    const { payload } = parse(terminalControls[frame.type], { type: frame.type, id: frame.id, payload: frame.data });
    const session = this.server.sessions.get(payload.session_id);
    if (session === undefined) throw invalid('session.not_found', 40401);
    const terminal = session.terminals.get(payload.terminal_id);
    if (terminal === undefined) throw invalid('terminal.not_found', 40414);
    const ack = (data = {}) => this.server.sendFrame(socket, { type: 'terminal_ack', id: frame.id, code: 0, msg: 'success', data });
    if (frame.type === 'terminal_input') { terminal.write(payload.data); return; }
    if (frame.type === 'terminal_resize') { terminal.resize(payload.cols, payload.rows); return; }
    if (frame.type === 'terminal_detach') {
      terminal.attachments.delete(state.terminals.get(terminal));
      state.terminals.delete(terminal);
      ack();
      return;
    }
    const sink = state.terminals.get(terminal) ?? {
      get readyState() { return socket.readyState; },
      send: (raw) => {
        const output = JSON.parse(raw);
        this.server.sendFrame(socket, { type: output.type, data: output });
        if (output.type === 'terminal_exit') {
          terminal.attachments.delete(sink);
          state.terminals.delete(terminal);
        }
      },
    };
    state.terminals.set(terminal, sink);
    terminal.attachments.add(sink);
    const sinceSeq = payload.since_seq ?? 0;
    const earliestSeq = terminal.buffer[0]?.seq ?? null;
    let replayed = 0;
    for (const output of terminal.buffer) if (output.seq > sinceSeq) {
      sink.send(JSON.stringify(output));
      replayed += 1;
    }
    if (terminal.record.status === 'exited') sink.send(JSON.stringify(terminal.exitFrame()));
    ack({ replayed, earliest_seq: earliestSeq, truncated: earliestSeq !== null && sinceSeq + 1 < earliestSeq });
  }

  seedTranscript(session, active, previous) {
    const { input } = active;
    for (const agentId of session.transcript.agents.keys()) {
      const grade = gradeFor(input.transcriptGrades, agentId);
      if (grade === 'off') continue;
      const since = input.transcriptSince?.[agentId];
      const ranks = { off: 0, turn: 1, block: 2, delta: 3 };
      const upgraded = previous?.sessionId === active.sessionId && ranks[grade] > ranks[gradeFor(previous.input.transcriptGrades, agentId)];
      const catchup = since === undefined || upgraded ? undefined : catchUp(session, agentId, since);
      if (catchup?.complete) {
        for (const batch of catchup.batches) {
          const event = session.transcript.opsEvent(agentId, { seq: batch.seq, ops: filterOpsForGrade(grade, batch.ops) });
          active.target.send({ type: 'transcript.ops', session_id: session.record.id, seq: 0, epoch: session.epoch, timestamp: now(), payload: event });
        }
      } else {
        const rawEvent = session.transcript.resetEvent(agentId, grade);
        const event = { ...rawEvent, snapshot: boundScenarioEntities(session, redactSnapshotForGrade(grade, rawEvent.snapshot)) };
        active.target.send({ type: 'transcript.reset', session_id: session.record.id, seq: 0, epoch: session.epoch, timestamp: now(), payload: event });
      }
    }
  }

  signal(socket, active, signal) {
    const data = parse(view.sessionViewSignalSchema, { ...signal, generation: active.generation });
    this.server.sendFrame(socket, { type: 'view_signal', id: active.id,
      data: active.coverageVersion === 2 ? { ...data, transcript_coverage_version: 2 } : data });
  }

  deliver(socket, active, frame) {
    active.target.send(toViewEnvelope(active.sessionId, frame));
  }

  emit(sessionId, frame) {
    const schema = busEvents.get(frame.type);
    const payload = frame.type === 'session.meta.updated'
      ? { ...frame.payload, patch: frame.payload.patch ?? { title: frame.payload.title } } : frame.payload;
    const data = schema === undefined ? undefined : { type: frame.type, payload: parse(schema, payload) };
    for (const [socket, state] of this.connections) {
      for (const active of state.views.values()) if (active.sessionId === sessionId) this.deliver(socket, active, frame);
      if (data !== undefined) for (const [id, subscription] of state.subscriptions) {
        if (subscription.scope === 'core') this.server.sendFrame(socket, { type: 'event', id, data });
      }
    }
  }

  /** A global bus fact (`{ type, payload }`) to every core `events` subscriber, validated like the real server's. */
  emitGlobal(type, payload) {
    const schema = busEvents.get(type);
    if (schema === undefined) throw new Error(`Unknown global bus event: ${type}`);
    const data = { type, payload: parse(schema, payload) };
    for (const [socket, state] of this.connections) {
      for (const [id, subscription] of state.subscriptions) {
        if (subscription.scope === 'core') this.server.sendFrame(socket, { type: 'event', id, data });
      }
    }
  }

  /**
   * A session execution state to that session's `sessionExecutionControl`
   * emitter subscribers. The payload is the contract's `ExecutionControlState`
   * (validated by the klient hub against `executionControlStateSchema`).
   */
  emitExecution(sessionId, state) {
    for (const [socket, connectionState] of this.connections) {
      for (const [id, subscription] of connectionState.subscriptions) {
        if (subscription.scope === 'session' && subscription.service === 'sessionExecutionControl' && subscription.sessionId === sessionId) {
          this.server.sendFrame(socket, { type: 'event', id, data: structuredClone(state) });
        }
      }
    }
  }

  applyBindingSettings(sessionId, agentId = 'main') {
    const session = this.server.sessions.get(sessionId);
    if (session === undefined) return;
    const store = modelSwitchStore(this.server, session, agentId);
    for (const entry of store.values()) {
      if (entry.placement !== 'setting' || entry.receipt.state !== 'pending') continue;
      const model = entry.input.model;
      const catalog = this.server.scenario?.data.models?.find(item => (item.id ?? item.model) === model);
      const thinking = entry.input.thinking ?? catalog?.default_effort ?? 'high';
      entry.receipt = { ...entry.receipt, state: 'completed', binding: { model, thinking } };
      if (agentId === 'main') session.record.agent_config = { ...session.record.agent_config, model };
      const batch = session.transcript.commit(agentId, [{ op: 'meta.merge', meta: { agent: { model, thinkingEffort: thinking } } }]);
      if (batch !== undefined) this.server.fanoutTranscriptOps(session, agentId, batch);
      this.emitAgentModelSwitch(sessionId, agentId, 'prompt.model_switch_status', { operationId: entry.input.operationId, receipt: structuredClone(entry.receipt) });
    }
  }

  emitAgentModelSwitch(sessionId, agentId, type, payload) {
    const schema = agentStreamEvents.get(type);
    if (schema === undefined) throw new Error(`Unknown agent event: ${type}`);
    const data = parse(schema, { type, time: Date.now(), ...payload });
    for (const [socket, state] of this.connections) {
      for (const [id, subscription] of state.subscriptions) {
        if (subscription.scope !== 'agent' || subscription.event !== 'events'
          || subscription.sessionId !== sessionId || subscription.agentId !== agentId) continue;
        this.server.sendFrame(socket, { type: 'event', id, data });
      }
    }
  }

  resync(session, reason = 'epoch_changed') {
    for (const [, state] of this.connections) for (const active of state.views.values()) {
      if (active.sessionId === session.record.id) {
        active.target.sendControl({
          type: 'resync_required',
          payload: { reason, current_seq: session.seq, epoch: session.epoch },
        });
      }
    }
  }

  transcript(session, agentId, batch) {
    for (const [, state] of this.connections) for (const active of state.views.values()) {
      if (active.sessionId !== session.record.id) continue;
      const grade = gradeFor(active.input.transcriptGrades, agentId);
      if (grade === 'off') continue;
      const rawEvent = batch === undefined ? session.transcript.resetEvent(agentId, grade)
        : session.transcript.opsEvent(agentId, { seq: batch.seq, ops: filterOpsForGrade(grade, batch.ops) });
      const event = batch === undefined
        ? { ...rawEvent, snapshot: boundScenarioEntities(session, redactSnapshotForGrade(grade, rawEvent.snapshot)) }
        : rawEvent;
      active.target.send({
        type: batch === undefined ? 'transcript.reset' : 'transcript.ops',
        session_id: session.record.id,
        seq: 0,
        epoch: session.epoch,
        timestamp: now(),
        payload: event,
      });
    }
  }
}
