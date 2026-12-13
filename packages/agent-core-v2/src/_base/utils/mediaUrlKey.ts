import { createHash } from 'node:crypto';

export function mediaUrlDigest(url: string): string {
  if (/^sha256:[a-f0-9]{64}$/.test(url)) return url;
  return `sha256:${createHash('sha256').update(url).digest('hex')}`;
}

export function mediaUrlKey(url: string): string {
  return url.length <= 256 && !/^data:/i.test(url) ? url : mediaUrlDigest(url);
}
