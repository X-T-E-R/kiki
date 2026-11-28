/**
 * ConversationShell — the resident conversation skeleton for /new and /s/:id/*.
 *
 * One layout route owns the composer mount: child routes (the /new hero, the
 * live session view) never render <Composer/> themselves. They publish a
 * memoized seat object ({ phase, composer }) through `useRegisterSeat`, and
 * the shell renders that element at its own stable tree position — the
 * textarea DOM node survives the /new → /s/:id send transition (focus kept),
 * which a per-route composer cannot do.
 *
 * Route chrome that must sit outside the centered column (top header, right
 * rail, below-seat terminal panel, dock cards above the card, hero extras
 * below it) portals into shell-owned slot elements from `useConversationSlots`.
 * Portals re-render with their child owner, so only the seat itself needs the
 * memo discipline (a fresh seat object every render would re-publish forever).
 *
 * Phases (data-phase on the root, see index.css):
 *   hero     — /new: composer flex-centered in the column with the hero chrome
 *   settling — /s/:id still loading with no first-prompt hand-off: the seat
 *              stays mounted but invisible, so no wrong layout flashes before
 *              the transcript lands (dsh's rule)
 *   active   — composer docked at the bottom under a fixed 36px fade mask
 *
 * An empty-but-loaded session is NOT a hero: it keeps the long-standing
 * in-transcript wordmark empty state with the composer docked (active).
 *
 * Donor: deepseek-harness ui-conversation ConversationRoot — same single-tree
 * phase model, flex centering (never transform: a transformed ancestor would
 * become the containing block for position:fixed pickers), px-stop gradient
 * mask, and the shared width-axis custom property.
 */

import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type ReactNode,
} from 'react';
import { Outlet, useMatch } from 'react-router-dom';

const MemoOutlet = memo(Outlet);

import { lazyComponent } from '../lib/lazyComponent';
import * as connectionState from '../state/connection';
import {
  promoteResidentPluginEntry,
  removeResidentPluginEntries,
  type PluginTab,
  type ResidentPluginEntry,
} from '../state/previewWorkspace';
import type { ShellPreviewHostPayload } from './MediaPreviewOverlays';
import { SeatFileDropContext, type SeatFileDrop } from './seatFileDrop';
import { ToastAnchor } from './Toasts';

const LazyShellPreviewWorkspaceHost = lazyComponent(() =>
  import('./MediaPreviewOverlays').then((m) => m.ShellPreviewWorkspaceHost),
);

if (import.meta.env.MODE === 'test') {
  await LazyShellPreviewWorkspaceHost.preload();
}

export type ConversationPhase = 'hero' | 'settling' | 'active';

/**
 * What a child route publishes into the shell. `composer` is a fully composed
 * <Composer/> element (or null where no composer belongs); `phase` drives the
 * shell's geometry. Publish a MEMOIZED
 * object — the registration effect keys on identity.
 */
export interface ConversationSeat {
  readonly phase: ConversationPhase;
  readonly composer: ReactNode;
}

export interface ConversationPreviewPresentation {
  readonly open: boolean;
  readonly maximized: boolean;
}

export const DEFAULT_PREVIEW_PRESENTATION: ConversationPreviewPresentation = {
  open: false,
  maximized: false,
};

/** Shell-owned portal targets, one per chrome region outside the column flow. */
export interface ConversationShellSlots {
  readonly header: HTMLElement | null;
  readonly dock: HTMLElement | null;
  readonly heroFooter: HTMLElement | null;
  readonly rail: HTMLElement | null;
  readonly footer: HTMLElement | null;
  /** Preview workspace dock — between the conversation column and the rail. */
  readonly preview: HTMLElement | null;
}

interface ConversationShellContextValue {
  readonly slots: ConversationShellSlots;
  readonly previewPresentation?: ConversationPreviewPresentation;
  readonly registerPreview?: (owner: object, presentation: ConversationPreviewPresentation) => void;
  readonly unregisterPreview?: (owner: object) => void;
  readonly residentPluginCount?: number;
  readonly registerPreviewHost?: (owner: object, payload: ShellPreviewHostPayload | null) => void;
  readonly unregisterPreviewHost?: (owner: object) => void;
  readonly promoteResidentPluginTab?: (client: unknown, tab: PluginTab) => void;
  readonly removeResidentPluginTabs?: (keys: ReadonlySet<string>) => void;
  readonly registerSeat: (seat: ConversationSeat) => void;
  readonly unregisterSeat: (seat: ConversationSeat) => void;
}

