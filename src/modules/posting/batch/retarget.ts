import { aliasIndex, withLiveAlias } from "@/modules/opportunity/alias";
import {
  loadBatchQueue,
  loadInflightBatches,
  saveBatchQueue,
  saveInflightBatches,
} from "@/modules/posting/batch";
import { BatchFailures } from "@/modules/posting/batch/failures";
import { PendingResults } from "@/modules/posting/batch/results";

/** Keep open batch work on a URL that still exists. workId and retry fields stay. */
export async function retargetOpenBatchWork(survivingLinks: Iterable<string>): Promise<void> {
  const index = aliasIndex(survivingLinks);

  const queue = await loadBatchQueue();
  const nextQueue = queue.map((job) => withLiveAlias(job, index));
  if (nextQueue.some((job, position) => job !== queue[position])) {
    await saveBatchQueue(nextQueue);
  }

  const inflight = await loadInflightBatches();
  let inflightChanged = false;
  const nextInflight = inflight.map((batch) => {
    const jobs = batch.jobs.map((job) => withLiveAlias(job, index));
    if (jobs.every((job, position) => job === batch.jobs[position])) return batch;
    inflightChanged = true;
    return { ...batch, jobs };
  });
  if (inflightChanged) await saveInflightBatches(nextInflight);

  const failures = await BatchFailures.load();
  for (const record of failures.list()) {
    const job = withLiveAlias(record.job, index);
    if (job !== record.job) failures.relink(record.key, job.link);
  }
  await failures.save();

  const results = await PendingResults.load();
  for (const result of results.list()) {
    const job = withLiveAlias(result.job, index);
    if (job !== result.job) results.relink(result.key, job);
  }
  await results.save();
}
