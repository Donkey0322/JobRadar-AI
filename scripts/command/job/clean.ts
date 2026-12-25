import { setMaxListeners } from "node:events";
import pLimit from "p-limit";

import { GREEN_CHECKMARK, RED_CROSS } from "@/constants/log";

import type { JDFetchResult, JDFetchStatus } from "@/modules/posting/jd";
import type { Company, Opportunity } from "@/types";

import { recordStage } from "../../github/summary";
import { renderBuildProgress } from "../../utils/progress";

import { dedupeStored as deduplicate } from "./dedup";

import { classifyATS } from "@/modules/ats/classify";
import { groupUrlsByKey } from "@/modules/ats/job-key";
import { buildCompanyList, companyKey, groupUrlsByCompanyKey } from "@/modules/employer/build";
import { checkUrlsAgainstListing } from "@/modules/employer/liveness";
import { dropStaleExpiredOpportunities, syncExpiredFlags } from "@/modules/opportunity/dedup";
import { Posting } from "@/modules/posting";
import {
  HttpStatusCode,
  isRetryableJDFetch,
  JD_FETCH_ERROR,
  NETWORK_ERROR_CODE,
} from "@/modules/posting/jd";
import {
  greenhouseSlugRequestCount,
  runWithGreenhouseSlugCache,
} from "@/modules/posting/jd/greenhouse";
import * as store from "@/store";
import { logger } from "@/utils/logger";

/**
 * Drop dead posting URLs from data/urls.json and refresh opportunity expiry.
 *
 * urls.json is the seen set. Discovery treats a posting as new when its URL is
 * missing, so a link is removed only after a check shows the posting is gone.
 *
 * 1. An employer listing page can confirm many URLs at once. Each company hands
 *    its unconfirmed URLs to the JD pool as soon as that listing finishes.
 * 2. URLs the listing did not confirm are checked by fetching the job description.
 *    Permission errors, rate limits, server errors, timeouts, and synthetic
 *    "no data" results keep the URL. Only a final HTTP 404 or 410 from the
 *    posting itself removes it.
 *
 * A URL left unchecked is kept and counted as skipped. That happens when Workday
 * keeps answering 429, when another host stays unreachable or rate limited, and
 * when the run reaches its time budget. Each lets the run save what it did confirm
 * instead of being cancelled with nothing written.
 *
 * Every stored URL is checked, including ones whose opportunity title no longer
 * matches the target config. That mismatch does not remove the URL. Expiry is
 * updated only for opportunities that still match. Expired rows last seen more
 * than 90 days ago are removed; active rows stay regardless of age.
 */

// Node's fetch adds a `terminated` listener per redirect; Workday chains exceed the default of 10.
setMaxListeners(32);

// Workday rejects bursts. Each host runs one request at a time, and a 429 pauses
// later requests to that host. Other boards share eight JD slots. A non-Workday
// retry frees its slot before the backoff, then queues the next attempt again. The
// whole host waits out that backoff, then one URL tries it before the rest go on.
const LISTING_OTHER_CONCURRENCY = 12;
const LISTING_WORKDAY_CONCURRENCY = 6;
const JD_OTHER_CONCURRENCY = 8;
const JD_WORKDAY_CONCURRENCY = 3;
/** Slots for the one URL that tries a failed host, so it neither waits behind the whole queue nor holds it up. */
const JD_PROBE_CONCURRENCY = 4;
const WORKDAY_HOST_CONCURRENCY = 1;
const WORKDAY_JD_GAP_MS = 100;
const MAX_RETRIES = 6;
const INITIAL_DELAY_MS = 2000;
const MAX_DELAY_MS = 60_000;
const FETCH_TIMEOUT_MS = 5 * 60 * 1000;
const LISTING_TIMEOUT_MS = 2 * 60 * 1000;
/** Workday limits by caller, not only by host. This many URLs in a row that end in 429 stop its JD checks. */
const WORKDAY_BLOCKED_LIMIT = 6;
/** A failed connection can hold a slot for ten seconds, so a URL gets fewer tries than after a 429. */
const MAX_NETWORK_RETRIES = 2;
/**
 * Rounds of failures in a row, with no answer in between, that end a non-Workday host's JD checks.
 * Requests that were already running when a round failed belong to that round.
 */
const HOST_NETWORK_ROUNDS = 3;
const HOST_RATE_LIMIT_ROUNDS = 8;
/** One URL that never loads must not end the checks of a host that works. */
const HOST_FAILED_URLS = 3;
/**
 * Hosts asked one URL at a time, with this gap. Amazon shows a robot check after about 200 quick
 * jobs. At this pace 236 in a row passed.
 */
const PACED_HOST_GAP_MS = new Map([
  ["amazon.jobs", 700],
  ["www.amazon.jobs", 700],
]);
/** Stop new checks here. The maintenance job is cancelled at 120 minutes and still has to save and push. */
const CLEAN_BUDGET_MS = 90 * 60 * 1000;
/** Non-TTY runs log on this interval. The line has no mixed-cost ETA. */
const CLEAN_PROGRESS_INTERVAL_MS = 30_000;
const SYNTHETIC_NOT_FOUND = JD_FETCH_ERROR.noData().desc;

