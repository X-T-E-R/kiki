import type { ManagedProcessDefinition, ManagedProcessRequest, ManagedProcessStatus } from '@kiki/protocol';
import pLimit from 'p-limit';
import type { IHostProcess, IHostProcessService } from '#/os/interface/hostProcess';

export class ManagedProcesses {
  private readonly owned = new Map<string, IHostProcess>();
  private readonly serial = pLimit(1);

  constructor(private readonly processes: IHostProcessService, private readonly onError: (error: unknown) => void) {}

  run(definition: ManagedProcessDefinition, operation: ManagedProcessRequest['operation']): Promise<ManagedProcessStatus> {
    return this.serial(async (): Promise<ManagedProcessStatus> => {
      const { id } = definition;
      const current = this.owned.get(id);
      if (current && (operation === 'stop' || current.exitCode !== null)) await this.stop(id, current);
      const live = this.owned.get(id);
      if (live) return { running: true, pid: live.pid };
      if (operation !== 'start') return { running: false };
      const child = await this.processes.spawn(definition.command, definition.args, {
        shell: false, windowsHide: true, detached: process.platform !== 'win32',
        ownedProcessTree: true, ownedProcessLifetime: process.platform === 'win32' ? 'owner' : 'process',
      });
      this.owned.set(id, child);
      child.stdout.resume();
      child.stderr.resume();
      const release = () => this.serial(() => this.stop(id, child));
      void child.wait().then(release, release).catch(this.onError);
      return { running: true, pid: child.pid };
    });
  }

  stopAll(): Promise<void> {
    return this.serial(async () => {
      const results = await Promise.allSettled([...this.owned].map(([id, child]) => this.stop(id, child)));
      const failures = results.filter((result) => result.status === 'rejected');
      if (failures.length > 0) throw new AggregateError(failures.map((failure) => failure.reason), 'Managed process cleanup failed');
    });
  }

  private async stop(id: string, child: IHostProcess): Promise<void> {
    if (this.owned.get(id) !== child) return;
    await child.kill('SIGKILL');
    await child.wait();
    await child.dispose();
    this.owned.delete(id);
  }
}
