/**
 * Session provenance metadata for the sidebar: detects ThreadCreate threads
 * (`created_by_session_id`), child branches (`parent_session_id` +
 * `child_session_kind: 'child'`), and forks (`forked_from.session_id`).
 *
 * Rows stay flat at the top level in their own bucket and sort order while
 * preserving their `relation` provenance so no conversation is hidden behind
 * automatic parent nesting.
 */

import type { Session } from '@kiki/protocol';

import type { ConversationListItem, SessionGroup } from '@kiki/session-core/sessions';

export type SessionRelationKind = 'thread' | 'branch' | 'fork';

export interface SessionRelation {
  readonly kind: SessionRelationKind;
  readonly parentId: string;
  /** Creator agent for ThreadCreate threads (`created_by_agent_id`). */
  readonly agentId?: string;
}

/** The session this one came from, if its metadata or fork provenance records one. */
export function sessionRelationOf(session: Session): SessionRelation | undefined {
  const metadata = session.metadata as Record<string, unknown>;
  const createdBy = metadata['created_by_session_id'];
  if (typeof createdBy === 'string' && createdBy !== '' && createdBy !== session.id) {
    const agent = metadata['created_by_agent_id'];
    return { kind: 'thread', parentId: createdBy, agentId: typeof agent === 'string' && agent !== '' ? agent : undefined };
  }
  const parent = metadata['parent_session_id'];
  if (metadata['child_session_kind'] === 'child' && typeof parent === 'string' && parent !== '' && parent !== session.id) {
    return { kind: 'branch', parentId: parent };
  }
  const forkedParent = session.forked_from?.session_id;
  if (typeof forkedParent === 'string' && forkedParent !== '' && forkedParent !== session.id) {
    return { kind: 'fork', parentId: forkedParent };
  }
  return undefined;
}

export interface SessionTreeNode {
  readonly session: Session;
  /** Present when the row came from another session (nested or not). */
  readonly relation?: SessionRelation;
  /** Nested children, in the view's sort order. Empty for leaves. */
  readonly children: readonly SessionTreeNode[];
}

export interface SessionTreeGroup {
  readonly key: string;
  readonly label: string;
  /** Top-level rows; the row count the "Show N more" preview limit counts. */
  readonly nodes: readonly SessionTreeNode[];
  /** Every session in the group, nested children included. */
  readonly total: number;
}

interface TreeNode<T> {
  readonly item: T;
  readonly relation?: SessionRelation;
  readonly children: readonly TreeNode<T>[];
}

interface TreeGroup<T> {
  readonly key: string;
  readonly label: string;
  readonly nodes: readonly TreeNode<T>[];
  readonly total: number;
}

/**
 * The nesting walk over a generic row item. `sessionOf` returns the session
 * an item nests by, or undefined for rows that can never nest or host (a
 * room: it has no creator metadata and no session ever names it as parent).
 */
function nestItems<T>(
  groups: readonly SessionGroup<T>[],
  sessionOf: (item: T) => Session | undefined,
  _options: { readonly crossGroups: boolean; readonly topLevelIds?: ReadonlySet<string> },
): TreeGroup<T>[] {
  const result: TreeGroup<T>[] = [];
  for (const group of groups) {
    const nodes: TreeNode<T>[] = [];
    for (const item of group.items) {
      const session = sessionOf(item);
      nodes.push({
        item,
        relation: session === undefined ? undefined : sessionRelationOf(session),
        children: [],
      });
    }
    if (nodes.length > 0) result.push({ key: group.key, label: group.label, nodes, total: nodes.length });
  }
  return result;
}

function toSessionNode(node: TreeNode<Session>): SessionTreeNode {
  return {
    session: node.item,
    ...(node.relation !== undefined ? { relation: node.relation } : {}),
    children: node.children.map(toSessionNode),
  };
}

export function nestSessionThreads(
  groups: readonly SessionGroup[],
  options: { readonly crossGroups: boolean; readonly topLevelIds?: ReadonlySet<string> },
): SessionTreeGroup[] {
  return nestItems<Session>(groups, (session) => session, options).map((group) => ({
    key: group.key,
    label: group.label,
    nodes: group.nodes.map(toSessionNode),
    total: group.total,
  }));
}

export interface ConversationTreeNode {
  readonly item: ConversationListItem;
  /** Present when the row came from another session (nested or not). */
  readonly relation?: SessionRelation;
  /** Nested children, in the view's sort order. Empty for leaves and rooms. */
  readonly children: readonly ConversationTreeNode[];
}

export interface ConversationTreeGroup {
  readonly key: string;
  readonly label: string;
  /** Top-level rows; the row count the "Show N more" preview limit counts. */
  readonly nodes: readonly ConversationTreeNode[];
  /** Every conversation in the group, nested children included. */
  readonly total: number;
}

function toConversationNode(node: TreeNode<ConversationListItem>): ConversationTreeNode {
  return {
    item: node.item,
    ...(node.relation !== undefined ? { relation: node.relation } : {}),
    children: node.children.map(toConversationNode),
  };
}

/**
 * Rooms ride along as always-top-level rows; only thread items nest. A room
 * can never be a parent: no session's metadata names a room as its creator.
 */
export function nestConversationItems(
  groups: readonly SessionGroup<ConversationListItem>[],
  options: { readonly crossGroups: boolean; readonly topLevelIds?: ReadonlySet<string> },
): ConversationTreeGroup[] {
  return nestItems<ConversationListItem>(groups, (item) => item.kind === 'session' ? item.session : undefined, options).map((group) => ({
    key: group.key,
    label: group.label,
    nodes: group.nodes.map(toConversationNode),
    total: group.total,
  }));
}
