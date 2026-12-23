import type { Country } from "@/constants/country";
import type { JobCategory } from "@/constants/job-category";
import type { Season } from "@/constants/season";

/** Parsed by AI from the job description. */
export interface JD {
  citizenship: boolean | null;
  sponsorship: boolean | null;
  qualifications: string[] | null;
  /** Every country the job can be based in, primary first. */
  countries: Country[];
  /** One place per entry in `countries`, in the same order, joined by "; ". */
  location: string | null;
  category: JobCategory;
  // None for entry level, mid level, and senior level, and when no season is found.
  season: Season;
}

export interface Job {
  company: string;
  role: string;
  link: string;
  location: string;

  // Listing countries. `jd.countries` are the countries parsed from the description.
  countries?: Country[];
  jd?: JD | null;
  /** First time this posting was accepted. Reopen replaces it with the confirmation time. */
  postedAt?: string;
  expired?: boolean;
  reopenedAt?: string;
  stop?: JobStop;
}

/**
 * Why public stopped before a JD was stored. Absent on older rows.
 * `gone` is an explicit HTTP 404 or 410. `exhausted` used the shared attempt
 * budget on a temporary failure. `undetermined` is anything else, including
 * 403, a synthetic 404, and a parse failure.
 */
export interface JobStop {
  reason: "gone" | "exhausted" | "undetermined";
  code: number;
  /** Producer signal. `closed` is a synthetic 404, not an HTTP 404. */
  failure?: "timeout" | "closed" | "invalid";
  at: string;
}

export type OpportunityStop = JobStop;

export interface Opportunity extends Job {
  postedAt: string;
  expired: boolean;
  reopenedAt?: string;
  stop?: JobStop;
}
