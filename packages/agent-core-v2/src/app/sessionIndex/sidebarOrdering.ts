type OrderedUnit = { readonly sortText?: string; readonly sortAt: number; readonly typedUnitId: string };
type Member = { readonly createdAt: number; readonly id: string };

export function compareUnits(
  a: OrderedUnit,
  b: OrderedUnit,
  sort: 'updated_desc' | 'created_desc' | 'title',
): number {
  if (sort === 'title') {
    const at = a.sortText ?? '';
    const bt = b.sortText ?? '';
    if (at !== bt) return at < bt ? -1 : 1;
  }
  if (a.sortAt !== b.sortAt) return b.sortAt - a.sortAt;
  return a.typedUnitId < b.typedUnitId ? 1 : a.typedUnitId > b.typedUnitId ? -1 : 0;
}

export function compareDeterministicMember(a: Member, b: Member): number {
  const aCreated = a.createdAt > 0 ? a.createdAt : Number.MAX_SAFE_INTEGER;
  const bCreated = b.createdAt > 0 ? b.createdAt : Number.MAX_SAFE_INTEGER;
  if (aCreated !== bCreated) return aCreated - bCreated;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
