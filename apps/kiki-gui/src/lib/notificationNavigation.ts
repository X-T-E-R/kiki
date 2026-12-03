import type { NotificationNavigationIntent } from '../host/host';
import type { NavScopeIdentity } from './navHistory';
import type { ScopeDestination } from './navScope';
import { placeHrefForSpaceKey } from './placeRoutes';
import { isSpaceViewRoute } from './spaceViewState';
import { MAIN_SPACE_ID } from './spaces';

/** Strip everything except the navigation identity before crossing the native bridge. */
export function notificationScope(value: unknown): NavScopeIdentity | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const scope = value as Partial<NavScopeIdentity>;
  if (typeof scope.homeId !== 'string' || !scope.homeId || typeof scope.scopeId !== 'string' || !scope.scopeId) return undefined;
  return { homeId: scope.homeId, scopeId: scope.scopeId,
    serverHomeId: typeof scope.serverHomeId === 'string' ? scope.serverHomeId : undefined,
    connectionRef: typeof scope.connectionRef === 'string' ? scope.connectionRef : undefined };
}

export function notificationIntent(value: unknown): NotificationNavigationIntent | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const intent = value as Partial<NotificationNavigationIntent>;
  if (typeof intent.route !== 'string') return undefined;
  return { route: intent.route, homeId: typeof intent.homeId === 'string' ? intent.homeId : undefined,
    scope: notificationScope(intent.scope), navigationId: typeof intent.navigationId === 'string' ? intent.navigationId : undefined };
}

/**
 * Resolve a notification click or cold-start intent into its navigation scope and route.
 * Paired remote notifications without captured server identity always route in-SPA
 * (`/p/:connectionId/...`) on local control-plane windows (including desktop `windows`
 * mode, where remote windows stay anchored on the local home). Target-owned local
 * child-space notifications without captured identity route in-SPA (`/h/:homeId/...`)
 * on `main` outside desktop multi-window mode. Intents carrying a captured
 * `serverHomeId` or `connectionRef` stay on the guarded verification path.
 */
export function resolveNotificationNavigationTarget(input: {
  readonly active: NavScopeIdentity;
  readonly route: string;
  readonly homeId?: string;
  readonly scope?: NavScopeIdentity;
  readonly desktopWindowsMode: boolean;
}): ScopeDestination {
  const targetScope =
    input.scope ??
    (input.homeId === undefined ? input.active : { homeId: input.homeId, scopeId: 'local' });
  const hasCapturedIdentity =
    targetScope.serverHomeId !== undefined || targetScope.connectionRef !== undefined;
  if (!hasCapturedIdentity && isSpaceViewRoute(input.route)) {
    if (targetScope.scopeId.startsWith('remote:') && !input.active.scopeId.startsWith('remote:')) {
      return {
        scope: input.active,
        route: placeHrefForSpaceKey(targetScope.scopeId, input.route),
      };
    }
    if (
      !input.desktopWindowsMode &&
      input.active.homeId === MAIN_SPACE_ID &&
      input.active.scopeId === 'local' &&
      targetScope.homeId !== MAIN_SPACE_ID &&
      !targetScope.homeId.startsWith('remote:') &&
      (targetScope.scopeId === 'local' || targetScope.scopeId === `local:${targetScope.homeId}`)
    ) {
      return {
        scope: input.active,
        route: placeHrefForSpaceKey(targetScope.homeId, input.route),
      };
    }
  }
  return { scope: targetScope, route: input.route };
}
