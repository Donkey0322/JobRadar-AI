import { promises as fs } from "node:fs";
import path from "node:path";

import type { Job } from "@/types";

import { getJobKey } from "@/modules/ats/job-key";
import {
  loadBatchQueue,
  loadInflightBatches,
  saveBatchQueue,
  saveInflightBatches,
} from "@/modules/posting/batch";
import { BatchFailures } from "@/modules/posting/batch/failures";
import { PendingResults } from "@/modules/posting/batch/results";
import { forgetWorkIds } from "@/modules/posting/batch/work";
import { readJsonFile } from "@/store/json";
import { BATCH_PATH } from "@/store/paths";

const CANCELLED_PATH = path.join(BATCH_PATH, "cancelled.json");

function isEnoent(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT");
}

function workIdOf(job: Job): string | undefined {
  const value = (job as Job & { workId?: unknown }).workId;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

type CancelledWork = { workIds: string[]; keys: string[] };

function parseCancelled(parsed: unknown): CancelledWork {
  if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) {
    return { workIds: parsed, keys: [] };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid batch cancellation file: ${CANCELLED_PATH}`);
  }

  const record = parsed as { workIds?: unknown; keys?: unknown };
  if (
    !Array.isArray(record.workIds) ||
    !Array.isArray(record.keys) ||
    record.workIds.some((item) => typeof item !== "string") ||
    record.keys.some((item) => typeof item !== "string")
  ) {
    throw new Error(`Invalid batch cancellation file: ${CANCELLED_PATH}`);
  }

  return { workIds: record.workIds, keys: record.keys };
}

export async function loadCancelledWork(): Promise<{ workIds: Set<string>; keys: Set<string> }> {
  try {
    const parsed = await readJsonFile<unknown>(CANCELLED_PATH);
    const file = parseCancelled(parsed);
    return { workIds: new Set(file.workIds), keys: new Set(file.keys) };
  } catch (error) {
    if (isEnoent(error)) return { workIds: new Set(), keys: new Set() };
    throw error;
  }
}

async function saveCancelled(workIds: Set<string>, keys: Set<string>) {
  await fs.mkdir(BATCH_PATH, { recursive: true });
  const temporary = path.join(BATCH_PATH, `.cancelled.${process.pid}.tmp`);
  const body: CancelledWork = { workIds: [...workIds].sort(), keys: [...keys].sort() };
  try {
    await fs.writeFile(temporary, `${JSON.stringify(body, null, 2)}\n`, "utf8");
    await fs.rename(temporary, CANCELLED_PATH);
  } catch (error) {
    await fs.rm(temporary, { force: true });
    throw error;
  }
}

/** Drop this round's queue, inflight, results, and failures so a late result cannot return. */
export async function cancelBatchWork(
  links: readonly string[],
  extraWorkIds: readonly string[] = []
): Promise<void> {
  const keys = new Set(links.map((link) => getJobKey(link)));
  if (keys.size === 0 && extraWorkIds.length === 0) return;

  const cancelled = await loadCancelledWork();
  for (const key of keys) cancelled.keys.add(key);
  for (const workId of extraWorkIds) {
    if (workId.length > 0) cancelled.workIds.add(workId);
  }

  const removed = await forgetWorkIds(keys);
  for (const workId of removed.values()) cancelled.workIds.add(workId);

  const queue = await loadBatchQueue();
  const kept = queue.filter((job) => {
    if (!keys.has(getJobKey(job.link))) return true;
    const workId = workIdOf(job);
    if (workId) cancelled.workIds.add(workId);
    return false;
  });
  if (kept.length !== queue.length) await saveBatchQueue(kept);

  const inflight = await loadInflightBatches();
  const nextInflight = [];

  for (const batch of inflight) {
    const jobs = batch.jobs.filter((job) => {
      if (!keys.has(getJobKey(job.link))) return true;
      const workId = workIdOf(job);
      if (workId) cancelled.workIds.add(workId);
      return false;
    });
    if (jobs.length > 0) nextInflight.push({ ...batch, jobs });
  }

  await saveInflightBatches(nextInflight);

  const results = await PendingResults.load();
  for (const result of results.list()) {
    if (!keys.has(result.key)) continue;
    const workId = workIdOf(result.job);
    if (workId) cancelled.workIds.add(workId);
  }
  results.remove(keys);
  await results.save();

  const failures = await BatchFailures.load();
  for (const key of keys) failures.clear(key);
  await failures.save();
  await saveCancelled(cancelled.workIds, cancelled.keys);
}
