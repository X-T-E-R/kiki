// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  emptySessionUsage,
  type MoveSessionRequest,
  type MoveSessionResponse,
  type Session,
  type WorkspaceCatalogEntry,
} from '@kiki/protocol';

import { I18nProvider } from '../i18n';
import { MoveSessionWorkspaceDialog } from './MoveSessionWorkspaceDialog';
import { SessionContextMenu } from './sessionContextMenu';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BASE_SESSION: Session = {
  id: 'sess-move-1',
  workspace_id: 'wd_alpha_111111111111',
  title: 'Cold session',
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
  metadata: { cwd: '/tmp/alpha' },
  agent_config: { model: 'm' },
  busy: false,
  archived: false,
  permission_rules: [],
  message_count: 0,
  last_seq: 0,
  usage: emptySessionUsage(),
};

const WORKSPACES: readonly WorkspaceCatalogEntry[] = [
  {
    id: 'wd_alpha_111111111111',
    name: 'Alpha',
    root: '/tmp/alpha',
    pinned: false,
    created_at: '2026-01-01T00:00:00.000Z',
    last_opened_at: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'wd_beta_222222222222',
    name: 'Beta',
    root: '/tmp/beta',
    pinned: false,
    created_at: '2026-01-01T00:00:00.000Z',
    last_opened_at: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'wd_gamma_333333333333',
    name: 'Gamma',
    root: '/tmp/gamma',
    pinned: false,
    created_at: '2026-01-01T00:00:00.000Z',
    last_opened_at: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'ssh:remote-box:/srv/app',
    name: 'Remote',
    root: '/srv/app',
    pinned: false,
    created_at: '2026-01-01T00:00:00.000Z',
    last_opened_at: '2026-01-01T00:00:00.000Z',
  },
];

let mount: HTMLDivElement;
let root: Root;

beforeEach(() => {
  mount = document.createElement('div');
  document.body.append(mount);
  root = createRoot(mount);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  mount.remove();
});

describe('MoveSessionWorkspaceDialog', () => {
  it('renders styled scrollable Dialog chrome, filters workspaces, shows multi-blocker dry-run output, and completes menu -> precheck -> confirm flow', async () => {
    const moveSession = vi.fn(async (sessionId: string, body: MoveSessionRequest): Promise<MoveSessionResponse> => {
      if (body.dry_run) {
        if (body.target_workspace_id === 'wd_beta_222222222222') {
          return {
            session_id: sessionId,
            moved: false,
            dry_run: true,
            eligible: false,
            source_workspace_id: BASE_SESSION.workspace_id,
            target_workspace_id: body.target_workspace_id,
            blockers: [
              { code: 'session_live', message: 'Unload or close the session before moving it to another workspace.' },
              { code: 'session_attached_cron', message: 'Session has 1 attached cron task(s). Remove them before moving.' },
            ],
          };
        }
        return {
          session_id: sessionId,
          moved: false,
          dry_run: true,
          eligible: true,
          source_workspace_id: BASE_SESSION.workspace_id,
          target_workspace_id: body.target_workspace_id,
          blockers: [],
        };
      }
      return {
        session_id: sessionId,
        moved: true,
        dry_run: false,
        eligible: true,
        source_workspace_id: BASE_SESSION.workspace_id,
        target_workspace_id: body.target_workspace_id,
        blockers: [],
        session: {
          ...BASE_SESSION,
          workspace_id: body.target_workspace_id ?? BASE_SESSION.workspace_id,
          metadata: { cwd: '/tmp/gamma' },
        },
      };
    });
    const onMoved = vi.fn();
    const onClose = vi.fn();

    function Harness() {
      const [menuOpen, setMenuOpen] = useState(true);
      const [dialogOpen, setDialogOpen] = useState(false);
      return (
        <I18nProvider>
          {menuOpen ? (
            <SessionContextMenu
              session={BASE_SESSION}
              title={BASE_SESSION.title}
              scopeId="local:main"
              activeSessionId={undefined}
              x={20}
              y={20}
              onClose={() => { setMenuOpen(false); }}
              onRename={() => {}}
              onTogglePin={() => {}}
              onToggleMute={() => {}}
              onTogglePrivate={() => {}}
              onCreateBranch={() => {}}
              onForkSession={() => {}}
              onAction={() => {}}
              onArchive={() => {}}
              onRestore={() => {}}
              threadCommsEnabled={false}
              onMoveWorkspace={() => {
                setMenuOpen(false);
                setDialogOpen(true);
              }}
            />
          ) : null}
          {dialogOpen ? (
            <MoveSessionWorkspaceDialog
              session={BASE_SESSION}
              client={{ moveSession }}
              workspaceOptions={WORKSPACES}
              onMoved={onMoved}
              onClose={() => {
                setDialogOpen(false);
                onClose();
              }}
            />
          ) : null}
        </I18nProvider>
      );
    }

    await act(async () => {
      root.render(<Harness />);
    });

    const menuButton = document.querySelector<HTMLButtonElement>('[data-menu-item="move-workspace"]');
    expect(menuButton).not.toBeNull();
    await act(async () => {
      menuButton!.click();
    });

    const dialogPanel = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialogPanel).not.toBeNull();
    expect(dialogPanel!.className).toContain('bg-panel');
    expect(dialogPanel!.className).toContain('border-hairline');
    expect(dialogPanel!.className).toContain('overflow-y-auto');
    expect(dialogPanel!.className).toContain('max-h-');

    const select = document.querySelector<HTMLSelectElement>('[data-move-workspace-select]')!;
    expect([...select.options].map((option) => option.value)).toEqual([
      'wd_beta_222222222222',
      'wd_gamma_333333333333',
    ]);

    expect(moveSession).toHaveBeenCalledWith('sess-move-1', {
      target_workspace_id: 'wd_beta_222222222222',
      dry_run: true,
    });
    expect(document.querySelector('[data-move-workspace-status="blocked"]')).not.toBeNull();
    expect(document.querySelector('[data-move-blocker-code="session_live"]')).not.toBeNull();
    expect(document.querySelector('[data-move-blocker-code="session_attached_cron"]')).not.toBeNull();
    const confirmButton = document.querySelector<HTMLButtonElement>('[data-move-workspace-confirm]')!;
    expect(confirmButton.disabled).toBe(true);

    await act(async () => {
      const valueSetter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
      valueSetter.call(select, 'wd_gamma_333333333333');
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });

    expect(moveSession).toHaveBeenCalledWith('sess-move-1', {
      target_workspace_id: 'wd_gamma_333333333333',
      dry_run: true,
    });
    expect(document.querySelector('[data-move-workspace-status="ready"]')).not.toBeNull();
    expect(confirmButton.disabled).toBe(false);

    await act(async () => {
      confirmButton.click();
    });

    expect(moveSession).toHaveBeenCalledWith('sess-move-1', {
      target_workspace_id: 'wd_gamma_333333333333',
      dry_run: false,
    });
    expect(onMoved).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
