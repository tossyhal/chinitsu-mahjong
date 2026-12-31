export function validTileIds(value: unknown): value is readonly string[] {
  if (!Array.isArray(value) || value.length !== 36) return false;
  const ids = new Set<string>();
  for (const id of value) {
    if (typeof id !== "string" || !/^[0-9a-f]{32}$/i.test(id)) return false;
    ids.add(id.toLowerCase());
  }
  return ids.size === 36;
}
