import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const paths = await vi.hoisted(async () => {
  const nodeOs = await import("node:os");
  const nodePath = await import("node:path");
  const { mkdtemp } = await import("node:fs/promises");
  const root = await mkdtemp(nodePath.join(nodeOs.tmpdir(), "jobradar-catalog-active-"));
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

import { saveOpportunityStop } from "@/modules/opportunity/stop";
import { jobs, urls } from "@/store";
import { writeMigratedCatalog } from "@/store/jobs";
import { JOBS_JSON_PATH, OPPORTUNITIES_PATH, URLS_PATH } from "@/store/paths";

function row(id: string) {
  return {
    company: "Acme",
    role: "Engineer",
    link: `https://example.com/jobs/${id}`,
    location: "Austin, TX",
    jd: null,
    postedAt: "2026-01-01T00:00:00.000Z",
    expired: false,
  };
}

describe("catalog writers before and after migration", () => {
  afterEach(async () => {
    await rm(path.join(paths.root, "data"), { recursive: true, force: true });
  });

  it("updates the legacy file and does not create jobs.json", async () => {
    await mkdir(path.dirname(OPPORTUNITIES_PATH), { recursive: true });
    const kept = row("kept");
    const gone = row("gone");
    await writeFile(
      OPPORTUNITIES_PATH,
      `${JSON.stringify(kept)}\n${JSON.stringify(gone)}\n`,
      "utf8"
    );

    await saveOpportunityStop(gone, {
      reason: "gone",
      code: 404,
      at: "2026-02-01T00:00:00.000Z",
    });

    await expect(readFile(JOBS_JSON_PATH, "utf8")).rejects.toThrow();
    const stored = await jobs.load();
    expect(stored).toHaveLength(2);
    expect(stored.find((item) => item.link === kept.link)).toMatchObject({ expired: false });
    expect(stored.find((item) => item.link === gone.link)).toMatchObject({
      expired: true,
      stop: { reason: "gone", code: 404 },
    });
  });

  it("keeps rows added after the switch when one stop is saved", async () => {
    const first = row("first");
    const added = row("added");
    await writeMigratedCatalog([first]);
    await jobs.append([added]);

    await saveOpportunityStop(first, {
      reason: "gone",
      code: 404,
      at: "2026-02-01T00:00:00.000Z",
    });

    const stored = await jobs.load();
    expect(stored.map((item) => item.link).sort()).toEqual([added.link, first.link].sort());
    expect(stored.find((item) => item.link === added.link)?.expired).toBe(false);
    expect(stored.find((item) => item.link === first.link)?.expired).toBe(true);
  });

  it("aborts when urls.json is not a string array or cannot be written", async () => {
    await mkdir(path.dirname(URLS_PATH), { recursive: true });
    await writeFile(URLS_PATH, "{}\n", "utf8");
    await expect(urls.load()).rejects.toThrow(/Invalid urls.json/);

    await writeFile(URLS_PATH, "[]\n", "utf8");
    await rm(URLS_PATH);
    await writeFile(URLS_PATH, "[]\n", "utf8");
    const { chmod } = await import("node:fs/promises");
    await chmod(URLS_PATH, 0o444);
    await chmod(path.dirname(URLS_PATH), 0o555);
    await expect(urls.save(new Set(["https://example.com/jobs/1"]))).rejects.toThrow();
    await chmod(path.dirname(URLS_PATH), 0o755);
    await chmod(URLS_PATH, 0o644);
  });
});
