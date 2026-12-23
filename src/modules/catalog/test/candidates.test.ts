import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { JD, Opportunity } from "@/types";

import { selectNotifyCandidates } from "@/modules/catalog/candidates";
import { formatCatalogJson, writeCatalogDirectory } from "@/modules/catalog/files";
import { migrateOpportunities } from "@/modules/catalog/migrate";

const jd = {
  citizenship: false,
  sponsorship: true,
  qualifications: ["TypeScript"],
  countries: ["USA"],
  location: "Austin, TX",
  category: "entry level",
  season: "None",
} as JD;

function row(link: string, fields: Partial<Opportunity> = {}): Opportunity {
  return {
    company: "Acme",
    role: "Junior Software Engineer",
    link,
    location: "Austin, TX",
    countries: ["USA"],
    jd,
    postedAt: "2026-03-01T00:00:00.000Z",
    expired: false,
    ...fields,
  };
}

describe("catalog notify candidates", () => {
  it("treats a migration of existing rows as zero candidates", () => {
    const source = [
      row("https://example.com/jobs/old", { postedAt: "2026-04-02T00:00:00.000Z" }),
      row("https://example.com/jobs/older", { postedAt: "2026-01-01T00:00:00.000Z" }),
    ];
    const migrated = migrateOpportunities(source);

    expect(migrated.report.notifyCandidates).toBe(0);
    expect(selectNotifyCandidates(source, migrated.jobs)).toEqual([]);
    expect(migrated.jobs[0]?.reopenedAt).toBe("2026-04-02T00:00:00.000Z");
    expect(migrateOpportunities(migrated.jobs).jobs).toEqual(migrated.jobs);
  });

  it("does not notify a reopen, including one that receives a JD later", () => {
    const before = [row("https://example.com/jobs/a", { expired: true, jd: null, reopenedAt: undefined })];
    const reopened = [
      row("https://example.com/jobs/a", {
        expired: false,
        jd: null,
        reopenedAt: "2026-05-01T00:00:00.000Z",
        postedAt: "2026-05-01T00:00:00.000Z",
      }),
    ];
    const completed = [
      row("https://example.com/jobs/a", {
        expired: false,
        reopenedAt: "2026-05-01T00:00:00.000Z",
        postedAt: "2026-05-01T00:00:00.000Z",
      }),
    ];

    expect(selectNotifyCandidates(before, reopened)).toEqual([]);
    expect(selectNotifyCandidates(reopened, completed)).toEqual([]);
    expect(
      selectNotifyCandidates([], [row("https://example.com/jobs/expired", { expired: true })])
    ).toEqual([]);
  });

  it("notifies a new eligible job and skips an ineligible one", () => {
    const created = [
      row("https://example.com/jobs/new"),
      row("https://example.com/jobs/citizen", {
        jd: { ...jd, citizenship: true },
      }),
    ];
    const candidates = selectNotifyCandidates([], created);

    expect(candidates.map((job) => job.link)).toEqual([
      "https://example.com/jobs/new",
      "https://example.com/jobs/citizen",
    ]);
  });
});

describe("catalog files", () => {
  const directories: string[] = [];

  afterEach(async () => {
    await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
  });

  it("keeps a new job readable when the hot file rotates to an empty array", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "catalog-rotate-"));
    directories.push(root);
    const hot = path.join(root, "jobs.json");
    const archive = path.join(root, "archive");
    const first = row("https://example.com/jobs/1");
    const second = row("https://example.com/jobs/2", { postedAt: "2026-03-02T00:00:00.000Z" });

    await writeCatalogDirectory(hot, archive, [first], 1);
    await writeCatalogDirectory(hot, archive, [first, second], 1);

    expect(await formatCatalogJson([])).toBe("[]\n");
    const hotText = await import("node:fs/promises").then((fs) => fs.readFile(hot, "utf8"));
    expect(hotText.trim()).toBe("[]");
    const archived = await import("node:fs/promises").then((fs) =>
      fs.readFile(path.join(archive, "jobs-002.ndjson"), "utf8")
    );
    expect(archived).toContain("jobs/2");
  });
});