const ConversationShellContext = createContext<ConversationShellContextValue | null>(null);
export const ConversationSeatHeightContext = createContext<number>(0);

/** Measured pixel height of the bottom-docked composer seat (0 in hero / outside shell). */
export function useConversationSeatHeight(): number {
  return useContext(ConversationSeatHeightContext);
}

/** Slot set with no targets — workspace chrome simply stays unportaled. */
export const EMPTY_SLOTS: ConversationShellSlots = {
  header: null,
  dock: null,
  heroFooter: null,
  rail: null,
  footer: null,
  preview: null,
};

/**
 * Resolve the phase before any seat is registered (first paint, or the commit
 * gap between an unmounting route and the mounting one): /new can only be the
 * hero; an in-flight /new -> /s/:id handoff or same-session subroute switch
 * stays active without a 1-frame settling flash; an unseated cold session route
 * starts settling so the docked bar never flashes over an unloaded transcript.
 */
export function resolveFallbackPhase(isNewRoute: boolean, keepActive = false): ConversationPhase {
  if (isNewRoute) return 'hero';
  return keepActive ? 'active' : 'settling';
}

function hasFiles(event: DragEvent): boolean {
  return [...event.dataTransfer.types].includes('Files');
}

/** Slot portal targets + seat registration. Only usable under ConversationShell. */
export function useConversationShell(): ConversationShellContextValue {
  const context = useContext(ConversationShellContext);
  if (context === null) {
    throw new Error('useConversationShell must be used under <ConversationShell>');
  }
  return context;
}

/**
 * Null-safe variant for components that also render outside the shell (unit
 * tests mount MediaPreviewProvider bare; the preview workspace then falls
 * back to its fixed-overlay form instead of portaling into the slot).
 */
export function useOptionalConversationShell(): ConversationShellContextValue | null {
  return useContext(ConversationShellContext);
}

/**
 * Publish the route's seat into the shell until unmount. The effect keys on
 * the seat's identity, so the seat object MUST be memoized — otherwise every
 * render re-publishes and the shell re-renders the outlet in a loop.
 *
 * This is a LAYOUT effect, deliberately: the composer is a controlled input
 * rendered by the shell from published state. If registration were passive,
 * a keystroke could be processed while the shell still holds the previous
 * seat — React would then restore the stale `value` over the character the
 * browser just inserted, and the onChange read would lose it (observed as
 * dropped characters in the attachments/slash-commands proofs). Layout
 * effects + their setState flush synchronously before paint, so the shell
 * always commits the current seat before the next input event.
 */
export function useRegisterSeat(seat: ConversationSeat): void {
  const { registerSeat, unregisterSeat } = useConversationShell();
  const latestSeatRef = useRef(seat);
  latestSeatRef.current = seat;
  useLayoutEffect(
    () => {
      registerSeat(seat);
    },
    [registerSeat, seat],
  );
  useLayoutEffect(
    () => () => { unregisterSeat(latestSeatRef.current); },
    [unregisterSeat],
  );
}

/**
 * Warm backdrop ellipse behind the hero composer card (dsh's HeroGlow
 * mechanism): one SVG gaussian-blurred ellipse in the kiki accent at a low
 * alpha, centered on the card by the owner's CSS. Pure decoration.
 */
function HeroGlow({ className }: { className?: string }) {
  // Stable filter id so multiple hero mounts do not collide in the DOM.
  const glowFilterId = `kiki-hero-glow-${useId().replace(/:/g, '')}`;
  return (
    <svg className={className} viewBox="0 0 1051 468" fill="none" aria-hidden="true">
      <defs>
        <filter
          id={glowFilterId}
          x="0"
          y="0"
          width="1051"
          height="468"
          filterUnits="userSpaceOnUse"
          colorInterpolationFilters="sRGB"
        >
          <feFlood floodOpacity="0" result="BackgroundImageFix" />
          <feBlend mode="normal" in="SourceGraphic" in2="BackgroundImageFix" result="shape" />
          <feGaussianBlur stdDeviation="50" result="effect1_foregroundBlur" />
        </filter>
      </defs>
      <g filter={`url(#${glowFilterId})`}>
        <ellipse
          cx="525.5" cy="234" rx="425.5" ry="134"
          fill="var(--color-accent)" fillOpacity="0.08"
        />
        <ellipse
          cx="525.5" cy="254" rx="300" ry="90"
          fill="var(--color-amber-rule)" fillOpacity="0.07"
        />
      </g>
    </svg>
  );
}

