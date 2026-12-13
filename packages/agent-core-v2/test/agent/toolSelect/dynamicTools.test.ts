import { describe, expect, it } from 'vitest';

import {
  collectLoadedDynamicToolNames,
  foldAnnouncedToolNames,
  foldToolAnnouncements,
  isDynamicToolSchemaMessage,
  isLoadableToolsAnnouncement,
  LOADABLE_TOOLS_VARIANT,
  namespaceOf,
  renderLoadableToolsAnnouncement,
  stripDynamicToolContext,
  unattachedNamespaceKey,
} from '#/agent/toolSelect/dynamicTools';
import type { ContextMessage } from '#/agent/contextMemory/types';

function announcement(added: readonly string[], removed: readonly string[]): ContextMessage {
  const text = `<system-reminder>\n${renderLoadableToolsAnnouncement(added, removed).trim()}\n</system-reminder>`;
  return {
    role: 'user',
    content: [{ type: 'text', text }],
    toolCalls: [],
    origin: { kind: 'injection', variant: LOADABLE_TOOLS_VARIANT },
  };
}

function schemaMessage(names: readonly string[]): ContextMessage {
  return {
    role: 'system',
    content: [],
    toolCalls: [],
    tools: names.map((name) => ({ name, description: `${name} desc`, parameters: {} })),
    origin: { kind: 'injection', variant: 'dynamic_tool_schema' },
  };
}

function userMessage(text: string): ContextMessage {
  return { role: 'user', content: [{ type: 'text', text }], toolCalls: [] };
}

describe('foldAnnouncedToolNames', () => {
  it('folds added and removed blocks in order (removed first within a message)', () => {
    const history = [
      announcement(['a', 'b'], []),
      userMessage('hello'),
      announcement(['c'], ['a']),
    ];
    expect([...foldAnnouncedToolNames(history)].toSorted()).toEqual(['b', 'c']);
  });

  it('re-adding a removed name wins (last announcement wins)', () => {
    const history = [announcement(['a'], []), announcement([], ['a']), announcement(['a'], [])];
    expect([...foldAnnouncedToolNames(history)]).toEqual(['a']);
  });

  it('ignores messages without the loadable-tools origin, even with matching text', () => {
    const impostor: ContextMessage = {
      role: 'user',
      content: [{ type: 'text', text: '<tools_added>\nmallory\n</tools_added>' }],
      toolCalls: [],
    };
    expect(foldAnnouncedToolNames([impostor]).size).toBe(0);
  });

  it('folds v1 system_trigger announcements as the loadable-tools ledger', () => {
    const trigger: ContextMessage = {
      role: 'user',
      content: [
        {
          type: 'text',
          text: `<system-reminder>\n${renderLoadableToolsAnnouncement(['a'], [])}\n</system-reminder>`,
        },
      ],
      toolCalls: [],
      origin: { kind: 'system_trigger', name: 'loadable-tools' },
    };
    expect([...foldAnnouncedToolNames([trigger])]).toEqual(['a']);
  });

  it('folds descriptions in new announcements while retaining old name-only lines', () => {
    const history = [
      announcement(['old — Old description.'], []),
      announcement(['new — New description.'], ['old']),
      announcement(['old — Restored description.'], []),
    ];
    expect([...foldAnnouncedToolNames(history)].toSorted()).toEqual(['new', 'old']);
  });

  it('is not confused by the guidance sentence in the same message', () => {
    const history = [announcement(['x'], ['y'])];
    expect([...foldAnnouncedToolNames(history)]).toEqual(['x']);
  });
});

function namespacedAnnouncement(blocks: {
  readonly added?: readonly string[];
  readonly removed?: readonly string[];
  readonly nsAdded?: readonly string[];
  readonly nsRemoved?: readonly string[];
}): ContextMessage {
  const sections: string[] = [];
  if (blocks.added !== undefined && blocks.added.length > 0) {
    sections.push(`<tools_added>\n${blocks.added.join('\n')}\n</tools_added>`);
  }
  if (blocks.nsAdded !== undefined && blocks.nsAdded.length > 0) {
    sections.push(`<tool_namespaces_added>\n${blocks.nsAdded.join('\n')}\n</tool_namespaces_added>`);
  }
  if (blocks.nsRemoved !== undefined && blocks.nsRemoved.length > 0) {
    sections.push(`<tool_namespaces_removed>\n${blocks.nsRemoved.join('\n')}\n</tool_namespaces_removed>`);
  }
  if (blocks.removed !== undefined && blocks.removed.length > 0) {
    sections.push(`<tools_removed>\n${blocks.removed.join('\n')}\n</tools_removed>`);
  }
  return {
    role: 'user',
    content: [{ type: 'text', text: `<system-reminder>\n${sections.join('\n\n')}\n</system-reminder>` }],
    toolCalls: [],
    origin: { kind: 'injection', variant: LOADABLE_TOOLS_VARIANT },
  };
}

