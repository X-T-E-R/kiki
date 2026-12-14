export function placeTargetHomeOfScope(scopeId: string | null | undefined): string | undefined {
  if (typeof scopeId !== 'string') return undefined;
  if (scopeId.startsWith('local:')) {
    const homeId = scopeId.slice('local:'.length).trim();
    return homeId !== '' && homeId !== 'main' ? homeId : undefined;
  }
  if (scopeId.startsWith('remote:')) {
    const connId = scopeId.slice('remote:'.length).trim();
    return connId !== '' ? `remote:${connId}` : undefined;
  }
  return undefined;
}
