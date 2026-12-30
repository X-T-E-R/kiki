import { randomUUID } from 'node:crypto';
import { LRUCache } from 'lru-cache';
import { Error2, ErrorCodes } from '#/errors';
import type { PluginUsageChange } from '#/app/pluginUsage/pluginUsage';

export interface PanelTarget {
  readonly pluginId: string;
  readonly panelId: string;
  readonly principal: string;
  readonly workspaceId?: string;
  readonly sessionId?: string;
}

export interface PanelInvocation {
  readonly sessionId?: string;
  readonly workspaceId?: string;
  readonly principal?: string;
  readonly panelInstanceId?: string;
  readonly signal?: AbortSignal;
}

interface Lease {
  readonly target: PanelTarget;
  readonly controller: AbortController;
  readonly signal: AbortSignal;
  readonly panelInstanceId?: string;
}

function verify(target: PanelTarget, expected?: PanelTarget): void {
  if (expected === undefined || target.pluginId !== expected.pluginId || target.panelId !== expected.panelId ||
      target.principal !== expected.principal || target.workspaceId !== expected.workspaceId || target.sessionId !== expected.sessionId) {
    throw new Error2(ErrorCodes.REQUEST_INVALID, 'Panel authorization is invalid or expired');
  }
}

export class PanelAccess {
  private readonly documents = new LRUCache<string, PanelTarget>({ max: 128, ttl: 10 * 60_000 });
  private readonly leases = new Map<string, Lease>();

  issue(target: PanelTarget): string {
    const ticket = randomUUID();
    this.documents.set(ticket, target);
    return ticket;
  }

  mount(target: PanelTarget, ticket: string, signal: AbortSignal) {
    verify(target, this.documents.get(ticket));
    return this.track(target, signal, randomUUID());
  }

  private track(target: PanelTarget, caller: AbortSignal, panelInstanceId?: string) {
    caller.throwIfAborted();
    const key = randomUUID();
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, caller]);
    const release = () => { this.leases.delete(key); };
    signal.addEventListener('abort', release, { once: true });
    this.leases.set(key, { target, controller, signal, panelInstanceId });
    return { key, signal, release };
  }

  acquire(target: PanelTarget, grant: string | undefined, caller: AbortSignal): PanelInvocation & { signal: AbortSignal; release?: () => void } {
    if (grant === undefined) {
      const lease = this.track(target, caller);
      return { ...target, signal: lease.signal, release: lease.release };
    }
    const lease = this.leases.get(grant);
    if (lease?.panelInstanceId === undefined) throw new Error2(ErrorCodes.REQUEST_INVALID, 'Panel mount is no longer active');
    verify(target, lease.target);
    lease.signal.throwIfAborted();
    return { ...lease.target, panelInstanceId: lease.panelInstanceId, signal: AbortSignal.any([lease.signal, caller]) };
  }

  revokeUsage(event: PluginUsageChange): void {
    this.revoke(target => target.pluginId === event.pluginId && target.workspaceId === event.workspaceId &&
      (event.sessionId === undefined || target.sessionId === event.sessionId), 'Panel usage changed');
  }

  revoke(matches: (target: PanelTarget) => boolean, reason: string): void {
    for (const [key, target] of this.documents) if (matches(target)) this.documents.delete(key);
    for (const lease of this.leases.values()) if (matches(lease.target)) lease.controller.abort(new Error(reason));
  }
}
