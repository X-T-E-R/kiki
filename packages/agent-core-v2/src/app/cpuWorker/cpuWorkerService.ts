import { createDecorator, type ServiceIdentifier } from '#/_base/di/instantiation';
import { Disposable } from '#/_base/di/lifecycle';
import { registerScopedService, ScopeActivation } from '#/_base/di/scope';
import { isSharedPointerCage, SHARED_POINTER_CAGE_WORKER_IDLE_MS } from '#/_base/node/resourceDefaults';
import { IConfigService } from '#/app/config/config';
import { LifecycleScope } from '#/app/scopes';
import { CPU_WORKERS_SECTION, CpuWorkersConfigSchema } from './configSection';
import type { CpuOperationStats, CpuWorkerPool, CpuRequestOptions } from './host';
import { createCpuPool, registerCpuPool } from './runtime';

export interface ICpuWorkerService {
  readonly _serviceBrand: undefined;
  request<T>(operation: unknown, options?: CpuRequestOptions): Promise<T>;
  operationStats?(): readonly CpuOperationStats[];
}
export const ICpuWorkerService: ServiceIdentifier<ICpuWorkerService> = createDecorator<ICpuWorkerService>('cpuWorkerService');

export class CpuWorkerService extends Disposable implements ICpuWorkerService {
  declare readonly _serviceBrand: undefined;
  private readonly pool: CpuWorkerPool;

  constructor(@IConfigService config: IConfigService) {
    super();
    const parsed = CpuWorkersConfigSchema.parse(config.get(CPU_WORKERS_SECTION) ?? {});
    const isProductionRuntime = process.env['VITEST'] === undefined;
    const sharedCage = isSharedPointerCage();
    this.pool = createCpuPool(
      isProductionRuntime
        ? { ...parsed, warmWorkers: sharedCage ? 0 : 2, idleTimeoutMs: sharedCage ? SHARED_POINTER_CAGE_WORKER_IDLE_MS : undefined }
        : parsed,
    );
    this._register(registerCpuPool(this.pool));
    if (isProductionRuntime && !sharedCage) {
      this.pool.warm();
    }
  }

  request<T>(operation: unknown, options?: CpuRequestOptions): Promise<T> {
    return this.pool.request<T>(operation, options);
  }

  operationStats(): readonly CpuOperationStats[] {
    return this.pool.operationStats();
  }
}
registerScopedService(LifecycleScope.App, ICpuWorkerService, CpuWorkerService, ScopeActivation.OnScopeCreated, 'runtime');