function useSlotRef(): [HTMLElement | null, (node: HTMLElement | null) => void] {
  const [element, setElement] = useState<HTMLElement | null>(null);
  // Callback refs: identity must be stable so React does not detach/attach on
  // every render (which would churn every portal targeting the slot).
  const ref = useCallback((node: HTMLElement | null) => { setElement(node); }, []);
  return [element, ref];
}

export function ConversationShell() {
  const [seat, setSeat] = useState<ConversationSeat | null>(null);
  // Mirror for the unregister guard: a late cleanup must not clear a newer
  // route's seat (effect destroy/setup order across routes is guaranteed, but
  // the guard makes the invariant explicit instead of implied).
  const seatRef = useRef<ConversationSeat | null>(null);
  const registerSeat = useCallback((next: ConversationSeat) => {
    seatRef.current = next;
    setSeat(next);
  }, []);
  const unregisterSeat = useCallback((departed: ConversationSeat) => {
    if (seatRef.current !== departed) return;
    seatRef.current = null;
    setSeat(null);
  }, []);

  const [header, headerRef] = useSlotRef();
  const [dock, dockRef] = useSlotRef();
  const [heroFooter, heroFooterRef] = useSlotRef();
  const [rail, railRef] = useSlotRef();
  const [footer, footerRef] = useSlotRef();
  const [preview, previewRef] = useSlotRef();
  const [column, columnRef] = useSlotRef();

  const connection =
    'useOptionalConnection' in connectionState && typeof connectionState.useOptionalConnection === 'function'
      ? connectionState.useOptionalConnection()
      : null;
  const connectionClient = connection?.client;

  const [previewPresentation, setPreviewPresentation] = useState<ConversationPreviewPresentation>(
    DEFAULT_PREVIEW_PRESENTATION,
  );
  const previewOwnerRef = useRef<object | null>(null);
  const registerPreview = useCallback(
    (owner: object, next: ConversationPreviewPresentation) => {
      previewOwnerRef.current = owner;
      setPreviewPresentation((current) =>
        current.open === next.open && current.maximized === next.maximized ? current : next,
      );
    },
    [],
  );
  const unregisterPreview = useCallback((owner: object) => {
    if (previewOwnerRef.current !== owner) return;
    previewOwnerRef.current = null;
    setPreviewPresentation((current) =>
      !current.open && !current.maximized ? current : DEFAULT_PREVIEW_PRESENTATION,
    );
  }, []);

  const [previewHost, setPreviewHost] = useState<{
    readonly owner: object;
    readonly payload: ShellPreviewHostPayload;
  } | null>(null);
  const previewHostOwnerRef = useRef<object | null>(null);
  const registerPreviewHost = useCallback((owner: object, payload: ShellPreviewHostPayload | null) => {
    previewHostOwnerRef.current = owner;
    setPreviewHost((current) => {
      if (payload === null) return current?.owner === owner ? null : current;
      if (current !== null && current.owner === owner && current.payload === payload) return current;
      return { owner, payload };
    });
  }, []);
  const unregisterPreviewHost = useCallback((owner: object) => {
    if (previewHostOwnerRef.current !== owner) return;
    previewHostOwnerRef.current = null;
    setPreviewHost((current) => (current?.owner === owner ? null : current));
  }, []);

  const residentSeqRef = useRef(0);
  const [residentState, setResidentState] = useState<{
    readonly client: unknown;
    readonly entries: readonly ResidentPluginEntry[];
  }>(() => ({ client: connectionClient, entries: [] }));
  useEffect(() => {
    setResidentState((current) =>
      current.client === connectionClient ? current : { client: connectionClient, entries: [] },
    );
  }, [connectionClient]);
  const activeResidentEntries = useMemo(
    () => (residentState.client === connectionClient ? residentState.entries : []),
    [residentState, connectionClient],
  );
  const residentPluginTabs = useMemo<readonly PluginTab[]>(
    () => activeResidentEntries.map((entry) => entry.tab),
    [activeResidentEntries],
  );
  const promoteResidentPluginTab = useCallback((client: unknown, tab: PluginTab) => {
    const seq = ++residentSeqRef.current;
    setResidentState((current) => {
      const base = current.client === client ? current.entries : [];
      const nextEntries = promoteResidentPluginEntry(base, tab, seq);
      if (current.client === client && nextEntries === current.entries) return current;
      return { client, entries: nextEntries };
    });
  }, []);
  const removeResidentPluginTabs = useCallback((keys: ReadonlySet<string>) => {
    if (keys.size === 0) return;
    setResidentState((current) => {
      const nextEntries = removeResidentPluginEntries(current.entries, keys);
      return nextEntries === current.entries ? current : { client: current.client, entries: nextEntries };
    });
  }, []);

  const dropRef = useRef<((files: readonly File[]) => void) | null>(null);
  const registerDrop = useCallback((drop: (files: readonly File[]) => void) => {
    dropRef.current = drop;
    return () => { if (dropRef.current === drop) dropRef.current = null; };
  }, []);
  // dragenter / dragleave fire at every child boundary, so a depth count, not
  // a boolean, says whether the drag is still over the column.
  const dragDepthRef = useRef(0);
  const [fileDragActive, setFileDragActive] = useState(false);
  const seatFileDrop = useMemo<SeatFileDrop>(
    () => ({ dragActive: fileDragActive, column, registerDrop }),
    [fileDragActive, column, registerDrop],
  );

  const residentPluginCount = residentPluginTabs.length;
  const contextValue = useMemo<ConversationShellContextValue>(
    () => ({
      slots: { header, dock, heroFooter, rail, footer, preview },
      previewPresentation,
      registerPreview,
      unregisterPreview,
      residentPluginCount,
      registerPreviewHost,
      unregisterPreviewHost,
      promoteResidentPluginTab,
      removeResidentPluginTabs,
      registerSeat,
      unregisterSeat,
    }),
    [
      header,
      dock,
      heroFooter,
      rail,
      footer,
      preview,
      previewPresentation,
      registerPreview,
      unregisterPreview,
      residentPluginCount,
      registerPreviewHost,
      unregisterPreviewHost,
      promoteResidentPluginTab,
      removeResidentPluginTabs,
      registerSeat,
      unregisterSeat,
    ],
  );

  const isLocalNewRoute = useMatch('/new') !== null;
  const isRemotePlaceNewRoute = useMatch('/p/:connectionId/new') !== null;
  const isHomePlaceNewRoute = useMatch('/h/:homeId/new') !== null;
  const isNewRoute = isLocalNewRoute || isRemotePlaceNewRoute || isHomePlaceNewRoute;
  const sessionSubrouteMatch = useMatch('/s/:id/*');
  const sessionDirectMatch = useMatch('/s/:id');
  const placeSessionSubrouteMatch = useMatch('/p/:connectionId/s/:id/*');
  const placeSessionDirectMatch = useMatch('/p/:connectionId/s/:id');
  const homePlaceSessionSubrouteMatch = useMatch('/h/:homeId/s/:id/*');
  const homePlaceSessionDirectMatch = useMatch('/h/:homeId/s/:id');
  const routeSessionId =
    placeSessionSubrouteMatch?.params.id
    ?? placeSessionDirectMatch?.params.id
    ?? homePlaceSessionSubrouteMatch?.params.id
    ?? homePlaceSessionDirectMatch?.params.id
    ?? sessionSubrouteMatch?.params.id
    ?? sessionDirectMatch?.params.id;
  const prevPhaseRef = useRef<ConversationPhase | null>(null);
  const prevSessionIdRef = useRef<string | undefined>(undefined);
  const keepActiveAcrossTransition =
    !isNewRoute
    && routeSessionId !== undefined
    && (
      prevPhaseRef.current === 'hero'
      || (prevPhaseRef.current === 'active' && prevSessionIdRef.current === routeSessionId)
    );
  const phase = seat?.phase ?? resolveFallbackPhase(isNewRoute, keepActiveAcrossTransition);
  prevPhaseRef.current = phase;
  prevSessionIdRef.current = routeSessionId;
  const centerCovered = previewPresentation.maximized && preview !== null;

  const middleRef = useRef<HTMLDivElement>(null);
  const seatElementRef = useRef<HTMLDivElement>(null);
  const [seatHeight, setSeatHeight] = useState(0);

  useLayoutEffect(() => {
    const middle = middleRef.current;
    const seatEl = seatElementRef.current;
    if (phase === 'hero' || seatEl === null) {
      middle?.style.removeProperty('--kiki-seat-height');
      setSeatHeight(0);
      return;
    }
    const sync = () => {
      const next = Math.ceil(seatEl.getBoundingClientRect().height);
      if (next > 0) {
        middle?.style.setProperty('--kiki-seat-height', `${next}px`);
      } else {
        middle?.style.removeProperty('--kiki-seat-height');
      }
      setSeatHeight((prev) => (prev === next ? prev : next));
    };
    sync();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(sync);
    observer.observe(seatEl);
    return () => { observer.disconnect(); };
  }, [phase]);

  return (
    <ConversationShellContext.Provider value={contextValue}>
      <ConversationSeatHeightContext.Provider value={seatHeight}>
      <div
        className="conversation-shell"
        data-phase={phase}
        // Nothing outside the column takes a file: refuse it there, so a
        // release over the rail or the preview cannot open the file in place
        // of the app. Anything that does take one claimed the event first.
        onDragOver={(event) => {
          if (!hasFiles(event) || event.defaultPrevented) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = 'none';
        }}
        onDrop={(event) => {
          if (hasFiles(event)) event.preventDefault();
        }}
      >
        <div className="conversation-row">
          <div
            ref={columnRef}
            className="conversation-center"
            inert={centerCovered || undefined}
            data-center-covered={centerCovered ? '' : undefined}
            // Taken only while a seated composer is there to receive it (a
            // subagent page seats none); otherwise the shell root refuses it.
            onDragEnter={(event) => {
              if (!hasFiles(event) || dropRef.current === null) return;
              event.preventDefault();
              dragDepthRef.current += 1;
              setFileDragActive(true);
            }}
            onDragOver={(event) => {
              if (hasFiles(event) && dropRef.current !== null) event.preventDefault();
            }}
            onDragLeave={(event) => {
              if (!hasFiles(event)) return;
              dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
              if (dragDepthRef.current === 0) setFileDragActive(false);
            }}
            onDrop={(event) => {
              if (!hasFiles(event)) return;
              dragDepthRef.current = 0;
              setFileDragActive(false);
              // The card itself, or another editor in the column (an inline
              // message edit), already took it.
              if (event.defaultPrevented) return;
              event.preventDefault();
              const files = [...event.dataTransfer.files];
              if (files.length > 0) dropRef.current?.(files);
            }}
          >
            <div ref={headerRef} className="conversation-header-slot" />
            <div ref={middleRef} className="conversation-middle">
              {/* <main>: the route's primary content landmark (the burst
                  proof's mutation observer also binds here). */}
              <main className="conversation-body">
                <MemoOutlet />
              </main>
              <div ref={seatElementRef} className="conversation-seat" data-composer-seat="">
                {phase === 'hero' ? <HeroGlow className="hero-glow" /> : null}
                <div ref={dockRef} className="conversation-dock-slot" />
                <SeatFileDropContext.Provider value={seatFileDrop}>
                  {seat?.composer ?? null}
                </SeatFileDropContext.Provider>
                <div ref={heroFooterRef} className="conversation-herofooter-slot" />
                {/* Docked: toasts rise from just above the card, inside this
                    column, so they cover neither the rail nor the tray. When
                    maximized preview covers this column, unregister the anchor
                    so toasts rise at viewport level above the preview. */}
                {phase === 'hero' || centerCovered ? null : <ToastAnchor className="toast-anchor" />}
              </div>
            </div>
            <div ref={footerRef} className="conversation-footer-slot" />
            {/* Hero: the card floats mid-column, so the column's own corner. */}
            {phase === 'hero' && !centerCovered ? <ToastAnchor className="toast-anchor" /> : null}
          </div>
          <div ref={previewRef} className="conversation-preview-slot">
            {(previewHost !== null && previewHost.payload.surface.tabsState.tabs.length > 0) ||
            residentPluginTabs.length > 0 ? (
              <LazyShellPreviewWorkspaceHost
                host={previewHost?.payload ?? null}
                residentPluginTabs={residentPluginTabs}
                fallbackSessionId={routeSessionId}
              />
            ) : null}
          </div>
          <div ref={railRef} className="conversation-rail-slot" />
        </div>
      </div>
      </ConversationSeatHeightContext.Provider>
    </ConversationShellContext.Provider>
  );
}
