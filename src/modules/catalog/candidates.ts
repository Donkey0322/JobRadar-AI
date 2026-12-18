import type { JD } from "@/types/jobs";

import { getJobKey } from "@/modules/ats/job-key";

export interface CatalogRow {
  link: string;
  jd?: JD | null;
  expired?: boolean;
  reopenedAt?: string;
}

function usable(job: CatalogRow): boolean {
  return Boolean(job.jd?.country && job.jd.category);
}

/**
 * Jobs whose usable JD appears for the first time between two catalog snapshots.
 * Reopens, already-collected rows, and rows that only move between files are omitted.
 */
export function selectNotifyCandidates<T extends CatalogRow>(before: readonly T[], after: readonly T[]): T[] {
  const prior = new Map<string, T>();

  for (const job of before) {
    const key = getJobKey(job.link);
    if (!prior.has(key)) prior.set(key, job);
  }

  const seen = new Set<string>();
  const selected: T[] = [];

  for (const job of after) {
    const key = getJobKey(job.link);
    if (seen.has(key)) continue;
    seen.add(key);
    if (!usable(job) || job.reopenedAt || job.expired) continue;

    const previous = prior.get(key);
    if (!previous) {
      selected.push(job);
      continue;
    }

    if (previous.reopenedAt || previous.expired) continue;
    if (usable(previous)) continue;
    selected.push(job);
  }

  return selected;
}
