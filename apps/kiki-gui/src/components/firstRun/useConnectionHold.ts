import { useLayoutEffect } from 'react';

/** Keep a setup step mounted across catalog events only while that step owns the handoff. */
export function useConnectionHold(active: boolean, onHold?: (held: boolean) => void) {
  useLayoutEffect(() => {
    if (!active || !onHold) return;
    onHold(true);
    return () => { onHold(false); };
  }, [active, onHold]);
}
