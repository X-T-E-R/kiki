import { lazy, Suspense } from 'react';
import { useLocation } from 'react-router-dom';

import { EditableInputContextMenu } from './components/EditableInputContextMenu';
import { shouldUseMobileShell } from './mobile/mobileShellRoute';

const MobileAppShell = lazy(() => import('./mobile/MobileAppShell').then((mod) => ({ default: mod.MobileAppShell })));
const DesktopApp = lazy(() => import('./App').then((mod) => ({ default: mod.App })));

export async function preloadActiveShell(location: Pick<Location, 'pathname' | 'search'> = window.location) {
  return shouldUseMobileShell(location)
    ? { Mobile: (await import('./mobile/MobileAppShell')).MobileAppShell, Desktop: DesktopApp }
    : { Mobile: MobileAppShell, Desktop: (await import('./App')).App };
}

/** Mobile chat loads the shared Transcript and Composer without loading the desktop App. */
export function ShellEntry({ Mobile, Desktop }: Awaited<ReturnType<typeof preloadActiveShell>>) {
  const location = useLocation();
  const useMobile = shouldUseMobileShell(location);

  return (
    <>
      <Suspense fallback={<div className="min-h-dvh w-full bg-paper" aria-busy="true" />}>
        {useMobile ? <Mobile /> : <Desktop />}
      </Suspense>
      <EditableInputContextMenu />
    </>
  );
}
