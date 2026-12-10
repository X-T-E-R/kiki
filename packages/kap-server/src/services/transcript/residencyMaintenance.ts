export const RESIDENCY_MAINTENANCE_MAX_CONCURRENT = 2;
export const RESIDENCY_MAINTENANCE_DEBOUNCE_MS = 25;

type ResidencyTask = (signal: AbortSignal) => Promise<void>;

interface ScheduledAgent {
  readonly key: string;
  task?: ResidencyTask;
  timer?: ReturnType<typeof setTimeout>;
  queued: boolean;
  active?: AbortController;
}

export class ResidencyMaintenanceScheduler {
  private readonly agents = new Map<string, ScheduledAgent>();
  private readonly queue: ScheduledAgent[] = [];
  private activeCount = 0;

  constructor(
    private readonly maxConcurrent = RESIDENCY_MAINTENANCE_MAX_CONCURRENT,
    private readonly debounceMs = RESIDENCY_MAINTENANCE_DEBOUNCE_MS,
  ) {}

  schedule(key: string, task: ResidencyTask): void {
    let entry = this.agents.get(key);
    if (entry === undefined) {
      entry = {
        key,
        queued: false,
      };
      this.agents.set(key, entry);
    }
    entry.task = task;
    if (entry.active !== undefined || entry.queued || entry.timer !== undefined) return;
    const owned = entry;
    owned.timer = setTimeout(() => {
      owned.timer = undefined;
      if (this.agents.get(key) !== owned) return;
      owned.queued = true;
      this.queue.push(owned);
      this.pump();
    }, this.debounceMs);
    owned.timer.unref();
  }

  cancel(key: string, reason: Error): void {
    const entry = this.agents.get(key);
    if (entry === undefined) return;
    this.agents.delete(key);
    entry.task = undefined;
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    if (entry.queued) {
      entry.queued = false;
      const index = this.queue.indexOf(entry);
      if (index >= 0) this.queue.splice(index, 1);
    }
    entry.active?.abort(reason);
  }

  cancelPrefix(prefix: string, reason: Error): void {
    for (const key of this.agents.keys()) {
      if (key.startsWith(prefix)) this.cancel(key, reason);
    }
  }

  dispose(): void {
    const reason = new DOMException('Transcript service is disposing', 'AbortError');
    for (const key of this.agents.keys()) this.cancel(key, reason);
  }

  private pump(): void {
    while (this.activeCount < this.maxConcurrent && this.queue.length > 0) {
      const entry = this.queue.shift()!;
      entry.queued = false;
      if (this.agents.get(entry.key) !== entry || entry.task === undefined) continue;
      const task = entry.task;
      entry.task = undefined;
      const controller = new AbortController();
      entry.active = controller;
      this.activeCount += 1;
      void Promise.resolve()
        .then(() => task(controller.signal))
        .finally(() => {
          this.activeCount -= 1;
          entry.active = undefined;
          if (this.agents.get(entry.key) === entry) {
            if (entry.task === undefined) this.agents.delete(entry.key);
            else this.schedule(entry.key, entry.task);
          }
          this.pump();
        });
    }
  }
}
