import { JobCategory } from "@/constants/job-category";

import { CONFIG, type Config } from "@/config";
import { escapeRegExp } from "@/utils/url";

const ENGINEERING_WORDS = [
  "dev",
  "develop",
  "developer",
  "development",
  "eng.",
  "engr",
  "engr.",
  "engineer",
  "engineering",
  "swe",
  "sde",
  "fde",
  "programmer",
  "researcher",
  "scientist",
  "analyst",
];

function cleanWords(words: readonly string[] | undefined) {
  return (words ?? []).map((word) => word.trim()).filter((word) => word.length > 0);
}

const INTERN_WORDS = ["intern", "internship", "co-op", "student"];

const ENTRY_LEVEL_WORDS = [
  "junior",
  "entry",
  "early-career",
  "new-grad",
  "new-graduate",
  "graduate",
  "1",
  "i",
  "amts",
  "l1",
  "l2",
];

const MID_LEVEL_WORDS = ["2", "ii", "mid-level"];

const SENIOR_LEVEL_WORDS = [
  "3",
  "iii",
  "senior",
  "sr.",
  "staff",
  "principal",
  "architect",
  "manager",
  "director",
  "distinguished",
  "lead",
  "head",
  "vp",
  "vice-president",
];

const NON_TECH_WORDS = [
  "recruiter",
  "sales",
  "marketing",
  "customer-success",
  "business-analyst",
  "finance",
  "account-executive",
  "operations",
  "program-manager",
  "product-marketing",
  "administrative",
  "support-specialist",
  "partner-manager",
];

/**
 * Whole-word, case-insensitive matchers.
 * A space and a hyphen are the same separator, so word lists use hyphens.
 * `new-grad` matches "new grad", "new-grad", and "newgrad".
 */
function buildPatterns(words: string[]) {
  return words.map((word) => {
    const escaped = escapeRegExp(word).replace(/[-\s]+/g, "[-\\s]*");

    return new RegExp(`(^|\\W)${escaped}($|\\W)`, "i");
  });
}

const ENGINEERING_PATTERNS = buildPatterns(ENGINEERING_WORDS);
type Target = Config["target"];

function compile(target: Target) {
  const priority = cleanWords(target.priorityKeywords);
  const domains = cleanWords(target.keywords ?? ["software", "swe", "fde"]);
  return {
    priority: buildPatterns(priority),
    domains: buildPatterns(domains),
    excluded: buildPatterns(cleanWords(target.excludeKeywords)),
  };
}

const patterns = new WeakMap<Target, ReturnType<typeof compile>>();

const INTERN_PATTERNS = buildPatterns(INTERN_WORDS);
const ENTRY_LEVEL_PATTERNS = buildPatterns(ENTRY_LEVEL_WORDS);
const MID_LEVEL_PATTERNS = buildPatterns(MID_LEVEL_WORDS);
const SENIOR_LEVEL_PATTERNS = buildPatterns(SENIOR_LEVEL_WORDS);

const NON_TECH_PATTERNS = buildPatterns(NON_TECH_WORDS);

function hasPattern(patterns: RegExp[], text: string) {
  return patterns.some((regex) => regex.test(text));
}

function normalize(title: string) {
  return title.toLowerCase().trim();
}

function isEngineering(title: string) {
  return hasPattern(ENGINEERING_PATTERNS, title);
}

function isTech(title: string, target: Target) {
  if (!isEngineering(title)) return false;
  let rules = patterns.get(target);
  if (!rules) {
    rules = compile(target);
    patterns.set(target, rules);
  }
  if (hasPattern(rules.priority, title)) return true;
  return !hasPattern(rules.excluded, title) && hasPattern(rules.domains, title);
}

function isNonTech(title: string) {
  return hasPattern(NON_TECH_PATTERNS, title);
}

function isIntern(title: string) {
  return hasPattern(INTERN_PATTERNS, title);
}

function isEntry(title: string) {
  return hasPattern(ENTRY_LEVEL_PATTERNS, title);
}

function isMid(title: string) {
  return hasPattern(MID_LEVEL_PATTERNS, title);
}