type FetchKind = "listing" | "jd";

const listingOtherLimit = pLimit(LISTING_OTHER_CONCURRENCY);
const listingWorkdayLimit = pLimit(LISTING_WORKDAY_CONCURRENCY);
const jdOtherLimit = pLimit(JD_OTHER_CONCURRENCY);
const jdProbeLimit = pLimit(JD_PROBE_CONCURRENCY);
const jdWorkdayLimit = pLimit(JD_WORKDAY_CONCURRENCY);
const workdayHostLimits = new Map<string, ReturnType<typeof pLimit>>();
const hostCooldownUntil = new Map<string, number>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface Runtime {
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  random: () => number;
}

function getWorkdayHostLimit(host: string) {
  let limit = workdayHostLimits.get(host);
  if (!limit) {
    limit = pLimit(WORKDAY_HOST_CONCURRENCY);
    workdayHostLimits.set(host, limit);
  }
  return limit;
}

async function waitForHostCooldown(host: string, runtime: Runtime) {
  const remaining = (hostCooldownUntil.get(host) ?? 0) - runtime.now();
  if (remaining > 0) {
    await runtime.sleep(remaining);
  }
}

function extendHostCooldown(host: string, ms: number, runtime: Runtime) {
  hostCooldownUntil.set(host, Math.max(hostCooldownUntil.get(host) ?? 0, runtime.now() + ms));
}

function retryDelay(status: JDFetchStatus, delay: number) {
  return Math.min(MAX_DELAY_MS, Math.max(delay, status.retryAfterMs ?? 0));
}

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "invalid";
  }
}

function isWorkdayUrl(url: string): boolean {
  try {
    return classifyATS(new URL(url)) === "workday";
  } catch {
    return false;
  }
}

/** getRawJD only reads the link. The other posting fields are unused. */
function fetchRawJD(url: string, signal: AbortSignal): Promise<JDFetchResult> {
  return Posting.from({
    company: "",
    role: "",
    link: url,
    location: "",
  }).getRawJD(signal);
}

interface TimeSink {
  add(part: "queueMs" | "busyMs" | "backoffMs", ms: number): void;
}

/**
 * Run one fetch under the pool that matches its board. The slot is free when this promise settles.
 * Queue time is the wait for a pool slot. Host cooldown and the Workday JD gap are backoff, not busy time.
 * Non-Workday JD calls this once per attempt and waits for its retry outside the pool.
 * Once `stopped` is true the task still runs, to record the skip, without a cooldown or gap.
 */
function runLimited<T>(
  url: string,
  kind: FetchKind,
  task: () => Promise<T>,
  runtime: Runtime,
  sink: TimeSink,
  stopped: () => boolean,
  jdPool = jdOtherLimit
): Promise<T> {
  const queuedAt = runtime.now();
  const markQueue = () => {
    sink.add("queueMs", Math.max(0, runtime.now() - queuedAt));
  };

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    markQueue();
    return task();
  }

  const workday = classifyATS(parsed) === "workday";
  const host = parsed.hostname;

  if (!workday) {
    return (kind === "listing" ? listingOtherLimit : jdPool)(async () => {
      markQueue();
      return task();
    });
  }

  const pool = kind === "listing" ? listingWorkdayLimit : jdWorkdayLimit;
  return getWorkdayHostLimit(host)(() =>
    pool(async () => {
      markQueue();
      if (stopped()) return task();
      const coolStart = runtime.now();
      await waitForHostCooldown(host, runtime);
      sink.add("backoffMs", Math.max(0, runtime.now() - coolStart));
      const result = await task();
      if (kind === "jd" && !stopped()) {
        const gapStart = runtime.now();
        await runtime.sleep(WORKDAY_JD_GAP_MS);
        sink.add("backoffMs", Math.max(0, runtime.now() - gapStart));
      }
      return result;
    })
  );
}

/** Opportunities whose titles still match the target config. The rest are not written back. */
function targetedOpportunities(opportunities: readonly Opportunity[]): Opportunity[] {
  return opportunities.filter((opportunity) => Posting.from(opportunity).isTarget());
}

export type JdLiveness = "live" | "gone" | "unknown";

/**
 * The status is the final getRawJD result, after HTML fallback.
 * HTTP 404 and 410 remove a URL only when they are that response's own status.
 * `noData` is a synthetic 404 (empty body, soft-closed page, or a redirect off
 * the job) and stays. Permission blocks, 429, 5xx, network errors, timeouts,
 * unparseable URLs, and other 4xx such as an ATS 422 stay as well.
 */
export function classifyJdFetch(status: JDFetchStatus): JdLiveness {
  if (status.code >= 200 && status.code < 300) return "live";

  const explicitRemoval =
    (status.code === HttpStatusCode.NOT_FOUND || status.code === HttpStatusCode.GONE) &&
    status.desc !== SYNTHETIC_NOT_FOUND;

  return explicitRemoval ? "gone" : "unknown";
}

