import { describe, expect, it } from 'vitest';

import { homeAlias } from '#/tui/utils/home-alias';

describe('homeAlias', () => {
  it('compares Windows drive-letter prefix case-insensitively on win32', () => {
    expect(homeAlias('c:\\Users\\Alice\\repo', 'C:\\Users\\Alice', 'win32')).toBe('~\\repo');
    expect(homeAlias('C:\\Users\\Alice', 'c:\\Users\\Alice', 'win32')).toBe('~');
    expect(homeAlias('d:\\Users\\Alice\\repo', 'C:\\Users\\Alice', 'win32')).toBe('d:\\Users\\Alice\\repo');
  });

  it('preserves POSIX path prefix matching', () => {
    expect(homeAlias('/home/alice/repo', '/home/alice', 'linux')).toBe('~/repo');
    expect(homeAlias('/home/alice', '/home/alice', 'linux')).toBe('~');
    expect(homeAlias('/home/alice2/repo', '/home/alice', 'linux')).toBe('/home/alice2/repo');
  });
});