function isSenior(title: string) {
  return hasPattern(SENIOR_LEVEL_PATTERNS, title);
}

export function isTechIntern(title: string, target: Target = CONFIG.target) {
  const t = normalize(title);

  if (!isTech(t, target)) return false;
  if (isNonTech(t)) return false;

  return isIntern(t);
}

export function isTechEntryLevel(title: string, target: Target = CONFIG.target) {
  const t = normalize(title);

  if (!isTech(t, target)) return false;
  if (isNonTech(t)) return false;
  if (isIntern(t)) return false;
  if (isMid(t) || isSenior(t)) return false;

  return isEntry(t);
}

export function isTechMidLevel(title: string, target: Target = CONFIG.target) {
  const t = normalize(title);

  if (!isTech(t, target)) return false;
  if (isNonTech(t)) return false;
  if (isIntern(t)) return false;

  return isMid(t);
}

export function isTechSeniorLevel(title: string, target: Target = CONFIG.target) {
  const t = normalize(title);

  if (!isTech(t, target)) return false;
  if (isNonTech(t)) return false;
  if (isIntern(t)) return false;

  return isSenior(t);
}

/**
 * Target titles are queued for the provider batch API.
 */
export function shouldBatchAnalyze(title: string, target: Target = CONFIG.target) {
  return isNotifyCandidate(title, target);
}

/**
 * Tech role with no intern / entry / mid / senior signal in the title.
 * The JD determines the level for these titles.
 */
export function isUnspecifiedTechLevel(title: string, target: Target = CONFIG.target) {
  const t = normalize(title);

  if (!isTech(t, target)) return false;
  if (isNonTech(t)) return false;
  if (isIntern(t) || isEntry(t) || isMid(t) || isSenior(t)) return false;

  return true;
}

/**
 * Titles that can produce email notify: configured intern/full-time titles,
 * plus unspecified-level tech titles whose JD may later match config.
 */
export function isNotifyCandidate(title: string, target: Target = CONFIG.target) {
  return isNotifyTarget(title, target) || isUnspecifiedTechLevel(title, target);
}

/**
 * Listing / discovery filter.
 * Keep notify titles and unspecified-level tech titles.
 * Mid/senior stay off unless those categories are configured.
 */
export function isTarget(title: string, target: Target = CONFIG.target) {
  return isNotifyCandidate(title, target);
}

/**
 * Notification-priority heuristic from title + configured intern/full-time
 * categories. Only explicit level signals count; unspecified titles are not
 * treated as a match.
 */
export function isNotifyTarget(title: string, target: Target = CONFIG.target) {
  const status =
    (target.intern?.includes(JobCategory.SUMMER_INTERN) && isTechIntern(title, target)) ||
    (target.intern?.includes(JobCategory.OFF_SEASON_INTERN) && isTechIntern(title, target)) ||
    (target["full-time"]?.includes(JobCategory.ENTRY_LEVEL) && isTechEntryLevel(title, target)) ||
    (target["full-time"]?.includes(JobCategory.MID_LEVEL) && isTechMidLevel(title, target)) ||
    (target["full-time"]?.includes(JobCategory.SENIOR_LEVEL) && isTechSeniorLevel(title, target));

  return status ?? (!target.intern && !target["full-time"]);
}

function getDiscoveryLookbackDays() {
  const days = Number(process.env.DISCOVERY_LOOKBACK_DAYS ?? 2);

  return Number.isInteger(days) && days >= 1 && days <= 7 ? days : 1;
}

export function withinDays(date: string | number | undefined | null, days = 1) {
  if (date === "" || date === null || date === undefined) return false;

  const value =
    typeof date === "number"
      ? date < 1e12
        ? date * 1000
        : date
      : /^\d+$/.test(date)
        ? Number(date) < 1e12
          ? Number(date) * 1000
          : Number(date)
        : date;

  const parsedDate = new Date(value);

  if (Number.isNaN(parsedDate.getTime())) return false;

  const lookbackDays = Math.max(days, getDiscoveryLookbackDays());
  const daysAgo = new Date();
  daysAgo.setDate(daysAgo.getDate() - lookbackDays);

  return parsedDate >= daysAgo;
}
