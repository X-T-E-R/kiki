/**
 * Linear-time O(N) structural guard protecting Streamdown/remark/rehype/marked
 * from pathological Markdown inputs that trigger quadratic backtracking, stack
 * overflows, or multi-second main-thread freezes (e.g. 200 KB unclosed GFM
 * tables, emphasis/bracket/footnote storms, 5,000-deep blockquotes, or deeply
 * nested list staircases).
 *
 * Delimiter heuristics are gated by both a block-size floor and a delimiter
 * density ratio so legitimate large tables (e.g. 600+ rows), link-dense
 * reference blocks, long structured documents, and large fenced code blocks
 * stay on the full Markdown path.
 */

const MAX_NON_FENCED_BLOCK_CHARS = 128 * 1024;
const DELIMITER_DENSITY_MIN_BLOCK_CHARS = 32 * 1024;
const PIPE_DENSITY_MIN_BLOCK_CHARS = 64 * 1024;
const MAX_BLOCK_MATH_OPEN = 2_000;
const MAX_BLOCK_NUL = 256;

const MAX_BLOCKQUOTE_DEPTH = 64;
const MAX_LIST_INDENT_COLUMNS = 128;

const MAX_TOTAL_ANGLE_OPEN = 8_000;
const MAX_TOTAL_NUL = 512;
const MAX_TOTAL_REF_DEFS = 2_000;
const MAX_TOTAL_MATH_OPEN = 2_000;

