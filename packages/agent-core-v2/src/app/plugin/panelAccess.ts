import { randomUUID } from 'node:crypto';
import { LRUCache } from 'lru-cache';
import { Error2, ErrorCodes } from '#/errors';
import type { IPluginUsageService, PluginUsageChange } from '#/app/pluginUsage/pluginUsage';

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
  pendingUsage?: Promise<void>;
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

export interface PanelAccessOptions {
  readonly maxTickets?: number;
  readonly ticketTtlMs?: number;
  readonly pendingChange?: (pluginId: string) => Promise<void> | undefined;
}

export class PanelAccess {
  private readonly documents: LRUCache<string, PanelTarget>;
  private readonly leases = new Map<string, Lease>();

  constructor(private readonly options: PanelAccessOptions = {}) {
    this.documents = new LRUCache({ max: options.maxTickets ?? 128, ttl: options.ticketTtlMs ?? 10 * 60_000 });
  }

  pendingChange(pluginId: string): Promise<void> | undefined {
    return this.options.pendingChange?.(pluginId.toLowerCase());
  }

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
    const lease: Lease = { target, controller, signal, panelInstanceId };
    this.leases.set(key, lease);
    return { key, signal, release, pendingUsage: () => lease.pendingUsage };
  }

  acquire(target: PanelTarget, grant: string | undefined, caller: AbortSignal): PanelInvocation & {
    signal: AbortSignal; release?: () => void; pendingUsage: () => Promise<void> | undefined;
  } {
    if (grant === undefined) {
      const lease = this.track(target, caller);
      return { ...target, signal: lease.signal, release: lease.release, pendingUsage: lease.pendingUsage };
    }
    const lease = this.leases.get(grant);
    if (lease?.panelInstanceId === undefined) throw new Error2(ErrorCodes.REQUEST_INVALID, 'Panel mount is no longer active');
    verify(target, lease.target);
    lease.signal.throwIfAborted();
    return { ...lease.target, panelInstanceId: lease.panelInstanceId, signal: AbortSignal.any([lease.signal, caller]),
      pendingUsage: () => lease.pendingUsage };
  }

  async revokeUsage(event: PluginUsageChange, usage: IPluginUsageService): Promise<void> {
    const checks = new Map<string | undefined, Promise<boolean>>();
    const check = (target: PanelTarget) => {
      if (target.pluginId !== event.pluginId || target.workspaceId !== event.workspaceId ||
          (event.sessionId !== undefined && target.sessionId !== event.sessionId)) return undefined;
      let allowed = checks.get(target.sessionId);
      if (!allowed) {
        allowed = usage.allows(target.workspaceId, target.pluginId, target.sessionId);
        checks.set(target.sessionId, allowed);
      }
      return allowed;
    };
    const work: Promise<void>[] = [];
    for (const lease of this.leases.values()) {
      const allowed = check(lease.target);
      if (!allowed) continue;
      const recheck = allowed.then(ok => {
        if (!ok) lease.controller.abort(new Error('Panel usage changed'));
      });
      const pending = Promise.all([lease.pendingUsage, recheck]).then(() => {}).finally(() => {
        if (lease.pendingUsage === pending) lease.pendingUsage = undefined;
      });
      lease.pendingUsage = pending;
      work.push(pending);
    }
    for (const [ticket, target] of this.documents) {
      const allowed = check(target);
      if (allowed) work.push(allowed.then(ok => { if (!ok) this.documents.delete(ticket); }));
    }
    await Promise.all(work);
  }

  revoke(matches: (target: PanelTarget) => boolean, reason: string): void {
    for (const [key, target] of this.documents) if (matches(target)) this.documents.delete(key);
    for (const lease of this.leases.values()) if (matches(lease.target)) lease.controller.abort(new Error(reason));
  }
}
