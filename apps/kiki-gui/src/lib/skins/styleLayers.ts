export const STYLE_LAYERS = ['builtin', 'theme', 'plugin', 'tweaks', 'user-css'] as const;

export type StyleLayer = (typeof STYLE_LAYERS)[number];

const LAYER_ATTR = 'data-kiki-style-layer';
let skinRevCounter = 0;

function bumpSkinRevision(doc: Document): void {
  skinRevCounter += 1;
  doc.documentElement.dataset['skinRev'] = String(skinRevCounter);
}

function findLayerElement(doc: Document, layer: StyleLayer): HTMLStyleElement | null {
  return doc.head.querySelector<HTMLStyleElement>(`style[${LAYER_ATTR}="${layer}"]`);
}

function ensureAllLayerElements(doc: Document): Readonly<Record<StyleLayer, HTMLStyleElement>> {
  const existing = {} as Record<StyleLayer, HTMLStyleElement | null>;
  let needsOrderSync = false;
  let lastFound: HTMLStyleElement | null = null;

  for (const layer of STYLE_LAYERS) {
    const el = findLayerElement(doc, layer);
    existing[layer] = el;
    if (el === null) {
      needsOrderSync = true;
    } else {
      if (
        lastFound !== null
        && (lastFound.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) === 0
      ) {
        needsOrderSync = true;
      }
      lastFound = el;
    }
  }

  if (!needsOrderSync && lastFound !== null) {
    let sibling: Element | null = lastFound.nextElementSibling;
    while (sibling !== null) {
      const tag = sibling.tagName;
      if (tag === 'STYLE' || (tag === 'LINK' && sibling.getAttribute('rel') === 'stylesheet')) {
        needsOrderSync = true;
        break;
      }
      sibling = sibling.nextElementSibling;
    }
  }

  if (!needsOrderSync) {
    return existing as Record<StyleLayer, HTMLStyleElement>;
  }

  const ordered = {} as Record<StyleLayer, HTMLStyleElement>;
  for (const layer of STYLE_LAYERS) {
    let el = existing[layer];
    if (el === null) {
      el = doc.createElement('style');
      el.setAttribute(LAYER_ATTR, layer);
    }
    doc.head.append(el);
    ordered[layer] = el;
  }
  return ordered;
}

export function formatRootVariablesCss(variables: Readonly<Record<string, string>>): string {
  const entries = Object.entries(variables).filter(
    ([key, value]) => key.startsWith('--') && value.trim().length > 0,
  );
  if (entries.length === 0) return '';
  const body = entries.map(([key, value]) => `  ${key}: ${value};`).join('\n');
  return `:root {\n${body}\n}`;
}

export function setStyleLayer(
  layer: StyleLayer,
  cssText: string,
  doc: Document | undefined = typeof document === 'undefined' ? undefined : document,
): void {
  if (doc === undefined || doc.head === null) return;
  const trimmed = cssText.trim();
  const existing = findLayerElement(doc, layer);
  if (trimmed.length === 0) {
    if (existing !== null && existing.textContent !== '') {
      existing.textContent = '';
      bumpSkinRevision(doc);
    }
    return;
  }
  const elements = ensureAllLayerElements(doc);
  const target = elements[layer];
  if (target.textContent !== trimmed) {
    target.textContent = trimmed;
    const idx = STYLE_LAYERS.indexOf(layer);
    for (let i = idx + 1; i < STYLE_LAYERS.length; i += 1) {
      const later = elements[STYLE_LAYERS[i]!];
      if (later.textContent && later.textContent.trim().length > 0) {
        doc.head.append(later);
      }
    }
    bumpSkinRevision(doc);
  }
}

export function setStyleLayerVariables(
  layer: StyleLayer,
  variables: Readonly<Record<string, string>>,
  doc?: Document,
): void {
  setStyleLayer(layer, formatRootVariablesCss(variables), doc);
}

export function clearStyleLayer(layer: StyleLayer, doc?: Document): void {
  setStyleLayer(layer, '', doc);
}

export function clearAllCustomStyleLayers(doc?: Document): void {
  clearStyleLayer('theme', doc);
  clearStyleLayer('plugin', doc);
  clearStyleLayer('tweaks', doc);
  clearStyleLayer('user-css', doc);
}

export function readStyleLayer(
  layer: StyleLayer,
  doc: Document | undefined = typeof document === 'undefined' ? undefined : document,
): string {
  if (doc === undefined || doc.head === null) return '';
  return findLayerElement(doc, layer)?.textContent ?? '';
}
