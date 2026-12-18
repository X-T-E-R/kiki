import { createDecorator, type ServiceIdentifier } from '#/_base/di/instantiation';

export interface Workspace {
  readonly id: string;
  readonly root: string;
  readonly name: string;
  readonly createdAt: number;
  readonly lastOpenedAt: number;
  /** User-set "keep this at the top of the list" flag; lives with the data
   * directory so it survives restarts and is shared by every client. */
  readonly pinned: boolean;
}

export interface WorkspaceUpdate {
  readonly name?: string;
  readonly pinned?: boolean;
}

export interface IWorkspaceService {
  readonly _serviceBrand: undefined;

  list(): Promise<readonly Workspace[]>;
  get(id: string): Promise<Workspace | undefined>;
  /** Reads the registered catalog by id without legacy discovery or session-index preparation. */
  findRegisteredById(id: string): Promise<Workspace | undefined>;
  /** Reads the registered catalog by normalized root without legacy discovery or session-index preparation. */
  findRegisteredByRoot(root: string): Promise<Workspace | undefined>;
  /** Lists the registered catalog without legacy discovery or catalog mutation. */
  listRegistered?(): Promise<readonly Workspace[]>;
  isDeleted?(id: string, root?: string): Promise<boolean>;
  createOrTouch(root: string, name?: string): Promise<Workspace>;
  update(id: string, patch: WorkspaceUpdate): Promise<Workspace | undefined>;
  delete(id: string): Promise<void>;
}

export const IWorkspaceService: ServiceIdentifier<IWorkspaceService> =
  createDecorator<IWorkspaceService>('workspaceService');
