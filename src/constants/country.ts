export const COUNTRIES = [
  "USA",
  "Canada",
  "UK",
  "Germany",
  "Netherlands",
  "France",
  "Switzerland",
  "Sweden",
  "Denmark",
  "Norway",
  "Finland",
  "Ireland",
  "Poland",
  "Spain",
  "Italy",
  "Portugal",
  "Australia",
  "New Zealand",
  "Singapore",
  "Japan",
  "South Korea",
  "Taiwan",
  "Hong Kong",
  "India",
  "Remote",
  "Unsure",
  "Other",
] as const;

export type Country = (typeof COUNTRIES)[number];

/** Unique values in their given order. "Unsure" stays only when no place is known. */
export function normalizeCountries(countries: readonly Country[]): Country[] {
  const known = [...new Set(countries)].filter((country) => country !== "Unsure");
  return known.length > 0 ? known : ["Unsure"];
}

export default COUNTRIES;
