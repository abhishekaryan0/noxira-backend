/**
 * Normalize phone/mobile numbers consistently across customer provisioning
 * and authentication lookup.
 */
export function normalizeMobileForStorage(raw: string): string {
  const digits = raw.replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("91")) {
    return digits.slice(2);
  }
  if (digits.length === 11 && digits.startsWith("0")) {
    return digits.slice(1);
  }
  if (digits.length >= 10) {
    return digits;
  }
  return raw.trim();
}

/**
 * Build candidate mobile representations so login and duplicate checks
 * match regardless of whether the input includes +91, 91, spaces, or 10 digits.
 */
export function buildMobileLookupCandidates(raw: string): string[] {
  const trimmed = raw.trim();
  const digits = raw.replace(/\D/g, "");
  const last10 = digits.length >= 10 ? digits.slice(-10) : "";

  const candidates = new Set<string>();
  if (trimmed) candidates.add(trimmed);
  if (digits) candidates.add(digits);
  if (last10.length === 10) {
    candidates.add(last10);
    candidates.add(`91${last10}`);
    candidates.add(`+91${last10}`);
    candidates.add(`+91 ${last10}`);
    candidates.add(`0${last10}`);
  }
  return Array.from(candidates);
}
