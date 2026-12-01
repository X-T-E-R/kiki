/**
 * Which kind of pointer the person is using right now, written to
 * `<html data-input="touch|mouse">`. Both the `touch-input:` and the
 * `pointer-coarse:` CSS variants read this attribute (see index.css).
 *
 * Media queries (`hover`, `pointer`) describe the device, not the hand on it:
 * a touchscreen laptop reports `pointer: coarse` and `hover: none` for its
 * mouse, so touch-sized controls and hidden hover affordances showed up under
 * a mouse. The last pointer event is what actually tells touch from mouse.
 *
 * Before any pointer event the device is the only evidence. A device whose
 * every pointer is coarse (a phone, a tablet without a trackpad) starts as
 * touch, so its first tap already lands on touch-sized targets; anything with
 * a fine pointer available (mouse, trackpad, touchpad) starts as mouse.
 */
export function initialInputModality(view: Pick<Window, 'matchMedia'> | undefined = globalThis.window): 'touch' | 'mouse' {
  if (view === undefined || typeof view.matchMedia !== 'function') return 'mouse';
  const coarseOnly = view.matchMedia('(pointer: coarse)').matches && !view.matchMedia('(any-pointer: fine)').matches;
  return coarseOnly ? 'touch' : 'mouse';
}

export function installInputModality(target: Document = document): () => void {
  const root = target.documentElement;
  root.dataset['input'] = initialInputModality(target.defaultView ?? undefined);
  const update = (event: PointerEvent) => {
    const next = event.pointerType === 'touch' ? 'touch' : 'mouse';
    if (root.dataset['input'] !== next) root.dataset['input'] = next;
  };
  target.addEventListener('pointerdown', update, { capture: true, passive: true });
  target.addEventListener('pointermove', update, { capture: true, passive: true });
  return () => {
    target.removeEventListener('pointerdown', update, { capture: true });
    target.removeEventListener('pointermove', update, { capture: true });
  };
}
