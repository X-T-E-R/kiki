import { Navigate, useLocation } from 'react-router-dom';
import { parseConversationLink } from '@kiki/session-core/sessions';
import { parsePlaceRoute, placeNewPath, stripPlacePrefix } from './placeRoutes';

export function RoomLinkRedirect() {
  const location = useLocation();
  const placeTarget = parsePlaceRoute(location.pathname);
  const normalizedPath = stripPlacePrefix(location.pathname);
  const link = parseConversationLink(`${normalizedPath}${location.search}${location.hash}`);
  const target = link?.kind === 'room'
    ? `${placeTarget?.prefix ?? ''}${link.href}`
    : placeNewPath(placeTarget?.scope);
  return <Navigate to={target} replace />;
}
