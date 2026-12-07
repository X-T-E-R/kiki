import type { MdastNodeLike } from './remarkLinks';

export type GfmAlertKind = 'note' | 'tip' | 'important' | 'warning' | 'caution';

const ALERT_MARKER_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]*\r?\n|$)/i;

interface AlertMdastNode extends MdastNodeLike {
  data?: {
    hProperties?: Record<string, unknown>;
    [key: string]: unknown;
  };
}

interface HastElementLike {
  readonly type?: string;
  readonly tagName?: string;
  readonly value?: string;
  readonly position?: { readonly start?: { readonly offset?: number } };
  properties?: Record<string, unknown>;
  readonly children?: readonly HastElementLike[];
}

function hasVisibleMdastContent(nodes: readonly AlertMdastNode[]): boolean {
  for (const node of nodes) {
    if (node.type === 'text') {
      if ((node.value ?? '').trim() !== '') return true;
      continue;
    }
    if (node.type === 'break') continue;
    if (node.children !== undefined) {
      if (hasVisibleMdastContent(node.children as AlertMdastNode[])) return true;
      continue;
    }
    return true;
  }
  return false;
}

/**
 * Lightweight remark plugin for the 5 canonical GFM Alerts:
 * `> [!NOTE]`, `> [!TIP]`, `> [!IMPORTANT]`, `> [!WARNING]`, `> [!CAUTION]`.
 *
 * When a blockquote starts with `[!TYPE]` and has zero body content yet (for
 * example while streaming the marker line), marks `data-alert-empty={kind}` so
 * the renderer can keep it as a quiet quote until the first body token arrives.
 */
export function remarkGfmAlerts() {
  return (tree: AlertMdastNode) => {
    const visit = (node: AlertMdastNode): void => {
      if (node.type === 'blockquote' && node.children !== undefined && node.children.length > 0) {
        const first = node.children[0] as AlertMdastNode;
        if (first.type === 'paragraph' && first.children !== undefined && first.children.length > 0) {
          const lead = first.children[0] as AlertMdastNode;
          if (lead.type === 'text' && typeof lead.value === 'string') {
            const match = ALERT_MARKER_RE.exec(lead.value);
            if (match !== null) {
              const kind = match[1]!.toLowerCase() as GfmAlertKind;
              const remainder = lead.value.slice(match[0].length);
              const restLeadChildren = first.children.slice(1) as AlertMdastNode[];
              if (remainder !== '') {
                lead.value = remainder;
              } else {
                // Drop leading soft-break if remark-breaks turned the newline into a `break` node.
                const nextFirst = restLeadChildren[0];
                first.children = nextFirst?.type === 'break' ? restLeadChildren.slice(1) : restLeadChildren;
              }
              if (first.children.length === 0) {
                node.children = node.children.slice(1);
              }
              const hasBody = hasVisibleMdastContent(node.children as AlertMdastNode[]);
              node.data = {
                ...node.data,
                hProperties: {
                  ...node.data?.hProperties,
                  dataAlert: kind,
                  ...(hasBody ? {} : { dataAlertEmpty: 'true' }),
                },
              };
            }
          }
        }
      }
      if (node.children !== undefined) {
        for (const child of node.children) visit(child as AlertMdastNode);
      }
    };
    visit(tree);
  };
}

function isImageOrLinkedImage(node: HastElementLike): boolean {
  if (node.type !== 'element') return false;
  if (node.tagName === 'img') return true;
  if (node.tagName === 'a' && node.children !== undefined) {
    const significant = node.children.filter(
      (child) => !(child.type === 'text' && (child.value ?? '').trim() === ''),
    );
    return significant.length === 1 && significant[0]!.type === 'element' && significant[0]!.tagName === 'img';
  }
  return false;
}

/**
 * Stamp `data-image-gallery="true"` on paragraphs whose sole significant children
 * are `>= 2` consecutive images, enabling responsive multi-image grid layout
 * without React.Children traversal.
 */
export function rehypeImageGalleryParagraph() {
  return (tree: HastElementLike) => {
    const visit = (node: HastElementLike): void => {
      if (node.type === 'element' && node.tagName === 'p' && node.children !== undefined) {
        let imageCount = 0;
        let onlyImages = true;
        for (const child of node.children) {
          if (child.type === 'text' && (child.value ?? '').trim() === '') continue;
          if (child.type === 'element' && child.tagName === 'br') continue;
          if (isImageOrLinkedImage(child)) {
            imageCount += 1;
          } else {
            onlyImages = false;
            break;
          }
        }
        if (onlyImages && imageCount >= 2) {
          node.properties = { ...node.properties, dataImageGallery: 'true' };
        }
      }
      if (node.children !== undefined) {
        for (const child of node.children) visit(child);
      }
    };
    visit(tree);
  };
}

/**
 * Stamp a strictly increasing chunk-local character offset (`data-md-offset`) on
 * every `<img>` element in pre-order traversal. Preserves AST `position.start.offset`
 * when present and monotonic, and synthesizes a deterministic fallback (`prev + 1`)
 * when raw HTML or upstream transforms drop `position`.
 */
export function rehypeImageOffsets() {
  return (tree: HastElementLike) => {
    let lastOffset = -1;
    const visit = (node: HastElementLike): void => {
      if (node.type === 'element' && node.tagName === 'img') {
        const raw = node.position?.start?.offset;
        const offset = typeof raw === 'number' && Number.isFinite(raw) && raw > lastOffset
          ? raw
          : lastOffset + 1;
        lastOffset = offset;
        node.properties = { ...node.properties, dataMdOffset: String(offset) };
      }
      if (node.children !== undefined) {
        for (const child of node.children) visit(child);
      }
    };
    visit(tree);
  };
}