describe('foldToolAnnouncements namespace supersession', () => {
  const remoteNamespaceOf = (name: string): string =>
    name.startsWith('plugin__remote_lab__') ? 'remote:lab' : unattachedNamespaceKey(name);

  it('a namespace summary supersedes its member inline rows without any removal rows', () => {
    const members = Array.from({ length: 12 }, (_, i) => `plugin__remote_lab__tool_${i}`);
    const history = [
      namespacedAnnouncement({ added: members }),
      namespacedAnnouncement({ nsAdded: ['remote:lab (13 tools: kiki_computer×13) — Remote space "Lab"'] }),
    ];
    const fold = foldToolAnnouncements(history, remoteNamespaceOf);
    expect([...fold.inlineNames]).toEqual([]);
    expect([...fold.namespaceLines.keys()]).toEqual(['remote:lab']);
  });

  it('inline rows supersede the namespace summary when it shrinks back below the threshold', () => {
    const members = Array.from({ length: 12 }, (_, i) => `plugin__remote_lab__tool_${i}`);
    const history = [
      namespacedAnnouncement({ nsAdded: ['remote:lab (13 tools) — Remote space "Lab"'] }),
      namespacedAnnouncement({ added: members }),
    ];
    const fold = foldToolAnnouncements(history, remoteNamespaceOf);
    expect(fold.namespaceLines.size).toBe(0);
    expect(fold.inlineNames.size).toBe(12);
  });

  it('member rows of other namespaces survive an unrelated namespace summary', () => {
    const history = [
      namespacedAnnouncement({ added: ['mcp__github__create_issue — Create an issue.'] }),
      namespacedAnnouncement({ nsAdded: ['remote:lab (13 tools) — Remote space "Lab"'] }),
    ];
    const fold = foldToolAnnouncements(history, remoteNamespaceOf);
    expect([...fold.inlineNames]).toEqual(['mcp__github__create_issue']);
    expect([...fold.namespaceLines.keys()]).toEqual(['remote:lab']);
  });

  it('unregistered member names resolve to singleton keys and keep their own row lifecycle', () => {
    const history = [
      namespacedAnnouncement({ added: ['plugin__gone__tool_a'] }),
      namespacedAnnouncement({ nsAdded: ['plugin:gone (5 tools)'] }),
    ];
    const fold = foldToolAnnouncements(history);
    expect([...fold.inlineNames]).toEqual(['plugin__gone__tool_a']);
    expect([...fold.namespaceLines.keys()]).toEqual(['plugin:gone']);
  });

  it('tool_namespaces_removed drops only the summary line', () => {
    const history = [
      namespacedAnnouncement({
        nsAdded: ['remote:lab (13 tools) — Remote space "Lab"'],
      }),
      namespacedAnnouncement({ nsRemoved: ['remote:lab'] }),
    ];
    const fold = foldToolAnnouncements(history, remoteNamespaceOf);
    expect(fold.namespaceLines.size).toBe(0);
  });

  it('a legacy flat transcript upgrades to a namespace summary in one pass', () => {
    const members = Array.from({ length: 13 }, (_, i) => `plugin__remote_lab__tool_${i}`);
    const history = [
      announcement(members, []),
      namespacedAnnouncement({ nsAdded: ['remote:lab (13 tools) — Remote space "Lab"'] }),
    ];
    const fold = foldToolAnnouncements(history, remoteNamespaceOf);
    expect(fold.inlineNames.size).toBe(0);
    expect([...fold.namespaceLines.keys()]).toEqual(['remote:lab']);
  });

  it('an updated summary line replaces the stale one for the same namespace', () => {
    const history = [
      namespacedAnnouncement({ nsAdded: ['remote:lab (13 tools) — Remote space "Lab"'] }),
      namespacedAnnouncement({ nsAdded: ['remote:lab (14 tools) — Remote space "Lab"'] }),
    ];
    const fold = foldToolAnnouncements(history, remoteNamespaceOf);
    expect(fold.namespaceLines.get('remote:lab')).toBe('remote:lab (14 tools) — Remote space "Lab"');
  });
});

