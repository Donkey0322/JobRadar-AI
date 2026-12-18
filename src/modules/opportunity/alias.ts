import { getJobKey } from "@/modules/ats/job-key";

/**
 * Keep one catalog row per key. A removed URL is rewritten to a surviving alias.
 * The row is dropped only when that key has no URL left.
 */
export interface AliasIndex {
  links: Set<string>;
  firstByKey: Map<string, string>;
}

export function aliasIndex(links: Iterable<string>): AliasIndex {
  const live = new Set<string>();
  const firstByKey = new Map<string, string>();

  for (const link of links) {
    live.add(link);
    const key = getJobKey(link);
    if (!firstByKey.has(key)) firstByKey.set(key, link);
  }

  return { links: live, firstByKey };
}

/** Point a stored job at a URL that is still known. Other fields stay put. */
export function withLiveAlias<T extends { link: string }>(job: T, index: AliasIndex): T {
  if (index.links.has(job.link)) return job;
  const next = index.firstByKey.get(getJobKey(job.link));
  if (!next || next === job.link) return job;
  return { ...job, link: next };
}

export function retainAliasRows<T extends { link: string }>(
  rows: readonly T[],
  removed: ReadonlySet<string>,
  survivingLinks: Iterable<string>
): T[] {
  const index = aliasIndex(survivingLinks);
  const removedKeys = new Set<string>();

  for (const link of removed) removedKeys.add(getJobKey(link));

  const kept: T[] = [];
  const seen = new Set<string>();

  for (const row of rows) {
    const key = getJobKey(row.link);
    if (seen.has(key)) continue;

    const survivor = index.firstByKey.get(key);

    if (survivor) {
      if (!removedKeys.has(key)) {
        kept.push(row);
        seen.add(key);
        continue;
      }

      kept.push(index.links.has(row.link) ? row : { ...row, link: survivor });
      seen.add(key);
      continue;
    }

    if (removedKeys.has(key)) continue;

    kept.push(row);
    seen.add(key);
  }

  return kept;
}
