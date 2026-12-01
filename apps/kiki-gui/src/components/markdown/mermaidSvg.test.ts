// @vitest-environment jsdom

import { describe, expect, it } from 'vitest';

import { toXmlSvg } from './mermaidSvg';

const HTML_SVG = [
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 80">',
  '<foreignObject width="200" height="80"><div><p>文档服务器<br>中转</p><p>甲&nbsp;乙</p></div></foreignObject>',
  '</svg>',
].join('');

describe('toXmlSvg', () => {
  it('repairs HTML line breaks and named entities in Mermaid labels', () => {
    const xml = toXmlSvg(HTML_SVG);
    const parsed = new DOMParser().parseFromString(xml, 'image/svg+xml');
    expect(parsed.querySelector('parsererror')).toBeNull();
    expect(parsed.querySelector('foreignObject br')?.namespaceURI).toBe('http://www.w3.org/1999/xhtml');
    expect(parsed.querySelector('foreignObject p:last-child')?.textContent).toBe('甲\u00a0乙');
  });

  it('returns well-formed SVG byte for byte', () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 80">\n'
      + '  <linearGradient id="paint" gradientUnits="userSpaceOnUse"/>\n'
      + '  <foreignObject width="200" height="80"><div xmlns="http://www.w3.org/1999/xhtml">A<br/>B</div></foreignObject>\n'
      + '</svg>';
    expect(toXmlSvg(svg)).toBe(svg);
  });

  it('passes the markup through when there is no svg element to normalize', () => {
    expect(toXmlSvg('not a diagram')).toBe('not a diagram');
  });
});
