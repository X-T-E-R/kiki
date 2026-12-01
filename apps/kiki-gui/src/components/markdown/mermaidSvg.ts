/**
 * Preserve well-formed SVG. If a Mermaid HTML label makes the markup invalid
 * XML (for example, `<br>` or `&nbsp;`), parse it as HTML and serialize the SVG
 * element as XML for the image loader.
 */
export function toXmlSvg(svg: string): string {
  const parser = new DOMParser();
  if (parser.parseFromString(svg, 'image/svg+xml').querySelector('parsererror') === null) return svg;
  const parsed = parser.parseFromString(svg, 'text/html').querySelector('svg');
  return parsed === null ? svg : new XMLSerializer().serializeToString(parsed);
}