/**
 * Bucket a kept unknown from structured status fields.
 * A timeout message with no `failure` tag stays a network error. An unmatched status is `other`.
 */
export function unknownReason(status: JDFetchStatus): UnknownReason {
  if (status.code === HttpStatusCode.TOO_MANY_REQUESTS) return "429";
  if (status.code === HttpStatusCode.REQUEST_TIMEOUT || status.failure === "timeout") return "timeout";
  if (status.failure === "closed" || status.failure === "invalid") return "closed-or-unparsed";
  if (status.code === NETWORK_ERROR_CODE) return "network";
  if (status.code === HttpStatusCode.UNAUTHORIZED || status.code === HttpStatusCode.FORBIDDEN) {
    return "401/403";
  }
  if (status.code >= 500 && status.code < 600) return "5xx";
  if (status.code === HttpStatusCode.NOT_FOUND && status.desc === SYNTHETIC_NOT_FOUND) {
    return "closed-or-unparsed";
  }
  return "other";
}

function blankPhase(): CleanPhaseTime {
  return { queueMs: 0, busyMs: 0, backoffMs: 0 };
}

function blankReasons(): CleanUnknownReasons {
  return {
    "429": 0,
    timeout: 0,
    network: 0,
    "401/403": 0,
    "5xx": 0,
    "closed-or-unparsed": 0,
    other: 0,
  };
}

function atsOf(url: string): string {
  try {
    return classifyATS(new URL(url));
  } catch {
    return "none";
  }
}

export interface CleanProgress {
  completed: number;
  total: number;
  companiesDone: number;
  companiesTotal: number;
  /** Queued for a JD slot, including a non-Workday attempt that is ready to run again. */
  jdPending: number;
  /** Inside `fetchJd`. For Workday this also covers the in-slot retry wait. */
  jdActive: number;
  /** Non-Workday URLs waiting out a retry with the slot released. */
  jdBackoff: number;
  retries: number;
  unknown: number;
  /** Kept without a check, after the Workday block or the time budget. Not part of `unknown`. */
  skipped: number;
  elapsedMs: number;
}

export interface CleanReport {
  urls: string[];
  dropped: string[];
  elapsedMs: number;
  /**
   * Listing pages reported by the default one-request collector and by Workday,
   * Eightfold, Phenom, and Apple. Other board overrides do not report each page.
   */
  listingPages: number;
  listingHits: number;
  /**
   * Calls into fetchJd, including retries. Not a total HTTP count: one attempt
   * can still request the ATS API and then the HTML fallback.
   */
  jdAttempts: number;
  retries: number;
  unknown: number;
  /** Kept without a final answer because the run stopped checking them. */
  skipped: number;
  workdayBlocked: boolean;
  budgetReached: boolean;
  slugRequests: number;
  byAts: CleanAtsStats[];
  unknownReasons: CleanUnknownReasons;
  slowestCompanies: CleanSlowSource[];
  slowestHosts: CleanSlowSource[];
  blockedHosts: CleanBlockedHost[];
  /** Hosts with the most unknown results, to tell a blocked host from closed jobs. */
  unknownHosts: CleanUnknownHost[];
  /** Sums of parallel work are not wall-clock `elapsedMs`. */
  timingNote: string;
  /** Which ATS and host each count uses. */
  attribution: string;
}

export interface CleanPhaseTime {
  queueMs: number;
  busyMs: number;
  backoffMs: number;
}

export interface CleanAtsStats {
  ats: string;
  urls: number;
  listingHits: number;
  jdAttempts: number;
  retries: number;
  unknown: number;
  listing: CleanPhaseTime;
  jd: CleanPhaseTime;
}

export const UNKNOWN_REASONS = [
  "429",
  "timeout",
  "network",
  "401/403",
  "5xx",
  "closed-or-unparsed",
  "other",
] as const;

export type UnknownReason = (typeof UNKNOWN_REASONS)[number];

export type CleanUnknownReasons = Record<UnknownReason, number>;

export interface CleanSlowSource {
  company?: string;
  host: string;
  /** queueMs + busyMs + backoffMs. This is accumulated parallel time, not wall-clock elapsed. */
  accumulatedMs: number;
  queueMs: number;
  busyMs: number;
  backoffMs: number;
  retries: number;
  unknown: number;
}

const PARALLEL_TIME_NOTE =
  "queueMs, busyMs, and backoffMs sum parallel work. They are not wall-clock elapsedMs.";
const ATTRIBUTION_NOTE =
  "urls, listingHits, jdAttempts, retries, and unknown follow the stored URL. listing queueMs, busyMs, and backoffMs follow company.ats and the hostname of company.page. jd queueMs, busyMs, and backoffMs follow the stored URL.";
const SLOWEST_LIMIT = 10;

export interface CleanBlockedHost {
  host: string;
  reason: "429" | "network";
  /** URLs kept without any attempt after the host was given up. */
  skipped: number;
}

export interface CleanUnknownHost {
  host: string;
  unknown: number;
  reasons: Partial<CleanUnknownReasons>;
}

