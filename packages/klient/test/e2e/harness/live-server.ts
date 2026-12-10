export function liveServerToken(url: string): string | undefined {
  const endpoint = process.env['KIKI_SERVER_URL'];
  const token = process.env['KIKI_SERVER_E2E_TOKEN'];
  if (!endpoint || !token) return undefined;
  return new URL(url.replace(/^ws/u, 'http')).origin === new URL(endpoint).origin ? token : undefined;
}

export const liveServerFetch: typeof fetch = (input, init) => {
  const token = liveServerToken(input instanceof Request ? input.url : String(input));
  if (!token) return fetch(input, init);
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  if (!headers.has('authorization')) headers.set('authorization', `Bearer ${token}`);
  return fetch(input, { ...init, headers });
};
