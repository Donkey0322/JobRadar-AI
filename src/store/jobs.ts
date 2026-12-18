import { promises as fs } from "node:fs";

import type { Job, Opportunity } from "@/types";

import { readCatalogDirectory, writeCatalogDirectory } from "@/modules/catalog/files";
import {
  ARCHIVE_PATH,
  JOB_ARCHIVE_CHUNK,
  JOB_CATALOG_ARCHIVE_PATH,
  JOBS_JSON_PATH,
  OPPORTUNITIES_PATH,
  OPPORTUNITY_ARCHIVE_CHUNK,
} from "@/store/paths";
import {
  appendNdjsonPartitions,
  listArchiveParts,
  loadNdjsonPartitions,
  writeNdjsonPartitions,
} from "@/utils/ndjson-archive";

function isEnoent(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT");
}

function withoutId(job: Job & { id?: number }): Job {
  const { id: _id, ...rest } = job;
  return rest;
}

/** The new catalog is active only after `jobs.json` or `archive/jobs` exists. */
export async function catalogIsActive(): Promise<boolean> {
  try {
    await fs.access(JOBS_JSON_PATH);
    return true;
  } catch (error) {
    if (!isEnoent(error)) throw error;
  }

  const parts = await listArchiveParts(JOB_CATALOG_ARCHIVE_PATH, "jobs");
  return parts.length > 0;
}

async function loadLegacy(): Promise<Job[]> {
  const rows = await loadNdjsonPartitions<Job & { id?: number }>(
    OPPORTUNITIES_PATH,
    ARCHIVE_PATH,
    "opportunities"
  );
  return rows.map(withoutId);
}

export async function loadJobs(): Promise<Job[]> {
  if (await catalogIsActive()) {
    const catalog = await readCatalogDirectory<Job>(JOBS_JSON_PATH, JOB_CATALOG_ARCHIVE_PATH);
    return catalog ?? [];
  }

  return loadLegacy();
}

export async function loadJobsInFileOrder(): Promise<Job[]> {
  return loadJobs();
}

async function writeLegacy(jobs: Job[], mode: "append" | "replace") {
  const rows = jobs.map(withoutId);

  if (mode === "append") {
    await appendNdjsonPartitions(
      OPPORTUNITIES_PATH,
      ARCHIVE_PATH,
      "opportunities",
      rows,
      OPPORTUNITY_ARCHIVE_CHUNK
    );
    return;
  }

  await writeNdjsonPartitions(
    OPPORTUNITIES_PATH,
    ARCHIVE_PATH,
    "opportunities",
    rows,
    OPPORTUNITY_ARCHIVE_CHUNK
  );
}

export async function appendJobs(jobs: Job[]) {
  if (jobs.length === 0) return;

  if (!(await catalogIsActive())) {
    await writeLegacy(jobs, "append");
    return;
  }

  const existing = (await readCatalogDirectory<Job>(JOBS_JSON_PATH, JOB_CATALOG_ARCHIVE_PATH)) ?? [];
  await writeCatalogDirectory(
    JOBS_JSON_PATH,
    JOB_CATALOG_ARCHIVE_PATH,
    [...existing, ...jobs.map(withoutId)],
    JOB_ARCHIVE_CHUNK
  );
}

export async function replaceJobs(jobs: Job[]) {
  if (!(await catalogIsActive())) {
    await writeLegacy(jobs, "replace");
    return;
  }

  await writeCatalogDirectory(
    JOBS_JSON_PATH,
    JOB_CATALOG_ARCHIVE_PATH,
    jobs.map(withoutId),
    JOB_ARCHIVE_CHUNK
  );
}

/** Migration is the only writer allowed to create the new catalog. */
export async function writeMigratedCatalog(jobs: Job[]) {
  await writeCatalogDirectory(
    JOBS_JSON_PATH,
    JOB_CATALOG_ARCHIVE_PATH,
    jobs.map(withoutId),
    JOB_ARCHIVE_CHUNK
  );
}

export const jobs = {
  load: loadJobs,
  loadInFileOrder: loadJobsInFileOrder,
  append: appendJobs,
  replace: replaceJobs,
};

export function toCatalogJob(job: Opportunity & { id?: number }): Opportunity {
  const next = withoutId(job) as Opportunity;
  return {
    ...next,
    jd: job.jd ?? null,
    postedAt: job.postedAt,
    expired: job.expired,
  };
}
