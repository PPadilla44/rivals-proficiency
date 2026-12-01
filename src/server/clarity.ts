/**
 * Where Clarity is not loaded. The European Economic Area, the UK and Switzerland need a consent signal before
 * Clarity may set cookies, and this site has no consent banner, so those visitors are simply not recorded.
 */
const NO_CLARITY = new Set([
  "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU", "IE", "IT", "LV", "LT", "LU", "MT", "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE", // EU
  "IS", "LI", "NO", // rest of the EEA
  "GB", "CH",
]);

/** True only when the country is known and outside those regions. An unknown country is treated as not allowed. */
export function clarityAllowedCountry(country: string | null | undefined): boolean {
  const c = country?.trim().toUpperCase();
  return !!c && /^[A-Z]{2}$/.test(c) && c !== "XX" && !NO_CLARITY.has(c);
}
