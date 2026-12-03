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
 * Resolve a notification click into its navigation scope and route.
 * On `main` outside desktop multi-window mode, target-owned local child-space
 * and paired remote notifications without captured server identity route in-SPA
 * (`/h/:homeId/...`, `/p/:connectionId/...`) at click time instead of triggering
 * a full-window reload. Intents carrying a captured `serverHomeId` or
 * `connectionRef` stay on the guarded verification path.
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
  if (!input.desktopWindowsMode && !hasCapturedIdentity && isSpaceViewRoute(input.route)) {
    if (targetScope.scopeId.startsWith('remote:') && !input.active.scopeId.startsWith('remote:')) {
      return {
        scope: input.active,
        route: placeHrefForSpaceKey(targetScope.scopeId, input.route),
      };
    }
    if (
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
