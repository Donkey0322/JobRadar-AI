import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { JD, Job } from "@/types";

const paths = await vi.hoisted(async () => {
  const nodeOs = await import("node:os");
  const nodePath = await import("node:path");
  const { mkdtemp } = await import("node:fs/promises");
  const root = await mkdtemp(nodePath.join(nodeOs.tmpdir(), "jobradar-work-round-"));
  return { root };
});

vi.mock("@/store/paths", async () => {
  const nodePath = await import("node:path");
  const data = () => nodePath.join(paths.root, "data");
  return {
    get DATA_PATH() {
      return data();
    },
    get URLS_PATH() {
      return nodePath.join(data(), "urls.json");
    },
    get JOB_PATH() {
      return nodePath.join(data(), "jobs.ndjson");
    },
    get JOBS_JSON_PATH() {
      return nodePath.join(data(), "jobs.json");
    },
    get OPPORTUNITIES_PATH() {
      return nodePath.join(data(), "opportunities.ndjson");
    },
    get ARCHIVE_PATH() {
      return nodePath.join(data(), "archive");
    },
    get JOB_CATALOG_ARCHIVE_PATH() {
      return nodePath.join(data(), "archive", "jobs");
    },
    get COMPANY_PATH() {
      return nodePath.join(data(), "company.json");
    },
    get ERROR_LOG_PATH() {
      return nodePath.join(data(), "discover-errors.log");
    },
    get BATCH_PATH() {
      return nodePath.join(data(), "batch");
    },
    get BATCH_QUEUE_PATH() {
      return nodePath.join(data(), "batch", "queue.ndjson");
    },
    get BATCH_INFLIGHT_PATH() {
      return nodePath.join(data(), "batch", "inflight.json");
    },
    get BATCH_FAILURES_PATH() {
      return nodePath.join(data(), "batch", "failures.ndjson");
    },
    get BATCH_RESULTS_PATH() {
      return nodePath.join(data(), "batch", "results.ndjson");
    },
    JOB_ARCHIVE_CHUNK: 5000,
    OPPORTUNITY_ARCHIVE_CHUNK: 5000,
  };
});

vi.mock("@/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { persistAnalyzedJobs } from "../index";

import { selectNotifyCandidates } from "@/modules/catalog/candidates";
import { enqueueBatchJobs, loadBatchQueue, saveInflightBatches } from "@/modules/posting/batch";
import { cancelBatchWork } from "@/modules/posting/batch/cancel";
import { jobs } from "@/store";

const jd = {
  citizenship: false,
  sponsorship: true,
  qualifications: ["TypeScript"],
  countries: ["USA"],
  location: "Austin, TX",
  category: "entry level",
  season: "None",
} as JD;

const job: Job = {
  company: "Acme",
  role: "Junior Software Engineer",
  link: "https://boards.greenhouse.io/acme/jobs/2",
  location: "Austin, TX",
  postedAt: "2026-03-01T00:00:00.000Z",
};

describe("batch work rounds", () => {
  afterEach(async () => {
    await rm(path.join(paths.root, "data"), { recursive: true, force: true });
  });

  it("drops a late result from the deleted round and keeps the new round", async () => {
    await mkdir(path.join(paths.root, "data", "batch"), { recursive: true });
    await enqueueBatchJobs([job]);
    const first = await loadBatchQueue();
    const firstId = (first[0] as { workId?: string }).workId;
    expect(firstId).toEqual(expect.any(String));

    await saveInflightBatches([
      {
        name: "batches/old",
        submittedAt: "2026-03-01T00:00:00.000Z",
        phase: "screen",
        jobs: first,
      },
    ]);
    await cancelBatchWork([job.link]);
    await enqueueBatchJobs([job]);
    const second = await loadBatchQueue();
    const secondId = (second[0] as { workId?: string }).workId;
    expect(secondId).toEqual(expect.any(String));
    expect(secondId).not.toBe(firstId);

    const stale = await persistAnalyzedJobs([
      { job: { ...job, workId: firstId } as Job, jd, cost: 0.01 },
    ]);
    const anonymous = await persistAnalyzedJobs([{ job, jd, cost: 0.01 }]);
    expect(stale.count).toBe(0);
    expect(anonymous.count).toBe(0);
    expect(await jobs.load()).toEqual([]);
    expect(selectNotifyCandidates([], await jobs.load())).toEqual([]);

    const fresh = await persistAnalyzedJobs([
      { job: { ...job, workId: secondId } as Job, jd, cost: 0.01 },
    ]);
    const stored = await jobs.load();
    expect(fresh.count).toBe(1);
    expect(stored).toHaveLength(1);
    expect(selectNotifyCandidates([], stored).map((item) => item.link)).toEqual([job.link]);
  });
});
