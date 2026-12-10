import { describe, expect, it } from 'vitest';

import { formatTokens } from './time';
import { formatCompactCostUsd, formatCostUsd, formatGrouped, formatTokensPerSecond } from './usage';

describe('compact token counts', () => {
  it.each([
    [0, '0'], [999, '999'], [1_000, '1.00k'],
    [128_000, '128k'], [200_000, '200k'], [800_000, '800k'],
    [999_499, '999k'], [999_500, '1.00M'], [999_950, '1.00M'], [1e6, '1.00M'],
    [999_950_000, '1.00B'], [4_638_160_000, '4.64B'], [9.996e9, '10.0B'],
    [46.4e9, '46.4B'], [99.96e9, '100B'], [464e9, '464B'],
    [10_000e9, '10.0T'], [1e15, '1.00P'], [1e18, '1.00E'], [999.95e18, '1e21'],
    [1e21, '1e21'], [Number.MAX_VALUE, '2e308'],
    [-1, '0'], [NaN, '0'], [Infinity, '0'],
  ])('%s → %s', (count, label) => {
    expect(formatTokens(count)).toBe(label);
  });
});

describe('compact USD', () => {
  it('preserves small charges and scales large amounts like token counts', () => {
    expect(formatCompactCostUsd(0.00432)).toBe('$0.0043');
    expect(formatCompactCostUsd(4140.05)).toBe('$4.14k');
    expect(formatCompactCostUsd(100_000)).toBe('$100k');
    expect(formatCompactCostUsd(999_950)).toBe('$1.00M');
    expect(formatCompactCostUsd(1_230_000)).toBe('$1.23M');
    expect(formatCostUsd(1_230_000)).toBe('$1,230,000.00');
    expect(formatCostUsd(1e21)).toBe('$1,000,000,000,000,000,000,000.00');
  });
});

describe('formatCostUsd', () => {
  it('scales precision with magnitude', () => {
    expect(formatCostUsd(0)).toBe('$0.00');
    expect(formatCostUsd(0.00432)).toBe('$0.0043');
    expect(formatCostUsd(0.4321)).toBe('$0.432');
    expect(formatCostUsd(12.345)).toBe('$12.35'); // rounds up from the third decimal
    expect(formatCostUsd(12.344)).toBe('$12.34');
  });

  it('groups thousands and keeps a carried cent in the integer part', () => {
    expect(formatCostUsd(1234.56)).toBe('$1,234.56');
    expect(formatCostUsd(999.999)).toBe('$1,000.00');
  });
});

describe('formatGrouped', () => {
  it('separates thousands without locale dependence', () => {
    expect(formatGrouped(0)).toBe('0');
    expect(formatGrouped(999)).toBe('999');
    expect(formatGrouped(12483201)).toBe('12,483,201');
  });
});

describe('formatTokensPerSecond', () => {
  it('keeps one decimal below ten and rounds larger rates', () => {
    expect(formatTokensPerSecond(3.26)).toBe('3.3');
    expect(formatTokensPerSecond(9.95)).toBe('10');
    expect(formatTokensPerSecond(19.6)).toBe('20');
    expect(formatTokensPerSecond(12_345)).toBe('12.3k');
    expect(formatTokensPerSecond(Number.NaN)).toBe('0');
  });
});
