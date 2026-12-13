import { createHash } from 'node:crypto';

export function mediaUrlKey(url: string): string {
  if (url.length <= 256 && !/^data:/i.test(url)) return url;
  return `sha256:${createHash('sha256').update(url).digest('hex')}`;
}
