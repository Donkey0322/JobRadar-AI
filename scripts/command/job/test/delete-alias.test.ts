import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { JD, Opportunity } from "@/types";

const paths = await vi.hoisted(async () => {
  const nodeOs = await import("node:os");
  const nodePath = await import("node:path");
  const { mkdtemp } = await import("node:fs/promises");
  const root = await mkdtemp(nodePath.join(nodeOs.tmpdir(), "jobradar-alias-"));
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

import { JobCategory } from "@/constants/job-category";

import { createSyncContext, processJobs } from "../../../ingest";
import { deleteUrls } from "../delete";

import { CONFIG } from "@/config";
import { getJobKey } from "@/modules/ats/job-key";
import { renderBoard } from "@/modules/board/render";
import { selectNotifyCandidates } from "@/modules/catalog/candidates";
import { enqueueBatchJobs, loadBatchQueue } from "@/modules/posting/batch";
import { opportunities, urls } from "@/store";

const kept = "https://example.com/careers/job?gh_jid=2";
const removed = "https://boards.greenhouse.io/acme/jobs/2";
const postedAt = "2026-03-01T00:00:00.000Z";
const reopenedAt = "2026-04-01T00:00:00.000Z";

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
    reopenedAt,
    expired: false,
    jd,
  };
}

describe("delete one alias", () => {
  afterEach(async () => {
    await rm(path.join(paths.root, "data"), { recursive: true, force: true });
  });

  it("keeps the catalog row on the surviving URL and skips it on the next scan", async () => {
    expect(getJobKey(removed)).toBe(getJobKey(kept));
    await mkdir(path.join(paths.root, "data"), { recursive: true });
    await urls.save(new Set([removed, kept]));
    await opportunities.replace([listing(removed)]);
    await enqueueBatchJobs([listing(removed)]);
    const before = await opportunities.load();

    await deleteUrls({ links: [removed] });

    const stored = await opportunities.load();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      link: kept,
      jd,
      postedAt,
      reopenedAt,
      expired: false,
    });
    expect(await urls.load()).toEqual(new Set([kept]));
    expect(await loadBatchQueue()).toHaveLength(1);

    const discovered = listing(kept);
    const processed = await processJobs({ jobs: [discovered], ...(await createSyncContext()) });
    const after = await opportunities.load();

    expect(processed.count).toBe(0);
    expect(after).toEqual(stored);
    const board = renderBoard({ opportunities: after, config: CONFIG, generatedAt: new Date(postedAt) });
    expect(`${board.readme}\n${board.pages.map((page) => page.markdown).join("\n")}`).toContain(kept);
    const dropReopen = (rows: Opportunity[]) =>
      rows.map((row) => {
        const { reopenedAt: _reopenedAt, ...rest } = row;
        return rest;
      });
    expect(selectNotifyCandidates(dropReopen(before), dropReopen(after))).toEqual([]);
    expect(selectNotifyCandidates(before, after)).toEqual([]);
  });

  it("deletes the row and cancels batch work when the last alias is removed", async () => {
    await mkdir(path.join(paths.root, "data"), { recursive: true });
    await urls.save(new Set([kept]));
    await opportunities.replace([listing(kept)]);
    await enqueueBatchJobs([listing(kept)]);

    await deleteUrls({ links: [kept] });

    expect(await opportunities.load()).toEqual([]);
    expect(await urls.load()).toEqual(new Set());
    expect(await loadBatchQueue()).toEqual([]);
  });
});
