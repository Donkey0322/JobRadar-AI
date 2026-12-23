import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { JD, Opportunity } from "@/types";
import type * as AI from "@/utils/ai";

import { CONFIG } from "@/config";

const paths = await vi.hoisted(async () => {
  const nodeOs = await import("node:os");
  const nodePath = await import("node:path");
  const { mkdtemp } = await import("node:fs/promises");
  const root = await mkdtemp(nodePath.join(nodeOs.tmpdir(), "jobradar-alias-live-"));
  return { root };
});

const provider = vi.hoisted(() => {
  const batches = new Map<
    string,
    {
      state: "succeeded";
      durationMs: number;
      results: Array<{ key: string; result: string; cost: number }>;
    }
  >();
  return {
    batches,
    submitBatch: vi.fn(),
    getBatch: vi.fn(async (name: string) => {
      const status = batches.get(name);
      if (!status) throw new Error(`Unknown batch ${name}`);
      return status;
    }),
    generate: vi.fn(),
  };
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

vi.mock("@/utils/ai", async (importOriginal) => {
  const actual = await importOriginal<typeof AI>();
  return {
    ...actual,
    getAIProvider: () => ({
      generate: provider.generate,
      validateModel: vi.fn(),
      submitBatch: provider.submitBatch,
      getBatch: provider.getBatch,
    }),
  };
});

vi.mock("@/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), level: "silent" },
}));

import { JobCategory } from "@/constants/job-category";

import { createSyncContext, persistAnalyzedJobs, processJobs } from "../../../ingest";
import { processBatchQueue } from "../../batch";
import { deleteUrls } from "../delete";

import { getJobKey } from "@/modules/ats/job-key";
import { selectNotifyCandidates } from "@/modules/catalog/candidates";
import { enqueueBatchJobs, loadBatchQueue } from "@/modules/posting/batch";
import { BatchFailures } from "@/modules/posting/batch/failures";
import { PendingResults } from "@/modules/posting/batch/results";
import { JD_FETCH_ERROR, JD_FETCH_OK } from "@/modules/posting/jd";
import { Posting } from "@/modules/posting/posting";
import { opportunities, urls } from "@/store";

const kept = "https://example.com/careers/job?gh_jid=2";
const removed = "https://boards.greenhouse.io/acme/jobs/2";
const postedAt = "2026-03-01T00:00:00.000Z";
const workId = "round-1";

const jd = {
  citizenship: false,
  sponsorship: true,
  qualifications: ["TypeScript"],
  countries: ["USA"],
  location: "Austin, TX",
  category: JobCategory.ENTRY_LEVEL,
  season: "None",
} as JD;

function listing(link: string): Opportunity {
  return {
    company: "Acme",
    role: "Junior Software Engineer",
    link,
    location: "Austin, TX",
    countries: ["USA"],
    postedAt,
    expired: false,
    jd,
  };
}

