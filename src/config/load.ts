import type { Country } from "@/constants/country";

import { type Config, ConfigSchema } from "./schema";

export type LoadedConfig = Config & { sender: { pass: string } };

export function loadConfig(
  raw: unknown,
  env: NodeJS.ProcessEnv = process.env
): { CONFIG: LoadedConfig; ALLOWED_COUNTRIES: Set<Country> } {
  const parsedConfig = ConfigSchema.parse(raw);

  const CONFIG: LoadedConfig = {
    target: parsedConfig.target,
    dashboard: parsedConfig.dashboard,
    upstream: parsedConfig.upstream,
    ai: parsedConfig.ai,
    sender: {
      host: parsedConfig.sender.host,
      port: Number(parsedConfig.sender.port),
      user: parsedConfig.sender.user,
      pass: env.SMTP_PASS ?? "",
      email: parsedConfig.sender.email,
    },
    receiver: parsedConfig.receiver,
  };

  const ALLOWED_COUNTRIES = new Set(CONFIG.target.countries);

  return { CONFIG, ALLOWED_COUNTRIES };
}

/** An empty list accepts known countries. Unknown locations always require opt-in. */
export function allowsCountry(country: Country, config: Config): boolean {
  const { countries } = config.target;
  return countries.length === 0 ? country !== "Unsure" : countries.includes(country);
}

/** The listed countries this config accepts, in their listed order. */
export function allowedCountries(listed: readonly Country[], config: Config): Country[] {
  return listed.filter((country) => allowsCountry(country, config));
}
