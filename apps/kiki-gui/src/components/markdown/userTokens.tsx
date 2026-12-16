/**
 * Inline user-bubble reference tokens inside Streamdown Markdown:
 * - `kiki://agents/<profile>` -> `<AgentRefChip />`
 * - `/s/session_...`, `/p/<conn>/s/...`, `/h/<home>/s/...`, `/rooms/...`, local URLs -> `<ThreadRefChip inline />` / `<RoomRefChip inline />`
 * - `@subagent` mentions -> `[data-ref-chip="subagent"]` chip
 *
 * Uses sentinel links at the mdast layer (skipping fenced code, inline code,
 * HTML, and explicit links) so `rehype-sanitize` preserves them and
 * `MarkdownAnchor` renders the real shared chips without duplicating logic.
 */

import { createContext, useContext, useMemo, type ReactNode } from 'react';

import { findAgentRefs } from '@kiki/protocol';
import type { AgentReference } from '@kiki/transcript';
import { findConversationRefs, type ConversationRefMatch } from '@kiki/session-core/composer';
import { agentRefDelegation } from '@kiki/session-core/session';

import { useRoomRefDirectory, type RoomRefDirectoryEntry } from '../../lib/roomRefs';
import { useThreadRefDirectory, type ThreadRefEntry } from '../../lib/threadRefs';
import { AgentRefChip, useAgentRefResolution } from '../AgentRefChip';
import { RoomRefChip, ThreadRefChip } from '../ThreadRefChip';
import type { MdastNodeLike } from './remarkLinks';

export const USER_AGENT_REF_SENTINEL = '/__kiki-agent-ref/';
export const USER_THREAD_REF_SENTINEL = '/__kiki-thread-ref/';
export const USER_SUBAGENT_MENTION_SENTINEL = '/__kiki-subagent-mention/';

const SUBAGENT_MENTION_RE = /(^|\s)(@[\w-]+)(?=\s|$)/gu;

export interface MarkdownUserRefsOptions {
  readonly agentReferences?: readonly AgentReference[];
  readonly messageId?: string;
}

interface MarkdownUserRefsContextValue {
  readonly agentByProfile: ReadonlyMap<string, AgentReference>;
  readonly messageId?: string;
  readonly lookupThread: (id: string, ref?: ConversationRefMatch) => ThreadRefEntry;
  readonly lookupRoom: (id: string, ref?: ConversationRefMatch) => RoomRefDirectoryEntry;
  readonly threadGroup: readonly ThreadRefEntry[];
}

const MarkdownUserRefsContext = createContext<MarkdownUserRefsContextValue | null>(null);

export function MarkdownUserRefsProvider({
  text,
  options,
  children,
}: {
  readonly text: string;
  readonly options: MarkdownUserRefsOptions;
  readonly children: ReactNode;
}) {
  const refs = useMemo(() => findConversationRefs(text), [text]);
  const threads = useMemo(() => refs.filter((ref) => ref.kind === 'session'), [refs]);
  const rooms = useMemo(() => refs.filter((ref) => ref.kind === 'room'), [refs]);
  const threadIds = useMemo(() => threads.map((ref) => ref.id), [threads]);
  const roomIds = useMemo(() => rooms.map((ref) => ref.id), [rooms]);
  const threadDirectory = useThreadRefDirectory(threadIds, undefined, undefined, undefined, { refs: threads });
  const roomDirectory = useRoomRefDirectory(roomIds, undefined, { refs: rooms });
  const agentByProfile = useMemo(() => {
    const map = new Map<string, AgentReference>();
    for (const ref of options.agentReferences ?? []) {
      if (!map.has(ref.profile)) map.set(ref.profile, ref);
    }
    return map;
  }, [options.agentReferences]);
  const value = useMemo<MarkdownUserRefsContextValue>(
    () => ({
      agentByProfile,
      messageId: options.messageId,
      lookupThread: threadDirectory.lookup,
      lookupRoom: roomDirectory.lookup,
      threadGroup: threads.map((ref) => threadDirectory.lookup(ref.id, ref)),
    }),
    [agentByProfile, options.messageId, threadDirectory, roomDirectory, threads],
  );
  return <MarkdownUserRefsContext.Provider value={value}>{children}</MarkdownUserRefsContext.Provider>;
}