describe("alias batch and last-url delete", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await rm(path.join(paths.root, "data"), { recursive: true, force: true });
  });

  it("fetches the surviving alias after A is deleted", async () => {
    expect(getJobKey(removed)).toBe(getJobKey(kept));
    await mkdir(path.join(paths.root, "data"), { recursive: true });
    await urls.save(new Set([removed, kept]));
    await opportunities.replace([listing(removed)]);
    await enqueueBatchJobs([Object.assign(listing(removed), { workId })]);
    const failures = await BatchFailures.load();
    const recorded = failures.record(Object.assign(listing(removed), { workId }), {
      id: "fetch:old",
      at: postedAt,
      failure: { stage: "fetch", error: JD_FETCH_ERROR.http(429, "Too Many Requests") },
      cost: 0,
    });
    failures.finish(listing(removed));
    failures.markRetried([recorded.record]);
    await failures.save();
    const before = await opportunities.load();

    await deleteUrls({ links: [removed] });

    const queued = await loadBatchQueue();
    const retry = (await BatchFailures.load()).get(listing(kept));
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ link: kept, postedAt, workId });
    expect(retry).toMatchObject({
      status: "retrying",
      manualRetries: 1,
      job: { link: kept, postedAt, workId },
    });
    expect(retry?.attempts.map((attempt) => attempt.id)).toEqual(["fetch:old"]);
    expect(selectNotifyCandidates(before, await opportunities.load())).toEqual([]);

    const fetched: string[] = [];
    vi.spyOn(Posting.prototype, "getRawJD").mockImplementation(async function (this: Posting) {
      fetched.push(this.link);
      if (this.link === kept) return { jd: "Acme is hiring in Austin, TX.", error: JD_FETCH_OK };
      return { jd: null, error: JD_FETCH_ERROR.http(404, "Not Found") };
    });
    provider.submitBatch.mockImplementation(
      async (requests: Array<{ key: string; prompt: string }>) => {
        const name = `batches/${provider.batches.size + 1}`;
        const qualification = requests.some((request) =>
          request.prompt.includes("Extract qualifications only.")
        );
        provider.batches.set(name, {
          state: "succeeded",
          durationMs: 1,
          results: requests.map((request) => ({
            key: request.key,
            result: qualification
              ? JSON.stringify({ qualifications: ["TypeScript"] })
              : JSON.stringify({ ...jd, qualifications: null }),
            cost: 0.01,
          })),
        });
        return { name };
      }
    );

    await processBatchQueue(120_000, { pollIntervalMs: 1, sleep: async () => undefined });

    const after = await opportunities.load();
    expect({
      fetched,
      rows: after.map((row) => ({ link: row.link, expired: row.expired })),
    }).toEqual({
      fetched: [kept, kept],
      rows: [{ link: kept, expired: false }],
    });
    expect(selectNotifyCandidates(before, after)).toEqual([]);
  });

  it("keeps an expired row closed when its analysis finishes late", async () => {
    await mkdir(path.join(paths.root, "data"), { recursive: true });
    const expired = { ...listing(kept), expired: true, jd: null };
    await opportunities.replace([expired]);
    await persistAnalyzedJobs([{ job: listing(kept), jd, cost: 0 }]);
    const rows = await opportunities.load();
    expect(rows).toMatchObject([{ link: kept, expired: true, jd }]);
    expect(rows[0]?.reopenedAt).toBeUndefined();
    expect(selectNotifyCandidates([expired], rows)).toEqual([]);
  });

  it("only fetches qualifications for an imported screen and publishes it once", async () => {
    await mkdir(path.join(paths.root, "data"), { recursive: true });
    await urls.save(new Set([kept]));
    const cached = { ...listing(kept), jd: { ...jd, qualifications: null }, workId };
    await enqueueBatchJobs([cached]);
    expect((await loadBatchQueue())[0]).toMatchObject(cached);
    const raw = vi
      .spyOn(Posting.prototype, "getRawJD")
      .mockResolvedValue({ jd: "raw", error: JD_FETCH_OK });
    provider.submitBatch
      .mockClear()
      .mockImplementation(async (requests: Array<{ key: string; prompt: string }>) => {
        expect(requests).toHaveLength(1);
        expect(requests[0]?.prompt).toContain("Extract qualifications only.");
        const name = "batches/imported";
        provider.batches.set(name, {
          state: "succeeded",
          durationMs: 1,
          results: [
            {
              key: getJobKey(kept),
              result: JSON.stringify({ qualifications: ["TypeScript"] }),
              cost: 0.01,
            },
          ],
        });
        return { name };
      });
    await processBatchQueue(120_000, { wait: false });
    expect(await opportunities.load()).toEqual([]);
    await processBatchQueue(120_000, { wait: false });
    const rows = await opportunities.load();
    expect(rows).toMatchObject([{ link: kept, jd }]);
    expect(selectNotifyCandidates([], rows)).toHaveLength(1);
    await processBatchQueue(120_000, { wait: false });
    expect(selectNotifyCandidates(rows, await opportunities.load())).toEqual([]);
    expect(raw).toHaveBeenCalledTimes(1);
    expect(provider.submitBatch).toHaveBeenCalledTimes(1);
  });

  it("drops a catalog row stored under another URL when the last alias is deleted", async () => {
    // Company mapping looks for a Greenhouse board on the posting page.
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("", { status: 404 })));
    await mkdir(path.join(paths.root, "data"), { recursive: true });
    await urls.save(new Set([kept]));
    await opportunities.replace([listing(removed)]);
    await enqueueBatchJobs([Object.assign(listing(removed), { workId })]);
    const pending = await PendingResults.load();
    pending.add(Object.assign(listing(removed), { workId }), {
      jd,
      attemptId: "realtime:old",
      cost: 0.02,
      analyzedAt: postedAt,
    });
    await pending.save();

    await deleteUrls({ links: [kept] });

    expect(await opportunities.load()).toEqual([]);
    expect(await urls.load()).toEqual(new Set());
    expect(await loadBatchQueue()).toEqual([]);
    expect((await PendingResults.load()).list()).toEqual([]);

    await persistAnalyzedJobs([
      { job: Object.assign(listing(removed), { workId }), jd, cost: 0.02 },
    ]);
    expect(await opportunities.load()).toEqual([]);

    await persistAnalyzedJobs([
      { job: Object.assign(listing(kept), { workId: "round-2" }), jd, cost: 0.03 },
    ]);
    const collected = await opportunities.load();
    expect(collected).toHaveLength(1);
    expect(selectNotifyCandidates([], collected)).toHaveLength(1);

    await opportunities.replace([{ ...collected[0], expired: true }]);
    await urls.save(new Set([kept]));
    const expired = await opportunities.load();
    await processJobs({ jobs: [listing(kept)], ...(await createSyncContext()) });
    const reopened = await opportunities.load();
    expect(reopened[0]?.expired).toBe(false);
    expect(reopened[0]?.reopenedAt).toEqual(expect.any(String));
    expect(selectNotifyCandidates(expired, reopened)).toEqual([]);
  });
});

beforeEach(() => {
  if (CONFIG.ai.enabled) CONFIG.ai.qualifications = true;
});