/** JD checks of one non-Workday host. */
interface HostGate {
  /** Rounds of failures since the last answer. */
  rounds: number;
  /** Changes with each round, so requests of the same round count once. */
  round: number;
  failedUrls: Set<string>;
  /** Set while the host waits out a backoff. */
  pause: Promise<void> | null;
  /** Set while one URL tries a host that failed. The others wait for it. */
  probe: Promise<void> | null;
  blocked: CleanBlockedHost | null;
  /** Set for a paced host, which does not use the shared JD slots. */
  turn: ReturnType<typeof pLimit> | null;
}

export interface CleanHooks {
  checkListing?: typeof checkUrlsAgainstListing;
  fetchJd?: (url: string, signal: AbortSignal) => Promise<JDFetchResult>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  random?: () => number;
  onProgress?: (progress: CleanProgress) => void;
  listingTimeoutMs?: number;
  fetchTimeoutMs?: number;
  budgetMs?: number;
  /** Company order, and URL order in a company. A real run shuffles, so one that stops early does not always skip the same ones. */
  order?: <T>(items: T[]) => T[];
}

function formatElapsed(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0s";
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  if (minutes <= 0) return `${seconds}s`;
  return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
}

/** Counts and elapsed only. Listing and JD have different costs, so this line has no ETA. */
export function formatCleanStatus(progress: CleanProgress): string {
  return [
    `clean ${progress.completed}/${progress.total}`,
    `companies ${progress.companiesDone}/${progress.companiesTotal}`,
    `jd waiting ${progress.jdPending}`,
    `active ${progress.jdActive}`,
    `backoff ${progress.jdBackoff}`,
    `retries ${progress.retries}`,
    `unknown ${progress.unknown}`,
    `skipped ${progress.skipped}`,
    formatElapsed(progress.elapsedMs),
  ].join(" ");
}

interface ResolvedHooks {
  checkListing: typeof checkUrlsAgainstListing;
  fetchJd: (url: string, signal: AbortSignal) => Promise<JDFetchResult>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  random: () => number;
  onProgress?: (progress: CleanProgress) => void;
  listingTimeoutMs: number;
  fetchTimeoutMs: number;
  budgetMs: number;
  order: <T>(items: T[]) => T[];
}