export function hasUserInlineToken(text: string): boolean {
  if (text.includes('kiki://') && findAgentRefs(text).length > 0) return true;
  if (findConversationRefs(text).length > 0) return true;
  if (text.includes('@') && /(^|\s)@[\w-]+(?=\s|$)/u.test(text)) return true;
  return false;
}

interface InlineTokenMatch {
  readonly start: number;
  readonly end: number;
  readonly url: string;
  readonly label: string;
  readonly priority: number;
}

function scanUserInlineTokens(value: string): InlineTokenMatch[] {
  const raw: InlineTokenMatch[] = [];
  if (value.includes('kiki://')) {
    for (const match of findAgentRefs(value)) {
      raw.push({
        start: match.start,
        end: match.end,
        url: `${USER_AGENT_REF_SENTINEL}${encodeURIComponent(match.profile.toWellFormed())}?start=${match.start}`,
        label: match.raw,
        priority: 0,
      });
    }
  }
  for (const match of findConversationRefs(value)) {
    raw.push({
      start: match.start,
      end: match.end,
      url: `${USER_THREAD_REF_SENTINEL}${encodeURIComponent(match.raw.toWellFormed())}`,
      label: match.raw,
      priority: 1,
    });
  }
  if (value.includes('@')) {
    for (const match of value.matchAll(SUBAGENT_MENTION_RE)) {
      const tokenStart = (match.index ?? 0) + (match[1]?.length ?? 0);
      const label = match[2] ?? '';
      if (label === '') continue;
      raw.push({
        start: tokenStart,
        end: tokenStart + label.length,
        url: `${USER_SUBAGENT_MENTION_SENTINEL}${encodeURIComponent(label.toWellFormed())}`,
        label,
        priority: 2,
      });
    }
  }
  if (raw.length <= 1) return raw;
  raw.sort((a, b) => a.start - b.start || a.priority - b.priority || b.end - a.end);
  const accepted: InlineTokenMatch[] = [];
  let lastEnd = -1;
  for (const item of raw) {
    if (item.start < lastEnd) continue;
    accepted.push(item);
    lastEnd = item.end;
  }
  return accepted;
}

/**
 * Remark plugin for user bubbles: converts `kiki://agents/<profile>`,
 * conversation links (`/s/session_...`, `/p/.../s/...`, `/h/.../s/...`, `/rooms/...`,
 * loopback session URLs), and `@subagent` mentions into sentinel links so
 * `rehype-sanitize` preserves them while fenced/inline code stays literal.
 */
export function remarkUserInlineTokens() {
  return (tree: MdastNodeLike) => {
    const visit = (node: MdastNodeLike): void => {
      if (node.type === 'link' && typeof node.url === 'string') {
        const isBare =
          node.children !== undefined &&
          node.children.length === 1 &&
          node.children[0]?.type === 'text' &&
          node.children[0].value === node.url;
        if (isBare) {
          const agentHit = findAgentRefs(node.url)[0];
          if (agentHit !== undefined && agentHit.start === 0 && agentHit.end === node.url.length) {
            node.url = `${USER_AGENT_REF_SENTINEL}${encodeURIComponent(agentHit.profile.toWellFormed())}?start=0`;
            return;
          }
          const convHit = findConversationRefs(node.url)[0];
          if (convHit !== undefined && convHit.start === 0 && convHit.end === node.url.length) {
            node.url = `${USER_THREAD_REF_SENTINEL}${encodeURIComponent(convHit.raw.toWellFormed())}`;
            return;
          }
        }
        return;
      }
      if (node.type === 'code' || node.type === 'inlineCode' || node.type === 'html') return;
      if (node.children === undefined) return;
      node.children = node.children.flatMap((child): MdastNodeLike[] => {
        if (child.type !== 'text' || child.value === undefined) {
          visit(child);
          return [child];
        }
        const value = child.value;
        const tokens = scanUserInlineTokens(value);
        if (tokens.length === 0) return [child];
        const nodes: MdastNodeLike[] = [];
        let offset = 0;
        for (const token of tokens) {
          if (token.start > offset) {
            nodes.push({ type: 'text', value: value.slice(offset, token.start) });
          }
          nodes.push({
            type: 'link',
            url: token.url,
            children: [{ type: 'text', value: token.label }],
          });
          offset = token.end;
        }
        if (offset < value.length) {
          nodes.push({ type: 'text', value: value.slice(offset) });
        }
        return nodes;
      });
    };
    visit(tree);
  };
}

