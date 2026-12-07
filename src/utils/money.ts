/**
 * Safe integer-paise money arithmetic utilities.
 * Avoids IEEE-754 floating-point rounding errors in financial calculations.
 */

export function toPaise(amount: number | string | { toString(): string }): number {
  const num = typeof amount === "number" ? amount : Number(amount.toString());
  if (!Number.isFinite(num)) {
    throw new Error(`Invalid monetary amount: ${String(amount)}`);
  }
  return Math.round(num * 100);
}

export function fromPaise(paise: number): number {
  return Number((Math.round(paise) / 100).toFixed(2));
}

export function addMoney(a: number | string | { toString(): string }, b: number | string | { toString(): string }): number {
  return fromPaise(toPaise(a) + toPaise(b));
}

export function subtractMoney(a: number | string | { toString(): string }, b: number | string | { toString(): string }): number {
  return fromPaise(toPaise(a) - toPaise(b));
}

export function multiplyMoney(amount: number | string | { toString(): string }, factor: number): number {
  return fromPaise(Math.round(toPaise(amount) * factor));
}

export function calculateTaxPaise(taxablePaise: number, taxRatePercent: number): number {
  return Math.round((taxablePaise * taxRatePercent) / 100);
}

export function calculateProrationPaise(
  priceDifferencePaise: number,
  remainingMs: number,
  totalPeriodMs: number,
): number {
  if (totalPeriodMs <= 0 || remainingMs <= 0) return 0;
  const ratio = Math.min(1, remainingMs / totalPeriodMs);
  return Math.round(priceDifferencePaise * ratio);
}