async function runCleanBody(
  urls: readonly string[],
  companies: readonly Company[],
  hooks: ResolvedHooks
): Promise<CleanReport> {
  hostCooldownUntil.clear();

  const unique = [...new Set(urls)];
  const input = new Set(unique);
  const companiesByKey = new Map(companies.map((company) => [companyKey(company), company]));
  const urlsByCompany = groupUrlsByCompanyKey(unique);
  const runtime: Runtime = { sleep: hooks.sleep, now: hooks.now, random: hooks.random };
  const started = hooks.now();

  const dropped = new Set<string>();
  const finished = new Set<string>();
  let completed = 0;
  let companiesDone = 0;
  let jdPending = 0;
  let jdActive = 0;
  let jdBackoff = 0;
  let retries = 0;
  let unknown = 0;
  let skipped = 0;
  let workdayBlockedInARow = 0;
  let workdayBlocked = false;
  let budgetReached = false;
  let listingHits = 0;
  let listingPages = 0;
  let jdAttempts = 0;
  const companiesTotal = urlsByCompany.size;
  const reasons = blankReasons();

  interface AtsMutable extends Omit<CleanAtsStats, "ats" | "listing" | "jd"> {
    listing: CleanPhaseTime;
    jd: CleanPhaseTime;
  }
  interface SourceMutable {
    label: string;
    hosts: Set<string>;
    queueMs: number;
    busyMs: number;
    backoffMs: number;
    retries: number;
    unknown: number;
  }

  const atsRows = new Map<string, AtsMutable>();
  const companyRows = new Map<string, SourceMutable>();
  const hostRows = new Map<string, SourceMutable>();

  const atsRow = (ats: string): AtsMutable => {
    let row = atsRows.get(ats);
    if (!row) {
      row = {
        urls: 0,
        listingHits: 0,
        jdAttempts: 0,
        retries: 0,
        unknown: 0,
        listing: blankPhase(),
        jd: blankPhase(),
      };
      atsRows.set(ats, row);
    }
    return row;
  };

  const sourceRow = (rows: Map<string, SourceMutable>, key: string, label: string): SourceMutable => {
    let row = rows.get(key);
    if (!row) {
      row = { label, hosts: new Set(), queueMs: 0, busyMs: 0, backoffMs: 0, retries: 0, unknown: 0 };
      rows.set(key, row);
    }
    return row;
  };

  const companyLabel = (key: string): string => {
    const company = companiesByKey.get(key);
    return company?.name ? `${company.name} (${key})` : key;
  };

  const touch = (url: string, key: string) => {
    const host = hostnameOf(url);
    const company = sourceRow(companyRows, key, companyLabel(key));
    company.hosts.add(host);
    return { ats: atsOf(url), host, company, hostRow: sourceRow(hostRows, host, host) };
  };

  for (const url of unique) {
    atsRow(atsOf(url)).urls++;
  }

  const addTime = (kind: FetchKind, part: keyof CleanPhaseTime, ms: number, url: string, key: string) => {
    if (!(ms > 0)) return;
    const noted = touch(url, key);
    atsRow(noted.ats)[kind][part] += ms;
    noted.company[part] += ms;
    noted.hostRow[part] += ms;
  };

  const addListingTime = (company: Company, key: string, part: keyof CleanPhaseTime, ms: number) => {
    if (!(ms > 0)) return;
    const host = hostnameOf(company.page);
    atsRow(company.ats).listing[part] += ms;
    const row = sourceRow(companyRows, key, companyLabel(key));
    row.hosts.add(host);
    row[part] += ms;
    sourceRow(hostRows, host, host)[part] += ms;
  };

  const listingSink = (company: Company, key: string): TimeSink => ({
    add(part, ms) {
      addListingTime(company, key, part, ms);
    },
  });

  const sinkFor = (kind: FetchKind, url: string, key: string): TimeSink => ({
    add(part, ms) {
      addTime(kind, part, ms, url, key);
    },
  });

  const countRetry = (url: string, key: string) => {
    retries++;
    const noted = touch(url, key);
    atsRow(noted.ats).retries++;
    noted.company.retries++;
    noted.hostRow.retries++;
  };

  const unknownByHost = new Map<string, Partial<CleanUnknownReasons>>();
  const countUnknown = (url: string, key: string, reason: UnknownReason) => {
    unknown++;
    const hostReasons = unknownByHost.get(hostnameOf(url)) ?? {};
    hostReasons[reason] = (hostReasons[reason] ?? 0) + 1;
    unknownByHost.set(hostnameOf(url), hostReasons);
    const noted = touch(url, key);
    atsRow(noted.ats).unknown++;
    noted.company.unknown++;
    noted.hostRow.unknown++;
    reasons[reason]++;
  };

  const outOfTime = (): boolean => {
    if (!budgetReached && hooks.now() - started >= hooks.budgetMs) budgetReached = true;
    return budgetReached;
  };
  const workdayStopped = (): boolean => outOfTime() || workdayBlocked;

  /** Only a URL that used every retry counts, so one short limit does not stop the board. */
  const noteWorkdayResult = (error: JDFetchStatus) => {
    if (error.code !== HttpStatusCode.TOO_MANY_REQUESTS) {
      workdayBlockedInARow = 0;
      return;
    }
    workdayBlockedInARow++;
    if (workdayBlockedInARow >= WORKDAY_BLOCKED_LIMIT) workdayBlocked = true;
  };

  const progress = (): CleanProgress => ({
    completed,
    total: unique.length,
    companiesDone,
    companiesTotal,
    jdPending,
    jdActive,
    jdBackoff,
    retries,
    unknown,
    skipped,
    elapsedMs: hooks.now() - started,
  });

  const emit = (event: "company" | "url" | "done") => {
    const current = progress();
    hooks.onProgress?.(current);
    if (process.stdout.isTTY) {
      process.stdout.write(`\r${formatCleanStatus(current)}   `);
      if (event === "done") process.stdout.write("\n");
      return;
    }
    if (event === "done") console.log(formatCleanStatus(current));
  };

  const stopProgress = startNonTtyProgress(() => {
    console.log(formatCleanStatus(progress()));
  });

  const finish = (url: string) => {
    if (!input.has(url) || finished.has(url)) return;
    finished.add(url);
    completed++;
    emit("url");
  };

  const fetchAttempt = async (url: string, sink: TimeSink): Promise<JDFetchResult> => {
    jdAttempts++;
    atsRow(atsOf(url)).jdAttempts++;
    const busyStart = runtime.now();
    try {
      return await hooks.fetchJd(url, AbortSignal.timeout(hooks.fetchTimeoutMs));
    } finally {
      sink.add("busyMs", Math.max(0, runtime.now() - busyStart));
    }
  };

  const waitToRetry = async (
    url: string,
    key: string,
    status: JDFetchStatus,
    delay: number,
    sink: TimeSink
  ): Promise<number> => {
    countRetry(url, key);
    emit("url");
    const wait = retryDelay(status, delay);
    extendHostCooldown(hostnameOf(url), wait, runtime);
    const backoffStart = runtime.now();
    await runtime.sleep(wait + Math.floor(runtime.random() * 250));
    sink.add("backoffMs", Math.max(0, runtime.now() - backoffStart));
    return delay * 2;
  };

  const applyOutcome = (url: string, key: string, error: JDFetchStatus) => {
    const outcome = classifyJdFetch(error);
    if (outcome === "gone") dropped.add(url);
    else if (outcome === "unknown") countUnknown(url, key, unknownReason(error));
  };

  const failJd = (url: string, key: string, error: unknown) => {
    countUnknown(url, key, "other");
    console.error({ url, err: error }, `${RED_CROSS} Error fetching JD`);
  };

  /** Workday keeps the host slot through the retry wait and the JD gap. Null means the run stopped first. */
  const fetchWithRetry = async (
    url: string,
    key: string,
    sink: TimeSink
  ): Promise<JDFetchResult | null> => {
    let delay = INITIAL_DELAY_MS;
    let result = await fetchAttempt(url, sink);
    for (let attemptNumber = 0; attemptNumber < MAX_RETRIES && isRetryableJDFetch(result.error); attemptNumber++) {
      if (workdayStopped()) return null;
      delay = await waitToRetry(url, key, result.error, delay, sink);
      if (workdayStopped()) return null;
      result = await fetchAttempt(url, sink);
    }
    return result;
  };

  const confirmJd = async (url: string, key: string, sink: TimeSink): Promise<void> => {
    jdPending = Math.max(0, jdPending - 1);
    if (workdayStopped()) {
      skipped++;
      finish(url);
      return;
    }
    jdActive++;
    emit("url");
    try {
      const result = await fetchWithRetry(url, key, sink);
      if (result) {
        noteWorkdayResult(result.error);
        applyOutcome(url, key, result.error);
      } else {
        skipped++;
      }
    } catch (error) {
      failJd(url, key, error);
    } finally {
      jdActive = Math.max(0, jdActive - 1);
      finish(url);
    }
  };

  const gates = new Map<string, HostGate>();
  const gateFor = (host: string): HostGate => {
    let gate = gates.get(host);
    if (!gate) {
      gate = {
        rounds: 0,
        round: 0,
        failedUrls: new Set(),
        pause: null,
        probe: null,
        blocked: null,
        turn: PACED_HOST_GAP_MS.has(host) ? pLimit(1) : null,
      };
      gates.set(host, gate);
    }
    return gate;
  };

  /** Wait until the host may be asked. Null means it was given up. Call `done` after the attempt. */
  const enterHost = async (gate: HostGate): Promise<{ probe: boolean; done: () => void } | null> => {
    while (!gate.blocked && !outOfTime()) {
      const waiting = gate.pause ?? gate.probe;
      if (waiting) {
        await waiting;
        continue;
      }
      if (gate.rounds === 0) return { probe: false, done: () => {} };

      let release = () => {};
      const probe = new Promise<void>((resolve) => {
        release = resolve;
      });
      gate.probe = probe;
      return {
        probe: true,
        done: () => {
          if (gate.probe === probe) gate.probe = null;
          release();
        },
      };
    }
    return null;
  };

  /** Record one attempt that started in `round`. Enough rounds of failures end the host's checks. */
  const noteHostResult = (gate: HostGate, url: string, round: number, error: JDFetchStatus) => {
    if (!isRetryableJDFetch(error)) {
      gate.rounds = 0;
      gate.failedUrls.clear();
      return;
    }

    gate.failedUrls.add(url);
    if (round === gate.round) {
      gate.round++;
      gate.rounds++;
    }
    const rateLimited = error.code === HttpStatusCode.TOO_MANY_REQUESTS;
    const limit = rateLimited ? HOST_RATE_LIMIT_ROUNDS : HOST_NETWORK_ROUNDS;
    if (gate.rounds >= limit && gate.failedUrls.size >= HOST_FAILED_URLS) {
      gate.blocked ??= { host: hostnameOf(url), reason: rateLimited ? "429" : "network", skipped: 0 };
    }
  };

  /**
   * The pool wraps one fetch. A retryable result leaves the slot, waits, then queues again.
   * The URL stays unfinished until that later attempt returns a final result.
   */
  const confirmOtherJd = async (url: string, key: string, sink: TimeSink): Promise<void> => {
    const host = hostnameOf(url);
    const gate = gateFor(host);
    let last: JDFetchStatus | null = null;
    let probing = false;
    let endProbe = () => {};

    const attempt = async (): Promise<JDFetchResult | "stopped" | "wait"> => {
      if (outOfTime() || gate.blocked) return "stopped";
      // The host failed while this URL was queued for a slot.
      if (gate.rounds > 0 && !probing) return "wait";
      jdPending = Math.max(0, jdPending - 1);
      jdActive++;
      emit("url");
      const { round } = gate;
      try {
        const result = await fetchAttempt(url, sink);
        noteHostResult(gate, url, round, result.error);
        return result;
      } finally {
        jdActive = Math.max(0, jdActive - 1);
      }
    };

    const enterAndAttempt = async () => {
      const entry = await enterHost(gate);
      if (!entry) return "stopped";
      probing = entry.probe;
      endProbe = entry.done;
      const pool = gate.turn ? pLimit(1) : probing ? jdProbeLimit : jdOtherLimit;
      return runLimited(url, "jd", attempt, runtime, sink, outOfTime, pool);
    };

    const pacedAttempt = async () => {
      const result = await enterAndAttempt();
      if (typeof result !== "string") await runtime.sleep(PACED_HOST_GAP_MS.get(host) ?? 0);
      return result;
    };

    try {
      for (let attemptNumber = 0; ; ) {
        const result = await (gate.turn ? gate.turn(pacedAttempt) : enterAndAttempt());

        if (result === "wait") continue;

        if (result === "stopped") {
          jdPending = Math.max(0, jdPending - 1);
          if (gate.blocked && last) {
            applyOutcome(url, key, last);
            return;
          }
          if (gate.blocked) gate.blocked.skipped++;
          skipped++;
          return;
        }

        const { error } = result;
        const retryLimit = error.code === NETWORK_ERROR_CODE ? MAX_NETWORK_RETRIES : MAX_RETRIES;
        if (attemptNumber >= retryLimit || !isRetryableJDFetch(error) || gate.blocked) {
          applyOutcome(url, key, error);
          return;
        }

        attemptNumber++;
        last = error;
        jdBackoff++;
        try {
          const delay = INITIAL_DELAY_MS * 2 ** Math.max(0, gate.rounds - 1);
          const pause: Promise<void> = waitToRetry(url, key, error, delay, sink).then(() => {
            if (gate.pause === pause) gate.pause = null;
          });
          // Set the pause before the probe ends, so no other URL starts in between.
          gate.pause = pause;
          endProbe();
          await pause;
        } finally {
          jdBackoff = Math.max(0, jdBackoff - 1);
        }
        jdPending++;
        emit("url");
      }
    } catch (error) {
      failJd(url, key, error);
    } finally {
      endProbe();
      finish(url);
    }
  };

  const queueJd = (key: string, companyUrls: readonly string[], jdTasks: Promise<void>[]) => {
    const pending = companyUrls.filter((url) => input.has(url) && !finished.has(url));
    if (pending.length === 0) return;

    jdPending += pending.length;
    emit("url");
    for (const url of hooks.order(pending)) {
      const sink = sinkFor("jd", url, key);
      jdTasks.push(
        isWorkdayUrl(url)
          ? runLimited(url, "jd", () => confirmJd(url, key, sink), runtime, sink, workdayStopped)
          : confirmOtherJd(url, key, sink)
      );
    }
  };

  const jdTasks: Promise<void>[] = [];

  try {
    await Promise.all(
      hooks.order(Array.from(urlsByCompany.entries())).map(async ([key, companyUrls]) => {
        const first = companyUrls[0];
        let result: { listed: string[]; unverified: string[] } = {
          listed: [],
          unverified: [...companyUrls],
        };

        try {
          if (first) {
            const company = companiesByKey.get(key);
            // The stored URL still selects the pool and host lock. Listing time follows the board that runs.
            const sink: TimeSink = company?.page
              ? listingSink(company, key)
              : { add() {} };
            result = await runLimited(
              first,
              "listing",
              async () => {
                if (!company?.page || outOfTime()) return { listed: [], unverified: [...companyUrls] };
                const busyStart = runtime.now();
                try {
                  return await hooks.checkListing(
                    company,
                    companyUrls,
                    AbortSignal.timeout(hooks.listingTimeoutMs),
                    {
                      onPage: () => {
                        listingPages++;
                      },
                    }
                  );
                } finally {
                  sink.add("busyMs", Math.max(0, runtime.now() - busyStart));
                }
              },
              runtime,
              sink,
              outOfTime
            );
          }
        } catch (error) {
          console.error({ companyKey: key, err: error }, `${RED_CROSS} Error fetching listing`);
          result = { listed: [], unverified: [...companyUrls] };
        }

        for (const url of result.listed) {
          if (!input.has(url) || finished.has(url)) continue;
          listingHits++;
          atsRow(atsOf(url)).listingHits++;
          finish(url);
        }

        companiesDone++;
        queueJd(key, result.unverified, jdTasks);
        emit("company");
      })
    );

    await Promise.all(jdTasks);

    for (const url of unique) {
      if (!finished.has(url) && !dropped.has(url)) finish(url);
    }

    emit("done");

    const kept = unique.filter((url) => !dropped.has(url));
    const rank = (rows: Iterable<SourceMutable>, includeCompany: boolean): CleanSlowSource[] =>
      [...rows]
        .map((row) => ({
          ...(includeCompany ? { company: row.label, host: [...row.hosts].sort().join(",") } : { host: row.label }),
          accumulatedMs: row.queueMs + row.busyMs + row.backoffMs,
          queueMs: row.queueMs,
          busyMs: row.busyMs,
          backoffMs: row.backoffMs,
          retries: row.retries,
          unknown: row.unknown,
        }))
        .filter((row) => row.accumulatedMs > 0 || row.retries > 0 || row.unknown > 0)
        .sort((a, b) => {
          const nameA = "company" in a ? a.company : a.host;
          const nameB = "company" in b ? b.company : b.host;
          return b.accumulatedMs - a.accumulatedMs || b.busyMs - a.busyMs || nameA.localeCompare(nameB);
        })
        .slice(0, SLOWEST_LIMIT);

    const report: CleanReport = {
      urls: kept,
      dropped: unique.filter((url) => dropped.has(url)),
      elapsedMs: hooks.now() - started,
      listingPages,
      listingHits,
      jdAttempts,
      retries,
      unknown,
      skipped,
      workdayBlocked,
      budgetReached,
      slugRequests: greenhouseSlugRequestCount(),
      byAts: [...atsRows.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([ats, row]) => ({ ats, ...row })),
      unknownReasons: reasons,
      slowestCompanies: rank(companyRows.values(), true),
      slowestHosts: rank(hostRows.values(), false),
      blockedHosts: [...gates.values()]
        .flatMap((gate) => (gate.blocked ? [gate.blocked] : []))
        .sort((a, b) => b.skipped - a.skipped || a.host.localeCompare(b.host)),
      unknownHosts: [...unknownByHost]
        .map(([host, counts]) => ({
          host,
          unknown: Object.values(counts).reduce((sum, count) => sum + count, 0),
          reasons: counts,
        }))
        .sort((a, b) => b.unknown - a.unknown || a.host.localeCompare(b.host))
        .slice(0, SLOWEST_LIMIT),
      timingNote: PARALLEL_TIME_NOTE,
      attribution: ATTRIBUTION_NOTE,
    };

    console.log(
      `${GREEN_CHECKMARK} Clean measured\n${JSON.stringify(
        {
          elapsedMs: report.elapsedMs,
          listingPages: report.listingPages,
          listingHits: report.listingHits,
          jdAttempts: report.jdAttempts,
          retries: report.retries,
          unknown: report.unknown,
          skipped: report.skipped,
          workdayBlocked: report.workdayBlocked,
          budgetReached: report.budgetReached,
          dropped: report.dropped.length,
          kept: report.urls.length,
          slugRequests: report.slugRequests,
          byAts: report.byAts,
          unknownReasons: report.unknownReasons,
          slowestCompanies: report.slowestCompanies,
          slowestHosts: report.slowestHosts,
          blockedHosts: report.blockedHosts,
          unknownHosts: report.unknownHosts,
          timingNote: report.timingNote,
          attribution: report.attribution,
        },
        null,
        2
      )}`
    );

    return report;
  } finally {
    stopProgress();
  }
}

