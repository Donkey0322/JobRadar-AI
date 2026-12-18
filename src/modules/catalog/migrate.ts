import type { Opportunity } from "@/types";

import { getJobKey } from "@/modules/ats/job-key";
import { inferReopenedKeys } from "@/modules/opportunity/reopen";

export interface MigrationReport {
  sourceRows: number;
  uniqueKeys: number;
  duplicateKeys: string[];
  expired: number;
  stopped: number;
  missingJd: number;
  reopened: number;
  notifyCandidates: number;
}

export function migrateOpportunities(rows: readonly (Opportunity & { id?: number })[]): {
  jobs: Opportunity[];
  report: MigrationReport;
} {
  const reopened = inferReopenedKeys(rows);
  const seen = new Set<string>();
  const jobs: Opportunity[] = [];
  const duplicateKeys: string[] = [];
  let expired = 0;
  let stopped = 0;
  let missingJd = 0;

  for (const row of rows) {
    const key = getJobKey(row.link);
    if (seen.has(key)) {
      duplicateKeys.push(key);
      continue;
    }
    seen.add(key);

    const { id: _id, ...rest } = row;
    const job: Opportunity = {
      ...rest,
      jd: row.jd ?? null,
      postedAt: row.postedAt,
      expired: row.expired,
    };

    if (reopened.has(key)) {
      job.reopenedAt = row.postedAt;
    }

    if (job.expired) expired += 1;
    if (job.stop) stopped += 1;
    if (!job.jd) missingJd += 1;
    jobs.push(job);
  }

  return {
    jobs,
    report: {
      sourceRows: rows.length,
      uniqueKeys: jobs.length,
      duplicateKeys,
      expired,
      stopped,
      missingJd,
      reopened: jobs.filter((job) => job.reopenedAt).length,
      notifyCandidates: 0,
    },
  };
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);

  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, canonical(item)])
    );
  }

  return value;
}

/** True when every key maps to the same catalog row, independent of file order. */
export function sameMigratedCatalog(
  current: readonly { link: string }[],
  migrated: readonly { link: string }[]
): boolean {
  if (current.length !== migrated.length) return false;

  const rows = new Map<string, string>();

  for (const job of current) {
    const key = getJobKey(job.link);
    if (rows.has(key)) return false;
    rows.set(key, JSON.stringify(canonical(job)));
  }

  if (rows.size !== migrated.length) return false;

  return migrated.every((job) => rows.get(getJobKey(job.link)) === JSON.stringify(canonical(job)));
}
