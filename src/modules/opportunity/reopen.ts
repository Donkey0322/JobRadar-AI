import type { Job, Opportunity } from "@/types/jobs";

import { getJobKey } from "@/modules/ats/job-key";

export function usableCatalogJd(jd: Job["jd"]): jd is NonNullable<Job["jd"]> {
  return Boolean(jd?.countries?.length && jd.category);
}

/** Confirmation time and whether the stored JD can be reused. */
export function reopenFields(existing: Job, at: string): {
  postedAt: string;
  reopenedAt: string;
  expired: false;
  jd: Job["jd"];
  batch: boolean;
} {
  const jd = usableCatalogJd(existing.jd) ? existing.jd : null;
  return {
    postedAt: at,
    reopenedAt: at,
    expired: false,
    jd,
    batch: jd === null,
  };
}

/** Badge source after the catalog stores reopen explicitly. */
export function detectReopenedKeys(opportunities: Opportunity[]): Set<string> {
  const reopenedKeys = new Set<string>();

  for (const job of opportunities) {
    if (!job.expired && job.reopenedAt) reopenedKeys.add(getJobKey(job.link));
  }

  return reopenedKeys;
}

/**
 * Historical inference used only when filling `reopenedAt` during migration.
 * An active row whose `postedAt` is newer than a row appended after it was
 * updated in place.
 */
export function inferReopenedKeys(opportunities: readonly Opportunity[]): Set<string> {
  const reopenedKeys = new Set<string>();
  let minPostedAtToTheRight = Number.POSITIVE_INFINITY;

  for (let index = opportunities.length - 1; index >= 0; index--) {
    const job = opportunities[index]!;
    const postedAt = new Date(job.postedAt).getTime();

    if (!job.expired && !Number.isNaN(postedAt) && postedAt > minPostedAtToTheRight) {
      reopenedKeys.add(getJobKey(job.link));
    }

    if (!Number.isNaN(postedAt)) {
      minPostedAtToTheRight = Math.min(minPostedAtToTheRight, postedAt);
    }
  }

  return reopenedKeys;
}