/** Log the current counts on a fixed interval. Cleared when the run settles. */
function startNonTtyProgress(log: () => void): () => void {
  if (process.stdout.isTTY) return () => {};

  const timer = setInterval(log, CLEAN_PROGRESS_INTERVAL_MS);
  if (typeof timer === "object" && timer !== null && "unref" in timer) timer.unref();
  return () => clearInterval(timer);
}

export async function runClean(input: {
  urls: readonly string[];
  companies: readonly Company[];
  hooks?: CleanHooks;
}): Promise<CleanReport> {
  return runWithGreenhouseSlugCache(() =>
    runCleanBody(input.urls, input.companies, {
      checkListing: input.hooks?.checkListing ?? checkUrlsAgainstListing,
      fetchJd: input.hooks?.fetchJd ?? fetchRawJD,
      sleep: input.hooks?.sleep ?? sleep,
      now: input.hooks?.now ?? Date.now,
      random: input.hooks?.random ?? Math.random,
      onProgress: input.hooks?.onProgress,
      listingTimeoutMs: input.hooks?.listingTimeoutMs ?? LISTING_TIMEOUT_MS,
      fetchTimeoutMs: input.hooks?.fetchTimeoutMs ?? FETCH_TIMEOUT_MS,
      budgetMs: input.hooks?.budgetMs ?? CLEAN_BUDGET_MS,
      order: input.hooks?.order ?? ((items) => items),
    })
  );
}

