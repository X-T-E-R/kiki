/**
 * Unified Paper-and-Ink Space signifier shared across `AppRail`, `SidebarTriageRow`,
 * `SessionRow`, `PageHeader`, and multi-space `RequestGovernanceView`.
 *
 * Signifier rules (`2026-11-spaces-and-pairing.md` & `2026-11-ui-rules.md` Rule 4/5):
 *   - Local space (`!isRemote`): solid 6px dot (`●`), tinted with `colorHex` when configured.
 *   - Remote computer (`isRemote`, online): ringed 7px mark (`◍`, outer ring + inner core).
 *   - Offline remote computer (`isRemote && offline`): hollow 6.5px ring (`○`).
 *   - `short` variant uses the rail-consistent 2–4 char badge (`本机`, `Mac`, `3090`, `私语`)
 *     at the start of mixed-stream metadata lines so space identity never truncates at line end.
 *   - `full` variant uses the full human space name (`这台电脑`, `奶龙的 MacBook Air`) in
 *     section headers and page titles.
 */

export interface SpaceBadgeDescriptor {
  readonly text: string;
  readonly mono: boolean;
}

export function deriveSpaceBadge(
  rawLabel: string,
  fallback: string,
  locale = 'zh',
): SpaceBadgeDescriptor {
  const cleaned = rawLabel.replace(/\([^)]*\)|（[^）]*）/g, ' ').trim();
  if (cleaned === '') return { text: fallback, mono: false };

  if (
    cleaned === '这台电脑' ||
    cleaned === '主空间' ||
    cleaned.toLowerCase() === 'this computer' ||
    cleaned.toLowerCase() === 'main space'
  ) {
    return { text: locale === 'zh' ? '本机' : 'PC', mono: false };
  }

  const lower = cleaned.toLowerCase();
  if (lower.includes('macbook') || /\bmac\b/.test(lower) || lower.includes('imac')) {
    return { text: 'Mac', mono: false };
  }
  if (lower.includes('iphone') || lower.includes('ipad')) {
    return { text: 'iOS', mono: false };
  }
  const gpuOrModelMatch = /\b(\d{3,4}[A-Za-z]?|[A-Za-z]\d{2,3}|\d{1,2}[uU])\b/.exec(cleaned);
  if (gpuOrModelMatch?.[1] !== undefined && gpuOrModelMatch[1].length <= 4) {
    return { text: gpuOrModelMatch[1], mono: true };
  }

  let focus = cleaned;
  if (focus.includes('·')) {
    const parts = focus
      .split('·')
      .map((part) => part.trim())
      .filter((part) => part !== '');
    if (parts.length >= 2) focus = parts[parts.length - 1]!;
  } else if (focus.includes('的')) {
    const after = focus.slice(focus.indexOf('的') + 1).trim();
    if (after !== '') focus = after;
  }

  if (/^[A-Za-z0-9._-]+$/.test(focus)) {
    const shortAscii = focus.length <= 4 ? focus : focus.slice(0, 3);
    return { text: shortAscii, mono: /\d/.test(shortAscii) };
  }

  const cjkChars = Array.from(focus.replace(/\s+/g, '')).filter((ch) => /[\u4e00-\u9fff]/.test(ch));
  if (cjkChars.length >= 2) {
    return { text: `${cjkChars[0]}${cjkChars[1]}`, mono: false };
  }
  if (cjkChars.length === 1) {
    return { text: cjkChars[0]!, mono: false };
  }

  const glyphs = Array.from(focus);
  return { text: glyphs.slice(0, 3).join(''), mono: false };
}

export interface SpaceMarkDotProps {
  readonly isRemote: boolean;
  readonly offline?: boolean;
  readonly colorHex?: string;
  readonly className?: string;
}

export function SpaceMarkDot({
  isRemote,
  offline = false,
  colorHex,
  className = '',
}: SpaceMarkDotProps) {
  if (isRemote) {
    if (offline) {
      return (
        <span
          aria-hidden
          data-space-dot="remote-offline"
          className={`inline-block h-[7px] w-[7px] shrink-0 rounded-full border border-ink-faint/75 ${className}`}
        />
      );
    }
    return (
      <span
        aria-hidden
        data-space-dot="remote"
        className={`relative inline-flex h-[8px] w-[8px] shrink-0 items-center justify-center rounded-full border border-ink-soft/80 ${className}`}
      >
        <span className="h-[3px] w-[3px] rounded-full bg-ink-soft" />
      </span>
    );
  }
  return (
    <span
      aria-hidden
      data-space-dot="local"
      style={colorHex !== undefined ? { backgroundColor: colorHex } : undefined}
      className={`inline-block h-[6px] w-[6px] shrink-0 rounded-full ${
        colorHex === undefined ? 'bg-ink-soft/80' : ''
      } ${className}`}
    />
  );
}

export interface SpaceStampProps {
  readonly spaceName: string;
  readonly isRemote: boolean;
  readonly offline?: boolean;
  readonly colorHex?: string;
  readonly variant?: 'short' | 'full';
  readonly showDot?: boolean;
  readonly locale?: string;
  readonly className?: string;
}

export function SpaceStamp({
  spaceName,
  isRemote,
  offline = false,
  colorHex,
  variant = 'short',
  showDot = true,
  locale = 'zh',
  className = '',
}: SpaceStampProps) {
  const short = deriveSpaceBadge(spaceName, isRemote ? 'RM' : 'PC', locale);
  const display = variant === 'full' ? spaceName : short.text;
  const mono = variant === 'short' && short.mono;
  if (!showDot) {
    return (
      <span
        data-space-stamp={variant}
        data-space-remote={isRemote ? 'true' : 'false'}
        data-space-stamp-dotless="true"
        title={spaceName}
        className={`inline-flex shrink-0 items-center rounded-[4px] bg-ink/[0.055] px-1 py-px text-[11px] leading-[15px] text-ink-soft ${
          offline ? 'opacity-60' : ''
        } ${className}`}
      >
        <span className={`truncate ${mono ? 'font-mono' : ''}`}>{display}</span>
      </span>
    );
  }
  return (
    <span
      data-space-stamp={variant}
      data-space-remote={isRemote ? 'true' : 'false'}
      title={spaceName}
      className={`inline-flex ${variant === 'short' ? 'shrink-0 gap-1' : 'min-w-0 gap-1.5'} items-center ${
        offline ? 'opacity-65' : ''
      } ${className || 'text-ink-soft'}`}
    >
      <SpaceMarkDot isRemote={isRemote} offline={offline} colorHex={colorHex} />
      <span className={`truncate ${mono ? 'font-mono text-[11px]' : ''}`}>{display}</span>
    </span>
  );
}