export function isPathologicalMarkdown(text: string): boolean {
  const len = text.length;
  if (len < 64 && !text.includes('\u0000')) return false;

  let fenceChar = 0;
  let fenceLen = 0;

  let blockChars = 0;
  let blockEmphasis = 0;
  let blockBrackets = 0;
  let blockPipes = 0;
  let blockAngleOpen = 0;
  let blockMathOpen = 0;
  let blockNul = 0;

  let totalNonFencedChars = 0;
  let totalAngleOpen = 0;
  let totalNul = 0;
  let totalRefDefs = 0;
  let totalMathOpen = 0;

  const isCurrentBlockPathological = (): boolean => {
    if (blockChars > MAX_NON_FENCED_BLOCK_CHARS) return true;
    if (blockNul > MAX_BLOCK_NUL) return true;
    if (blockChars >= DELIMITER_DENSITY_MIN_BLOCK_CHARS) {
      if (blockEmphasis * 4 > blockChars) return true;
      if (blockBrackets * 4 > blockChars) return true;
      if (blockAngleOpen * 8 > blockChars) return true;
      if (blockMathOpen > MAX_BLOCK_MATH_OPEN) return true;
    }
    if (blockChars >= PIPE_DENSITY_MIN_BLOCK_CHARS && blockPipes * 4 > blockChars) return true;
    return false;
  };

  const resetBlock = () => {
    blockChars = 0;
    blockEmphasis = 0;
    blockBrackets = 0;
    blockPipes = 0;
    blockAngleOpen = 0;
    blockMathOpen = 0;
    blockNul = 0;
  };

  let lineStart = 0;
  while (lineStart < len) {
    let lineEnd = text.indexOf('\n', lineStart);
    const hasNewline = lineEnd !== -1;
    if (!hasNewline) lineEnd = len;
    const contentEnd = lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd;

    let pos = lineStart;
    let indentCols = 0;
    while (pos < contentEnd) {
      const code = text.charCodeAt(pos);
      if (code === 32) {
        indentCols += 1;
        pos += 1;
      } else if (code === 9) {
        indentCols += 4 - (indentCols % 4);
        pos += 1;
      } else {
        break;
      }
    }

    if (pos === contentEnd) {
      if (fenceChar === 0) {
        if (isCurrentBlockPathological()) return true;
        resetBlock();
      }
      lineStart = hasNewline ? lineEnd + 1 : len;
      continue;
    }

    const firstCode = text.charCodeAt(pos);
    if (indentCols <= 3 && (firstCode === 96 || firstCode === 126)) {
      let run = 0;
      while (pos + run < contentEnd && text.charCodeAt(pos + run) === firstCode) run += 1;
      if (run >= 3) {
        if (fenceChar === 0) {
          let infoHasBacktick = false;
          if (firstCode === 96) {
            for (let k = pos + run; k < contentEnd; k += 1) {
              if (text.charCodeAt(k) === 96) {
                infoHasBacktick = true;
                break;
              }
            }
          }
          if (!infoHasBacktick) {
            if (isCurrentBlockPathological()) return true;
            fenceChar = firstCode;
            fenceLen = run;
            resetBlock();
            lineStart = hasNewline ? lineEnd + 1 : len;
            continue;
          }
        } else if (firstCode === fenceChar && run >= fenceLen) {
          let trailingOnlySpaces = true;
          for (let k = pos + run; k < contentEnd; k += 1) {
            const c = text.charCodeAt(k);
            if (c !== 32 && c !== 9) {
              trailingOnlySpaces = false;
              break;
            }
          }
          if (trailingOnlySpaces) {
            fenceChar = 0;
            fenceLen = 0;
            resetBlock();
            lineStart = hasNewline ? lineEnd + 1 : len;
            continue;
          }
        }
      }
    }

    if (fenceChar !== 0) {
      lineStart = hasNewline ? lineEnd + 1 : len;
      continue;
    }

    if (firstCode === 62) {
      let quoteDepth = 0;
      let qPos = pos;
      while (qPos < contentEnd) {
        const c = text.charCodeAt(qPos);
        if (c === 62) {
          quoteDepth += 1;
          if (quoteDepth >= MAX_BLOCKQUOTE_DEPTH) return true;
        } else if (c !== 32 && c !== 9) {
          break;
        }
        qPos += 1;
      }
    }

    if (indentCols >= MAX_LIST_INDENT_COLUMNS) {
      if (firstCode === 45 || firstCode === 42 || firstCode === 43) {
        const next = pos + 1 < contentEnd ? text.charCodeAt(pos + 1) : 32;
        if (next === 32 || next === 9) return true;
      } else if (firstCode >= 48 && firstCode <= 57) {
        let dPos = pos + 1;
        while (dPos < contentEnd && dPos - pos < 9 && text.charCodeAt(dPos) >= 48 && text.charCodeAt(dPos) <= 57) {
          dPos += 1;
        }
        if (dPos < contentEnd) {
          const delim = text.charCodeAt(dPos);
          if (delim === 46 || delim === 41) {
            const after = dPos + 1 < contentEnd ? text.charCodeAt(dPos + 1) : 32;
            if (after === 32 || after === 9) return true;
          }
        }
      }
    }

    const lineSpan = (contentEnd - lineStart) + (hasNewline ? 1 : 0);
    blockChars += lineSpan;
    totalNonFencedChars += lineSpan;
    if (blockChars > MAX_NON_FENCED_BLOCK_CHARS) return true;

    for (let i = lineStart; i < contentEnd; i += 1) {
      const c = text.charCodeAt(i);
      if (c === 42 || c === 95) {
        blockEmphasis += 1;
      } else if (c === 91 || c === 93) {
        blockBrackets += 1;
        if (c === 93 && i + 1 < contentEnd && text.charCodeAt(i + 1) === 58) {
          totalRefDefs += 1;
          if (totalRefDefs > MAX_TOTAL_REF_DEFS) return true;
        }
      } else if (c === 124) {
        blockPipes += 1;
      } else if (c === 60) {
        blockAngleOpen += 1;
        totalAngleOpen += 1;
      } else if (c === 92) {
        const next = i + 1 < contentEnd ? text.charCodeAt(i + 1) : 0;
        if (next === 40 || next === 91) {
          blockMathOpen += 1;
          totalMathOpen += 1;
          if (totalMathOpen > MAX_TOTAL_MATH_OPEN) return true;
        }
      } else if (c === 0) {
        blockNul += 1;
        totalNul += 1;
        if (blockNul > MAX_BLOCK_NUL || totalNul > MAX_TOTAL_NUL) return true;
      }
    }

    lineStart = hasNewline ? lineEnd + 1 : len;
  }

  if (fenceChar === 0 && isCurrentBlockPathological()) return true;
  if (totalAngleOpen > MAX_TOTAL_ANGLE_OPEN && totalAngleOpen * 10 > totalNonFencedChars) return true;

  return false;
}
