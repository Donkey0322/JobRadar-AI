import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const paths = await vi.hoisted(async () => {
  const nodeOs = await import("node:os");
  const nodePath = await import("node:path");
  const { mkdtemp } = await import("node:fs/promises");
  const root = await mkdtemp(nodePath.join(nodeOs.tmpdir(), "jobradar-migrate-"));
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
    JOB_ARCHIVE_CHUNK: 2,
    OPPORTUNITY_ARCHIVE_CHUNK: 2,
  };
});

import migrateCatalog from "../migrate";

import { JOB_CATALOG_ARCHIVE_PATH, JOBS_JSON_PATH, OPPORTUNITIES_PATH } from "@/store/paths";

function row(id: string) {
  return {
    company: "Acme",
    role: "Engineer",
    link: `https://job-boards.greenhouse.io/acme/jobs/${id}`,
    location: "Austin, TX",
    postedAt: "2026-01-01T00:00:00.000Z",
    expired: false,
    jd: null,
  };
}

async function snapshot() {
  const hot = await readFile(JOBS_JSON_PATH);
  const archiveDir = JOB_CATALOG_ARCHIVE_PATH;
  const names = (await readdir(archiveDir)).filter((name) => name.endsWith(".ndjson")).sort();
  const archive = await Promise.all(
    names.map(async (name) => [name, await readFile(path.join(archiveDir, name))] as const)
  );

  return { hot, archive };
}

describe("job migrate --write", () => {
  afterEach(async () => {
    await rm(path.join(paths.root, "data"), { recursive: true, force: true });
  });

  it("rewrites the same source without touching files and stops before a newer catalog is overwritten", async () => {
    await mkdir(path.dirname(OPPORTUNITIES_PATH), { recursive: true });
    const source = [row("1"), row("2"), row("3")];
    await writeFile(
      OPPORTUNITIES_PATH,
      `${source.map((item) => JSON.stringify(item)).join("\n")}\n`
    );

    await migrateCatalog(true);
    const first = await snapshot();
    expect(first.archive.length).toBeGreaterThan(0);
    expect(first.hot.length).toBeGreaterThan(0);

    await migrateCatalog(true);
    const second = await snapshot();
    expect(second.hot).toEqual(first.hot);
    expect(second.archive).toEqual(first.archive);

    const hotJobs = JSON.parse(first.hot.toString("utf8")) as unknown[];
    hotJobs.push(row("4"));
    await writeFile(JOBS_JSON_PATH, `${JSON.stringify(hotJobs, null, 2)}\n`);
    const archiveFile = path.join(JOB_CATALOG_ARCHIVE_PATH, first.archive[0]![0]);
    await writeFile(archiveFile, `${first.archive[0]![1].toString("utf8")}${JSON.stringify(row("5"))}\n`);
    const changed = await snapshot();

    await expect(migrateCatalog(true)).rejects.toThrow(/differs from the migration output/);

    const kept = await snapshot();
    expect(kept.hot).toEqual(changed.hot);
    expect(kept.archive).toEqual(changed.archive);
    expect(JSON.parse(kept.hot.toString("utf8"))).toEqual(expect.arrayContaining([
      expect.objectContaining({ link: row("4").link }),
    ]));
    expect(kept.archive[0]![1].toString("utf8")).toContain(row("5").link);
  });
});
