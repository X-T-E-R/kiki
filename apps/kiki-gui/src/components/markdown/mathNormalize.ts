/**
 * Code-fence-safe and inline-code-safe math normalization preprocessor for
 * timeline Markdown. Converts standard LaTeX delimiters (`\[...\]`, `\(...\)`,
 * standalone-line `$$...$$`, and bare top-level `\begin{env}...\end{env}`
 * math environments) into canonical remark-math syntax (`$...$` / `$$\n...\n$$`)
 * while protecting ordinary US dollar prices (`$10 and $20`, `$19.99`, `$50k`)
 * from false-positive inline-math parsing.
 */

export const BARE_MATH_ENVS = new Set([
  'equation',
  'equation*',
  'align',
  'align*',
  'aligned',
  'gather',
  'gather*',
  'gathered',
  'multline',
  'multline*',
  'cases',
  'dcases',
  'matrix',
  'pmatrix',
  'bmatrix',
  'Bmatrix',
  'vmatrix',
  'Vmatrix',
  'smallmatrix',
  'array',
  'split',
  'flalign',
  'flalign*',
  'alignat',
  'alignat*',
  'eqnarray',
  'eqnarray*',
]);

const MATH_SIGNAL = /[\\^_=+*/<>|{}]|(?:\d[a-zA-Z])|(?:[a-zA-Z]\d)/;
const DISPLAY_BRACKET_MATH_SIGNAL = /[\\^_=+\-*/<>|{}]/;
const CURRENCY_PREFIX = /^\d[\d,]*(?:\.\d+)?(?:[kKmMbBtT])?(?=$|[\s.,;!?()[\]{}:：，。；！？、（）【】–—-])/;
const TEX_COMMAND = /\\[a-zA-Z]+/;
const MATH_OPERATOR = /[=^_<>+*/\\{}]|(?:\d\s*-\s*(?:\d|[a-zA-Z](?![a-zA-Z])))/;

function isEscaped(source: string, index: number): boolean {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && source[i] === '\\'; i -= 1) {
    slashes += 1;
  }
  return slashes % 2 === 1;
}

