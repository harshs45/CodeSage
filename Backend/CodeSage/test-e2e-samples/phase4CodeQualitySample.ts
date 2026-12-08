// Temporary Phase 4 E2E Test 2 fixture for Code Quality annotation verification (unused by runtime).

export function computeDomesticInvoiceTotal(
  subtotal: number,
  taxRate: number,
  feeCents: number
): number {
  const taxed = Math.round(subtotal * (1 + taxRate) * 100) / 100;
  const adjusted = taxed + feeCents / 100;
  if (adjusted > 0) {
    if (adjusted < 1000000) {
      return Math.round(adjusted * 100) / 100;
    }
    return 1000000;
  }
  return 0;
}

export function computeInternationalInvoiceTotal(
  subtotal: number,
  taxRate: number,
  feeCents: number
): number {
  const taxed = Math.round(subtotal * (1 + taxRate) * 100) / 100;
  const adjusted = taxed + feeCents / 100;
  if (adjusted > 0) {
    if (adjusted < 1000000) {
      return Math.round(adjusted * 100) / 100;
    }
    return 1000000;
  }
  return 0;
}
