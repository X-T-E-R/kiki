import { describe, expect, it } from 'vitest';

import { hasMathSyntax, normalizeMarkdownMath } from './mathNormalize';

describe('normalizeMarkdownMath', () => {
  it('converts LaTeX inline \\(...\\) and display \\[...\\] delimiters into remark-math syntax', () => {
    expect(normalizeMarkdownMath('麦克斯韦方程 \\( \\nabla \\cdot \\mathbf{E} = \\frac{\\rho}{\\varepsilon_0} \\) 成立。')).toBe(
      '麦克斯韦方程 $\\nabla \\cdot \\mathbf{E} = \\frac{\\rho}{\\varepsilon_0}$ 成立。',
    );
    expect(
      normalizeMarkdownMath('高斯积分：\n\\[ \\int_{-\\infty}^{\\infty} e^{-x^2}\\,dx = \\sqrt{\\pi} \\]'),
    ).toBe('高斯积分：\n$$\n\\int_{-\\infty}^{\\infty} e^{-x^2}\\,dx = \\sqrt{\\pi}\n$$');
  });

  it('preserves plain Markdown escaped brackets while converting display math brackets', () => {
    expect(normalizeMarkdownMath('参考 \\[1\\] 与 \\[note\\](https://example.test)。')).toBe(
      '参考 \\[1\\] 与 \\[note\\](https://example.test)。',
    );
    expect(normalizeMarkdownMath('结论 \\[ a^2 + b^2 = c^2 \\] 成立。')).toBe(
      '结论 \n$$\na^2 + b^2 = c^2\n$$\n 成立。',
    );
  });

  it('promotes standalone single-line $$...$$ (including blockquotes and CRLF) to multiline display math', () => {
    expect(normalizeMarkdownMath('$$E = mc^2$$')).toBe('$$\nE = mc^2\n$$');
    expect(normalizeMarkdownMath('$$E = mc^2$$\r\n')).toBe('$$\nE = mc^2\n$$\n');
    expect(normalizeMarkdownMath('> $$\\sum_{i=1}^n x_i$$')).toBe('> $$\n> \\sum_{i=1}^n x_i\n> $$');
    expect(normalizeMarkdownMath('公式 $$E = mc^2$$ 成立')).toBe('公式 $$E = mc^2$$ 成立');
  });

  it('wraps bare top-level LaTeX math environments without double-wrapping already delimited ones', () => {
    const bare = '推导：\n\\begin{aligned}\na &= b + c \\\\\nd &= e - f\n\\end{aligned}';
    expect(normalizeMarkdownMath(bare)).toBe(
      '推导：\n$$\n\\begin{aligned}\na &= b + c \\\\\nd &= e - f\n\\end{aligned}\n$$',
    );

    const alreadyWrapped = '$$\n\\begin{aligned}\na &= b\n\\end{aligned}\n$$';
    expect(normalizeMarkdownMath(alreadyWrapped)).toBe(alreadyWrapped);
  });

  it('guards US dollar prices while preserving digit-leading inline math', () => {
    expect(normalizeMarkdownMath('It costs $10 and $20 total.')).toBe('It costs \\$10 and \\$20 total.');
    expect(normalizeMarkdownMath('Range is $5–$10 or $5-$10.')).toBe('Range is \\$5–\\$10 or \\$5-\\$10.');
    expect(normalizeMarkdownMath('Costs $19.99 and $29.99, with $E = mc^2$.')).toBe(
      'Costs \\$19.99 and \\$29.99, with $E = mc^2$.',
    );
    expect(normalizeMarkdownMath('预算 $1,000 到 $2,500.50，公式 $x + y = z$。')).toBe(
      '预算 \\$1,000 到 \\$2,500.50，公式 $x + y = z$。',
    );
    expect(normalizeMarkdownMath('Grant of $50k and formula $2x + 1$')).toBe(
      'Grant of \\$50k and formula $2x + 1$',
    );
    expect(normalizeMarkdownMath('费用为 $10 and $20（原样保留）。')).toBe(
      '费用为 \\$10 and \\$20（原样保留）。',
    );

    // Genuine digit-leading inline math must stay untouched.
    for (const expr of [
      '$2x + 1$',
      '$10^6$',
      '$10^{-4}$',
      '$1/2$',
      '$0 \\le x \\le 1$',
      '$2\\pi r$',
      '$10 - 5$',
    ]) {
      expect(normalizeMarkdownMath(`公式 ${expr} 成立`)).toBe(`公式 ${expr} 成立`);
      expect(hasMathSyntax(normalizeMarkdownMath(`公式 ${expr} 成立`))).toBe(true);
    }
  });

  it('never alters math-like strings inside fenced code blocks or inline code spans', () => {
    const fenced = [
      '```bash',
      'echo $10 and $20',
      '\\[ x + y \\]',
      '\\begin{aligned} a &= b \\end{aligned}',
      '```',
      '',
      'Inline `$E = mc^2$` and ``\\(x + y\\)`` stay literal, while $a + b$ renders.',
    ].join('\n');
    expect(normalizeMarkdownMath(fenced)).toBe(fenced);
  });

  it('detects math syntax accurately for lazy plugin loading', () => {
    expect(hasMathSyntax('plain text')).toBe(false);
    expect(hasMathSyntax(normalizeMarkdownMath('It costs $10 and $20.'))).toBe(false);
    expect(hasMathSyntax('$E = mc^2$')).toBe(true);
    expect(hasMathSyntax('$$x^2$$')).toBe(true);
    expect(hasMathSyntax('\\(x\\)')).toBe(true);
    expect(hasMathSyntax('\\[x\\]')).toBe(true);
    expect(hasMathSyntax('\\begin{equation}x=1\\end{equation}')).toBe(true);
    expect(hasMathSyntax('```math\nx^2\n```')).toBe(true);
  });
});
