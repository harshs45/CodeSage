// Harmless E2E fixture for Phase 3 Code Quality specialist verification (unused by runtime).

const MAX_INVOICE_TOTAL = 1000000;

function clampRoundedInvoiceTotal(
  subtotal: number,
  taxRate: number,
  feeCents: number
): number {
  const taxed = Math.round(subtotal * (1 + taxRate) * 100) / 100;
  const adjusted = taxed + feeCents / 100;
  if (!(adjusted > 0)) {
    return 0;
  }
  return Math.min(MAX_INVOICE_TOTAL, Math.round(adjusted * 100) / 100);
}

export function computeDomesticInvoiceTotal(
  subtotal: number,
  taxRate: number,
  feeCents: number
): number {
  return clampRoundedInvoiceTotal(subtotal, taxRate, feeCents);
}

export function computeInternationalInvoiceTotal(
  subtotal: number,
  taxRate: number,
  feeCents: number
): number {
  return clampRoundedInvoiceTotal(subtotal, taxRate, feeCents);
}