function shuffled<T>(items: T[]): T[] {
  const next = [...items];
  for (let i = next.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [next[i], next[j]] = [next[j]!, next[i]!];
  }
  return next;
}

async function main() {
  try {
    await deduplicate();

    const storedUrls = Array.from(await store.urls.load());
    const targeted = targetedOpportunities(await store.opportunities.load());
    const companies = await store.companies.load();
    const report = await runClean({ urls: storedUrls, companies, hooks: { order: shuffled } });

    await store.urls.save(new Set(report.urls));

    const synced = syncExpiredFlags(targeted, groupUrlsByKey(report.urls));
    const opportunities = dropStaleExpiredOpportunities(synced);

    console.log(
      { opportunities: opportunities.length, staleExpired: synced.length - opportunities.length },
      `${GREEN_CHECKMARK} Pruned stale expired opportunities`
    );

    await store.opportunities.replace(opportunities);
    recordStage({
      stage: "maintenance",
      task: "clean",
      status: "success",
      kept: report.urls.length,
      dropped: report.dropped.length,
      unknown: report.unknown,
      skipped: report.skipped,
      retries: report.retries,
      elapsedMs: report.elapsedMs,
      saved: "complete",
    });

    return report.urls;
  } catch (error) {
    recordStage({
      stage: "maintenance",
      task: "clean",
      status: "failed",
      reason: "clean failed",
      saved: "unknown",
    });
    throw error;
  }
}

export async function cleanUrls() {
  logger.level = "silent";
  const urls = await main();
  await buildCompanyList(urls, renderBuildProgress);
  return urls;
}
