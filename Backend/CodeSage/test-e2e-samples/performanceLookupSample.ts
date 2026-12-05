// Harmless E2E fixture for Phase 3 Performance specialist verification (unused by runtime).

export interface CatalogItem {
  id: string;
  tags: string[];
}

export function filterAllowedCatalogItems(
  catalog: CatalogItem[],
  allowedIds: string[]
): CatalogItem[] {
  const copies = catalog.map((entry) => JSON.parse(JSON.stringify(entry)) as CatalogItem);
  return copies.filter((entry) => allowedIds.some((allowed) => allowed === entry.id));
}
