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

function isGfmDelimiterRow(text: string, start: number, end: number): boolean {
  let pos = start;
  while (pos < end && (text.codePointAt(pos) === 32 || text.codePointAt(pos) === 9)) pos += 1;
  let trimEnd = end;
  while (trimEnd > pos && (text.codePointAt(trimEnd - 1) === 32 || text.codePointAt(trimEnd - 1) === 9)) trimEnd -= 1;
  if (pos >= trimEnd) return false;
  if (text.codePointAt(pos) === 124) pos += 1;
  if (trimEnd > pos && text.codePointAt(trimEnd - 1) === 124) trimEnd -= 1;
  if (pos >= trimEnd) return false;

  let cells = 0;
  let cellStart = pos;
  while (cellStart <= trimEnd) {
    let pipe = text.indexOf('|', cellStart);
    if (pipe === -1 || pipe > trimEnd) pipe = trimEnd;
    let s = cellStart;
    let e = pipe;
    while (s < e && (text.codePointAt(s) === 32 || text.codePointAt(s) === 9)) s += 1;
    while (e > s && (text.codePointAt(e - 1) === 32 || text.codePointAt(e - 1) === 9)) e -= 1;
    if (s >= e) return false;
    if (text.codePointAt(s) === 58) s += 1;
    if (e > s && text.codePointAt(e - 1) === 58) e -= 1;
    if (s >= e) return false;
    for (let i = s; i < e; i += 1) {
      if (text.codePointAt(i) !== 45) return false;
    }
    cells += 1;
    if (pipe === trimEnd) break;
    cellStart = pipe + 1;
  }
  return cells > 0;
}

export function isPathologicalMarkdown(text: string): boolean {
  const len = text.length;
  if (len < 64 && !text.includes('\u0000')) return false;

  let fenceChar = 0;
  let fenceLen = 0;

  let blockLines = 0;
  let blockHasTableHeader = false;
  let blockIsValidGfmTable = false;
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
    if (!blockIsValidGfmTable && blockChars > MAX_NON_FENCED_BLOCK_CHARS) return true;
    if (blockNul > MAX_BLOCK_NUL) return true;
    if (blockChars >= DELIMITER_DENSITY_MIN_BLOCK_CHARS) {
      if (blockEmphasis * 4 > blockChars) return true;
      if (blockBrackets * 4 > blockChars) return true;
      if (blockAngleOpen * 8 > blockChars) return true;
      if (blockMathOpen > MAX_BLOCK_MATH_OPEN) return true;
    }
    if (!blockIsValidGfmTable && blockChars >= PIPE_DENSITY_MIN_BLOCK_CHARS && blockPipes * 4 > blockChars) return true;
    return false;
  };

  const resetBlock = () => {
    blockLines = 0;
    blockHasTableHeader = false;
    blockIsValidGfmTable = false;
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
    const contentEnd = lineEnd > lineStart && text.codePointAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd;

    let pos = lineStart;
    let indentCols = 0;
    while (pos < contentEnd) {
      const code = text.codePointAt(pos);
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

    const firstCode = text.codePointAt(pos) ?? 0;
    if (indentCols <= 3 && (firstCode === 96 || firstCode === 126)) {
      let run = 0;
      while (pos + run < contentEnd && text.codePointAt(pos + run) === firstCode) run += 1;
      if (run >= 3) {
        if (fenceChar === 0) {
          let infoHasBacktick = false;
          if (firstCode === 96) {
            for (let k = pos + run; k < contentEnd; k += 1) {
              if (text.codePointAt(k) === 96) {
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
            const c = text.codePointAt(k);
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
        const c = text.codePointAt(qPos);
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
        const next = pos + 1 < contentEnd ? text.codePointAt(pos + 1) : 32;
        if (next === 32 || next === 9) return true;
      } else if (firstCode >= 48 && firstCode <= 57) {
        let dPos = pos + 1;
        while (dPos < contentEnd && dPos - pos < 9) {
          const digit = text.codePointAt(dPos) ?? 0;
          if (digit < 48 || digit > 57) break;
          dPos += 1;
        }
        if (dPos < contentEnd) {
          const delim = text.codePointAt(dPos);
          if (delim === 46 || delim === 41) {
            const after = dPos + 1 < contentEnd ? text.codePointAt(dPos + 1) : 32;
            if (after === 32 || after === 9) return true;
          }
        }
      }
    }

    const lineSpan = (contentEnd - lineStart) + (hasNewline ? 1 : 0);

    // If a validated GFM table ends immediately before a non-table block (e.g. `# heading`
    // with no blank line between), settle the table block on its own boundary rather than
    // retroactively demoting the whole table as a non-table block.
    if (blockIsValidGfmTable && hasNewline && text.indexOf('|', lineStart) === -1) {
      if (isCurrentBlockPathological()) return true;
      resetBlock();
    } else if (blockIsValidGfmTable && hasNewline) {
      const firstPipe = text.indexOf('|', lineStart);
      if (firstPipe === -1 || firstPipe >= contentEnd) {
        if (isCurrentBlockPathological()) return true;
        resetBlock();
      }
    }

    blockLines += 1;
    blockChars += lineSpan;
    totalNonFencedChars += lineSpan;

    let lineHasPipe = false;
    for (let i = lineStart; i < contentEnd; i += 1) {
      const c = text.codePointAt(i);
      if (c === 42 || c === 95) {
        blockEmphasis += 1;
      } else if (c === 91 || c === 93) {
        blockBrackets += 1;
        if (c === 93 && i + 1 < contentEnd && text.codePointAt(i + 1) === 58) {
          totalRefDefs += 1;
          if (totalRefDefs > MAX_TOTAL_REF_DEFS) return true;
        }
      } else if (c === 124) {
        lineHasPipe = true;
        blockPipes += 1;
      } else if (c === 60) {
        blockAngleOpen += 1;
        totalAngleOpen += 1;
      } else if (c === 92) {
        const next = i + 1 < contentEnd ? text.codePointAt(i + 1) : 0;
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

    if (blockLines === 1) {
      blockHasTableHeader = lineHasPipe;
    } else if (blockLines === 2) {
      blockIsValidGfmTable = blockHasTableHeader && isGfmDelimiterRow(text, lineStart, contentEnd);
    }

    if (!blockIsValidGfmTable && blockChars > MAX_NON_FENCED_BLOCK_CHARS) return true;

    lineStart = hasNewline ? lineEnd + 1 : len;
  }

  if (fenceChar === 0 && isCurrentBlockPathological()) return true;
  if (totalAngleOpen > MAX_TOTAL_ANGLE_OPEN && totalAngleOpen * 10 > totalNonFencedChars) return true;

  return false;
}