function isFenceOpen(line: string): { readonly char: '`' | '~'; readonly length: number } | null {
  const match = /^[ ]{0,3}(`{3,}|~{3,})/.exec(line);
  if (match === null) return null;
  const marker = match[1]!;
  const char = marker[0] as '`' | '~';
  // Backtick info strings cannot contain backticks in CommonMark.
  if (char === '`' && line.slice(match[0].length).includes('`')) return null;
  return { char, length: marker.length };
}

function isFenceClose(line: string, char: '`' | '~', minLength: number): boolean {
  const trimmed = line.replace(/\r$/, '');
  const match = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(trimmed);
  if (match === null) return false;
  const marker = match[1]!;
  return marker[0] === char && marker.length >= minLength;
}

function wrapDisplayBlock(inner: string, prefixBefore: string, suffixAfter: string): string {
  const trimmed = inner.trim();
  const lead = prefixBefore === '' || prefixBefore.endsWith('\n') ? '' : '\n';
  const trail = suffixAfter === '' || suffixAfter.startsWith('\n') ? '' : '\n';
  return `${lead}$$\n${trimmed}\n$$${trail}`;
}

/**
 * Normalize LaTeX delimiters and guard currency dollars inside a prose segment
 * that is guaranteed to contain no fenced code blocks or inline code spans.
 */
function normalizeProseMath(prose: string): string {
  // Fast exit when prose has no math or dollar triggers at all.
  if (!prose.includes('$') && !prose.includes('\\')) return prose;

  // Pass 1: Normalize \[...\], \(...\), and bare \begin{env}...\end{env} while
  // skipping already-delimited $...$ and $$...$$ spans.
  let out = '';
  let i = 0;
  const len = prose.length;

  while (i < len) {
    const ch = prose[i]!;

    // Already-delimited $$...$$: copy through verbatim (standalone line handled in Pass 2).
    if (ch === '$' && prose[i + 1] === '$' && !isEscaped(prose, i)) {
      let close = i + 2;
      while (close < len) {
        const idx = prose.indexOf('$$', close);
        if (idx === -1) break;
        if (!isEscaped(prose, idx)) {
          close = idx + 2;
          out += prose.slice(i, close);
          i = close;
          close = -1;
          break;
        }
        close = idx + 2;
      }
      if (close !== -1) {
        out += prose.slice(i);
        i = len;
      }
      continue;
    }

    // Bare top-level \begin{env}...\end{env} (not inside $ / $$).
    if (ch === '\\' && prose.startsWith('\\begin{', i) && !isEscaped(prose, i)) {
      const nameEnd = prose.indexOf('}', i + 7);
      if (nameEnd !== -1) {
        const envName = prose.slice(i + 7, nameEnd);
        if (BARE_MATH_ENVS.has(envName)) {
          const endToken = `\\end{${envName}}`;
          const beginToken = `\\begin{${envName}}`;
          let depth = 1;
          let scan = nameEnd + 1;
          let matchEnd = -1;
          while (scan < len) {
            const nextBegin = prose.indexOf(beginToken, scan);
            const nextEnd = prose.indexOf(endToken, scan);
            if (nextEnd === -1) break;
            if (nextBegin !== -1 && nextBegin < nextEnd && !isEscaped(prose, nextBegin)) {
              depth += 1;
              scan = nextBegin + beginToken.length;
            } else if (!isEscaped(prose, nextEnd)) {
              depth -= 1;
              scan = nextEnd + endToken.length;
              if (depth === 0) {
                matchEnd = scan;
                break;
              }
            } else {
              scan = nextEnd + endToken.length;
            }
          }
          if (matchEnd !== -1) {
            const envBody = prose.slice(i, matchEnd);
            out += wrapDisplayBlock(envBody, out, prose.slice(matchEnd));
            i = matchEnd;
            continue;
          }
        }
      }
    }

    // LaTeX display math \[ ... \]
    if (ch === '\\' && prose[i + 1] === '[' && !isEscaped(prose, i)) {
      let search = i + 2;
      let closeIdx = -1;
      while (search < len) {
        const idx = prose.indexOf('\\]', search);
        if (idx === -1) break;
        if (!isEscaped(prose, idx)) {
          closeIdx = idx;
          break;
        }
        search = idx + 2;
      }
      if (closeIdx !== -1) {
        const inner = prose.slice(i + 2, closeIdx);
        const afterClose = prose.slice(closeIdx + 2);
        const lineStart = out.lastIndexOf('\n') + 1;
        const onlyWhitespaceBefore = /^[ \t]*$/.test(out.slice(lineStart));
        const looksLikeEscapedLink = afterClose.startsWith('(');
        const isMath =
          !looksLikeEscapedLink &&
          inner.trim() !== '' &&
          (inner.includes('\n') || onlyWhitespaceBefore || DISPLAY_BRACKET_MATH_SIGNAL.test(inner));
        if (isMath) {
          out += wrapDisplayBlock(inner, out, afterClose);
          i = closeIdx + 2;
          continue;
        }
      }
    }

    // LaTeX inline math \( ... \)
    if (ch === '\\' && prose[i + 1] === '(' && !isEscaped(prose, i)) {
      let search = i + 2;
      let closeIdx = -1;
      while (search < len) {
        const idx = prose.indexOf('\\)', search);
        if (idx === -1) break;
        if (!isEscaped(prose, idx)) {
          closeIdx = idx;
          break;
        }
        search = idx + 2;
      }
      if (closeIdx !== -1) {
        const inner = prose.slice(i + 2, closeIdx);
        const trimmed = inner.trim();
        if (trimmed !== '' && !inner.includes('\n\n')) {
          out += `$${trimmed}$`;
          i = closeIdx + 2;
          continue;
        }
      }
    }

    // Single-$ currency guard & skip valid inline math so nested \begin{cases} stays untouched.
    if (ch === '$' && prose[i + 1] !== '$' && !isEscaped(prose, i)) {
      const nextDollar = findClosingSingleDollar(prose, i + 1);
      if (nextDollar !== -1) {
        const inner = prose.slice(i + 1, nextDollar);
        const afterClose = prose.slice(nextDollar + 1);
        if (shouldEscapeCurrencyDollar(inner, afterClose)) {
          out += '\\$';
          i += 1;
          continue;
        }
        // Keep valid inline math span verbatim so Pass 1 does not wrap inner \begin{...}.
        out += prose.slice(i, nextDollar + 1);
        i = nextDollar + 1;
        continue;
      }
      // Escape an unpaired standalone currency token (e.g. `$20` before an inline
      // code span `` `$E$` ``) so remark-math cannot pair it across backticks.
      if (CURRENCY_PREFIX.test(prose.slice(i + 1))) {
        out += '\\$';
        i += 1;
        continue;
      }
    }

    out += ch;
    i += 1;
  }

  // Pass 2: Promote standalone single-line `$$...$$` to multiline `$$\n...\n$$`
  // so remark-math emits display math (`.katex-display`) rather than inline math.
  if (!out.includes('$$')) return out;
  return out
    .split('\n')
    .map((line) => {
      const match = /^([ \t>]*)\$\$([^\r\n]+?)\$\$([ \t]*)\r?$/.exec(line);
      if (match === null) return line;
      const inner = match[2]!.trim();
      if (inner === '' || inner.includes('$$')) return line;
      const indent = match[1]!;
      return `${indent}$$\n${indent}${inner}\n${indent}$$`;
    })
    .join('\n');
}

function findClosingSingleDollar(source: string, start: number): number {
  const len = source.length;
  for (let i = start; i < len; i += 1) {
    const ch = source[i]!;
    if (ch === '\n' && source[i + 1] === '\n') return -1;
    if (ch === '$' && !isEscaped(source, i)) {
      if (source[i + 1] === '$') return -1;
      return i;
    }
  }
  return -1;
}

function shouldEscapeCurrencyDollar(inner: string, afterClose: string): boolean {
  if (inner === '') return false;
  // Leading space right after `$` is never compact currency/math; leave alone unless followed by another currency.
  if (!CURRENCY_PREFIX.test(inner)) {
    // Even if `inner` starts with a digit+letter/symbol, if the closing `$` is
    // directly followed by a digit (e.g. `$5–$10`), this pair bridges two prices.
    return /^\d/.test(inner) && /^\d/.test(afterClose) && !TEX_COMMAND.test(inner) && !MATH_OPERATOR.test(inner);
  }
  // If closing `$` is directly followed by a digit (e.g. `$10 and $20`, `$5-$10`),
  // the closing `$` is actually opening a second price.
  if (/^\d/.test(afterClose)) return true;
  // Standalone `$100$` or math with operators/TeX commands (`$10^6$`, `$0 \le x$`, `$1 + 2 = 3$`) stays math.
  if (TEX_COMMAND.test(inner) || MATH_OPERATOR.test(inner)) return false;
  const currencyMatch = CURRENCY_PREFIX.exec(inner);
  if (currencyMatch === null) return false;
  const rest = inner.slice(currencyMatch[0].length);
  // Exact `$42$` (no trailing prose) stays math; `$19.99 and formula is ` is currency + prose.
  return rest.trim() !== '';
}

/**
 * Split a non-fenced block around inline code spans (CommonMark backtick runs)
 * and normalize only the prose portions outside backticks.
 */
function normalizeInlineCodeAware(block: string): string {
  if (!block.includes('`')) return normalizeProseMath(block);
  let out = '';
  let proseStart = 0;
  let i = 0;
  const len = block.length;
  while (i < len) {
    if (block[i] !== '`') {
      i += 1;
      continue;
    }
    let ticks = 1;
    while (i + ticks < len && block[i + ticks] === '`') ticks += 1;
    const marker = '`'.repeat(ticks);
    // Find exact-length closing backtick run.
    let scan = i + ticks;
    let close = -1;
    while (scan < len) {
      const idx = block.indexOf(marker, scan);
      if (idx === -1) break;
      const beforeOk = idx === 0 || block[idx - 1] !== '`';
      const afterOk = idx + ticks >= len || block[idx + ticks] !== '`';
      if (beforeOk && afterOk) {
        close = idx + ticks;
        break;
      }
      scan = idx + 1;
    }
    if (close === -1) {
      i += ticks;
      continue;
    }
    if (i > proseStart) out += normalizeProseMath(block.slice(proseStart, i));
    out += block.slice(i, close);
    i = close;
    proseStart = close;
  }
  if (proseStart < len) out += normalizeProseMath(block.slice(proseStart));
  return out;
}

/**
 * Normalize Markdown text for broad KaTeX rendering while leaving fenced code
 * blocks and inline code spans untouched.
 */
export function normalizeMarkdownMath(text: string): string {
  if (!text.includes('$') && !text.includes('\\')) return text;
  const lines = text.split('\n');
  const out: string[] = [];
  let proseLines: string[] = [];
  let fence: { readonly char: '`' | '~'; readonly length: number } | null = null;

  const flushProse = () => {
    if (proseLines.length === 0) return;
    out.push(normalizeInlineCodeAware(proseLines.join('\n')));
    proseLines = [];
  };

  for (const line of lines) {
    if (fence === null) {
      const opened = isFenceOpen(line);
      if (opened !== null) {
        flushProse();
        fence = opened;
        out.push(line);
      } else {
        proseLines.push(line);
      }
    } else {
      out.push(line);
      if (isFenceClose(line, fence.char, fence.length)) {
        fence = null;
      }
    }
  }
  flushProse();
  return out.join('\n');
}

/**
 * True when normalized (or raw) Markdown text contains display math, inline
 * `$...$` math, LaTeX delimiters, or a fenced `math` block.
 */
export function hasMathSyntax(text: string): boolean {
  if (
    text.includes('$$') ||
    text.includes('\\(') ||
    text.includes('\\[') ||
    text.includes('\\begin{') ||
    /(?:```|~~~)[^\S\r\n]*math\b/i.test(text)
  ) {
    return true;
  }
  if (!text.includes('$')) return false;
  // Detect at least one unescaped `$...$` inline math pair on the same paragraph.
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== '$' || isEscaped(text, i) || text[i + 1] === '$') continue;
    const close = findClosingSingleDollar(text, i + 1);
    if (close !== -1) {
      const inner = text.slice(i + 1, close);
      if (inner.trim() !== '' && (MATH_SIGNAL.test(inner) || !/\s{2,}/.test(inner))) {
        return true;
      }
    }
  }
  return false;
}
