import type { PostingAnalysisResult } from "./analysis/analyze";
import type { JDFetchResult } from "./jd";
import type { JD, Job } from "@/types";

import { analyzePosting, extractQualifications } from "./analysis/analyze";
import { parseStoredJD } from "./analysis/validation/ai";
import { createJDFetchSignal } from "./jd/signal";
import { fetchPostingJD } from "./jd";
import { isTarget, shouldBatchAnalyze, withinDays } from "./screening";

import { allowsCountry, CONFIG, type Config } from "@/config";
import { getJobKey, isKnownJob } from "@/modules/ats/job-key";
import { reopenFields, usableCatalogJd } from "@/modules/opportunity/reopen";
import { isAIEnabled } from "@/utils/ai/enabled";
import { logger } from "@/utils/logger";

export type PostingDate = string | number | null | undefined;

export class Posting implements Job {
  company: string;
  role: string;
  link: string;
  location: string;

  declare country?: Job["country"];
  declare jd?: JD | null;
  declare postedAt?: string;
  declare expired?: boolean;
  declare reopenedAt?: string;
  declare stop?: Job["stop"];

  #dates: PostingDate[];

  constructor(job: Job, dates: PostingDate | readonly PostingDate[] = []) {
    this.company = job.company.trim();
    this.role = job.role.trim();
    this.link = job.link;
    this.location = job.location;
    this.#dates = Array.isArray(dates) ? [...dates] : [dates];

    if (job.country !== undefined) this.country = job.country;
    if (job.jd !== undefined) this.jd = job.jd;
    if (job.postedAt !== undefined) this.postedAt = job.postedAt;
    if (job.expired !== undefined) this.expired = job.expired;
    if (job.reopenedAt !== undefined) this.reopenedAt = job.reopenedAt;
    if (job.stop !== undefined) this.stop = job.stop;
  }

  static from(job: Job, dates?: PostingDate | readonly PostingDate[]): Posting {
    if (job instanceof Posting && dates === undefined) return job;
    return new Posting(job, dates);
  }

  key(): string {
    return getJobKey(this.link);
  }

  isTarget(config: Config = CONFIG): boolean {
    return isTarget(this.role, config.target);
  }

  isKnown(knownKeys: ReadonlySet<string>): boolean {
    return isKnownJob(this.link, knownKeys);
  }

  isRecent(days = 1): boolean {
    return this.#dates.some((date) => withinDays(date, days));
  }

  shouldBatchAnalyze(config: Config = CONFIG): boolean {
    return shouldBatchAnalyze(this.role, config.target);
  }

  setJD(jd: JD | null): this {
    this.jd = jd;
    return this;
  }

  async getRawJD(signal: AbortSignal = createJDFetchSignal()): Promise<JDFetchResult> {
    return fetchPostingJD(this.link, signal);
  }

  async analyze(options: PostingAnalyzeOptions = {}): Promise<PostingAnalysisResult> {
    const fetched =
      options.fetched ?? (await this.getRawJD(options.signal ?? createJDFetchSignal()));
    const result = await analyzePosting(this.toJob(), fetched);
    this.setJD(result.jd);
    const added = await this.addQualifications(result.rawJD);

    return {
      ...result,
      jd: this.jd ?? null,
      cost: result.cost + added.cost,
    };
  }

  /**
   * Ask for qualifications when this screened posting still needs them.
   * A skipped call costs nothing. A failed extraction keeps the screened JD and
   * still returns the model cost.
   */
  async addQualifications(rawJD: string): Promise<{ cost: number }> {
    if (!this.jd || !this.needsQualifications()) {
      return { cost: 0 };
    }

    const qualificationResult = await extractQualifications(rawJD);

    if (qualificationResult.qualifications) {
      this.setJD({
        ...this.jd,
        qualifications: qualificationResult.qualifications,
      });
    }

    return { cost: qualificationResult.cost };
  }

  isEligible(config: Config = CONFIG): readonly [eligible: boolean, reason: string | null] {
    const jd = this.requireJD();
    const filters = config.target.filter;

    if (!allowsCountry(jd.country, config)) {
      return [false, `${jd.country} is not in the allowed countries`];
    }

    const allowedCategories = new Set([
      ...(config.target?.intern ?? []),
      ...(config.target?.["full-time"] ?? []),
    ]);

    if (jd.category && !allowedCategories.has(jd.category)) {
      return [false, `${jd.category} is not in the allowed categories`];
    }

    if (!filters) {
      return [true, null];
    }

    const rule = filters[jd.country];
    if (rule) {
      if (rule.allow_citizenship_required === false && jd.citizenship === true) {
        return [false, "citizenship is required"];
      }

      if (rule.allow_no_sponsorship === false && jd.sponsorship === false) {
        return [false, "sponsorship is not available"];
      }
    }

    return [true, null];
  }

  hasUsableJD(): boolean {
    return usableCatalogJd(this.jd);
  }

  hasValidJD(): boolean {
    return parseStoredJD(this.jd) !== null;
  }

  expire(): void {
    this.expired = true;
  }

  reopen(existing: Job, at: string): void {
    const fields = reopenFields(existing, at);
    this.postedAt = fields.postedAt;
    this.reopenedAt = fields.reopenedAt;
    this.expired = false;
    this.jd = fields.jd;
    if (!fields.batch) this.stop = undefined;
  }

  needsQualifications(config: Config = CONFIG): boolean {
    const jd = this.requireJD();
    if (this.expired || this.reopenedAt || jd.qualifications != null) return false;
    if (!config.ai.enabled || config.ai.qualifications === false) return false;
    // A manually supplied bare link has no title to screen.
    return this.role ? this.evaluate(config).action === "notify" : this.isEligible(config)[0];
  }

  evaluate(config: Config = CONFIG) {
    const [eligible, reason] = this.isEligible(config);

    if (!eligible) {
      return {
        action: "skip" as const,
        kind: "ineligible" as const,
        reason,
      };
    }

    if (!this.isTarget(config)) {
      return {
        action: "skip" as const,
        kind: "dashboard" as const,
        reason: null,
      };
    }

    return { action: "notify" as const, kind: null, reason: null };
  }

  toJob(): Job {
    const job: Job = {
      company: this.company,
      role: this.role,
      link: this.link,
      location: this.location,
    };

    if (this.country !== undefined) job.country = this.country;
    if (this.jd !== undefined) job.jd = this.jd;
    if (this.postedAt !== undefined) job.postedAt = this.postedAt;
    if (this.expired !== undefined) job.expired = this.expired;
    if (this.reopenedAt !== undefined) job.reopenedAt = this.reopenedAt;
    if (this.stop !== undefined) job.stop = this.stop;

    return job;
  }

  private requireJD(): JD {
    if (!this.jd) {
      throw new Error("Posting must be analyzed before checking eligibility");
    }

    return this.jd;
  }
}

export const LINK_ANALYSIS_TIMEOUT_MS = 5000;

export interface PostingAnalyzeOptions {
  fetched?: JDFetchResult;
  signal?: AbortSignal;
}

export async function analyzeLink(link: string): Promise<JD | null> {
  if (!isAIEnabled()) {
    logger.info({ url: link }, "⏭️ AI is disabled; skipping link analysis");
    return null;
  }

  const posting = Posting.from({
    company: "",
    role: "",
    link,
    location: "",
  });
  const result = await posting.analyze({
    signal: AbortSignal.timeout(LINK_ANALYSIS_TIMEOUT_MS),
  });
  return result.jd;
}