describe('renderLoadableToolsAnnouncement', () => {
  it('emits only the non-empty blocks', () => {
    const addedOnly = renderLoadableToolsAnnouncement(['a'], []);
    expect(addedOnly).toContain('<tools_added>\na\n</tools_added>');
    expect(addedOnly).not.toContain('<tools_removed>');

    const removedOnly = renderLoadableToolsAnnouncement([], ['b']);
    expect(removedOnly).toContain('<tools_removed>\nb\n</tools_removed>');
    expect(removedOnly).not.toContain('<tools_added>');
  });

  it('renders the first description sentence and truncates it to about 100 characters', () => {
    const description = `${'a'.repeat(120)}. This sentence is not included.`;
    const rendered = renderLoadableToolsAnnouncement([{ name: 'alpha', description }], []);
    const line = rendered.match(/<tools_added>\n([^\n]+)\n<\/tools_added>/u)?.[1];
    expect(line).toBe(`alpha — ${'a'.repeat(99)}…`);
    expect(line).not.toContain('This sentence');
    expect(line?.length).toBe(108);
  });
});

describe('stripDynamicToolContext', () => {
  it('returns the identical array when there is nothing to strip', () => {
    const history = [userMessage('a'), userMessage('b')];
    expect(stripDynamicToolContext(history)).toBe(history);
  });

  it('drops announcements and content-free schema messages, keeps everything else', () => {
    const history = [
      userMessage('a'),
      announcement(['t'], []),
      schemaMessage(['t']),
      userMessage('b'),
    ];
    const stripped = stripDynamicToolContext(history);
    expect(stripped.map((m) => m.role)).toEqual(['user', 'user']);
  });

  it('strips only the tools field from a message that also has content', () => {
    const mixed: ContextMessage = {
      ...schemaMessage(['t']),
      content: [{ type: 'text', text: 'note' }],
    };
    const stripped = stripDynamicToolContext([mixed]);
    expect(stripped).toHaveLength(1);
    expect(stripped[0]!.tools).toBeUndefined();
    expect(stripped[0]!.content).toEqual([{ type: 'text', text: 'note' }]);
  });
});

describe('predicates and ledger scan', () => {
  it('classifies schema messages and announcements by their anchors', () => {
    expect(isDynamicToolSchemaMessage(schemaMessage(['t']))).toBe(true);
    expect(isDynamicToolSchemaMessage(userMessage('x'))).toBe(false);
    expect(isLoadableToolsAnnouncement(announcement(['t'], []))).toBe(true);
    expect(isLoadableToolsAnnouncement(userMessage('x'))).toBe(false);
  });

  it('collects the union of loaded names across schema messages', () => {
    const history = [schemaMessage(['a', 'b']), userMessage('x'), schemaMessage(['b', 'c'])];
    expect([...collectLoadedDynamicToolNames(history)].toSorted()).toEqual(['a', 'b', 'c']);
  });
});


it('preserves other capability sources when stripping a loadable-tools delta', () => {
  const parts = [{ variant: 'loadable-tools', content: renderLoadableToolsAnnouncement(['new-tool'], []) },
    { variant: 'agent_profile_changes', content: 'profile removed' }];
  const delta: ContextMessage = { role: 'user', toolCalls: [], content: [{ type: 'text', text: parts.map((part) => part.content).join('\n') }],
    origin: { kind: 'injection', variant: 'capability_delta', disclosure: { parts } } };
  expect([...foldAnnouncedToolNames([delta])]).toEqual(['new-tool']);
  const stripped = stripDynamicToolContext([delta]);
  expect(stripped).toHaveLength(1);
  expect(stripped[0]?.content).toEqual([{ type: 'text', text: '<system-reminder>\nprofile removed\n</system-reminder>' }]);
  expect(isLoadableToolsAnnouncement(stripped[0]!)).toBe(false);
  expect(delta.content[0]).toMatchObject({ text: expect.stringContaining('new-tool') });
});

describe('namespaceOf browser grouping', () => {
  it('groups ego host scripts with browser operations and remote browser tools', () => {
    for (const name of ['browser__agent_browser_snapshot', 'browser__ego_run', 'browser__remote_host__ego_run', 'browser__remote_host__click']) {
      expect(namespaceOf({ name, source: 'builtin' })).toBe('browser');
    }
    expect(namespaceOf({ name: 'browser__ego_run', source: 'builtin', discovery: { namespace: 'remote:lab' } })).toBe('remote:lab');
    expect(namespaceOf({ name: 'plugin__kiki_cua__cua_observe', source: 'plugin' })).toBe('plugin');
    expect(namespaceOf({ name: 'Read', source: 'builtin' })).toBe('builtin');
  });
});