function AgentTokenChip({ href }: { readonly href: string }) {
  const ctx = useContext(MarkdownUserRefsContext);
  const resolution = useAgentRefResolution();
  const body = href.slice(USER_AGENT_REF_SENTINEL.length);
  const [encodedProfile, query = ''] = body.split('?', 2);
  let profile = encodedProfile ?? '';
  try {
    profile = decodeURIComponent(profile);
  } catch {
    // keep raw segment
  }
  const startParam = new URLSearchParams(query).get('start') ?? '0';
  const reference: AgentReference = ctx?.agentByProfile.get(profile) ?? {
    refId: `text:${startParam}`,
    profile,
    executor: 'native',
    configuration: 'native' as const,
    label: profile,
  };
  const delegation =
    resolution === null
      ? { status: 'pending' as const }
      : agentRefDelegation(reference, resolution.tasks, ctx?.messageId);
  return <AgentRefChip reference={reference} delegation={delegation} onOpen={resolution?.onOpenAgent} />;
}

function ConversationTokenChip({ href, fallback }: { readonly href: string; readonly fallback: ReactNode }) {
  const ctx = useContext(MarkdownUserRefsContext);
  let raw = href.slice(USER_THREAD_REF_SENTINEL.length);
  try {
    raw = decodeURIComponent(raw);
  } catch {
    // keep raw
  }
  const match = findConversationRefs(raw)[0];
  if (match === undefined) return <span>{fallback}</span>;
  if (match.kind === 'room') {
    const entry: RoomRefDirectoryEntry = ctx?.lookupRoom(match.id, match) ?? {
      name: undefined,
      exists: false,
      memberCount: undefined,
      connectionId: match.connectionId,
      localHomeId: match.localHomeId,
    };
    return <RoomRefChip roomId={match.id} entry={entry} href={match.href} inline />;
  }
  const entry: ThreadRefEntry = ctx?.lookupThread(match.id, match) ?? {
    session: undefined,
    workspace: undefined,
    connectionId: match.connectionId,
    localHomeId: match.localHomeId,
  };
  return <ThreadRefChip sessionId={match.id} entry={entry} group={ctx?.threadGroup} href={match.href} inline />;
}

export function renderUserTokenAnchor(href: string | undefined, children: ReactNode): ReactNode | undefined {
  if (href === undefined) return undefined;
  if (href.startsWith(USER_AGENT_REF_SENTINEL)) {
    return <AgentTokenChip href={href} />;
  }
  if (href.startsWith(USER_THREAD_REF_SENTINEL)) {
    return <ConversationTokenChip href={href} fallback={children} />;
  }
  if (href.startsWith(USER_SUBAGENT_MENTION_SENTINEL)) {
    return (
      <span
        data-ref-chip="subagent"
        className="rounded-md bg-ink/[0.05] px-1 py-px font-mono text-[12px] font-normal text-ink"
      >
        {children}
      </span>
    );
  }
  return undefined;
}
