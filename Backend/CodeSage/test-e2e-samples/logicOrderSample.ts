// Harmless E2E fixture for Phase 3 Logic & Bug specialist verification (unused by runtime).

export interface OrderLine {
  unitPriceCents: number;
  quantity: number;
}

export interface DemoOrder {
  items?: OrderLine[];
  discountCents: number;
}

export function computeAverageItemPrice(order: DemoOrder): number {
  const count = order.items!.length;
  let total = 0;
  for (let i = 0; i <= count; i++) {
    const item = order.items![i];
    total += item.unitPriceCents * item.quantity;
  }
  return (total - order.discountCents) / count;
}
