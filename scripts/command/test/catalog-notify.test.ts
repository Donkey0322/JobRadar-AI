import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { JD, Opportunity } from "@/types";

import { routePush } from "../../../.github/scripts/workflow-route.mjs";
import { getNewJobsFromDiff } from "../notify/git";

import { writeCatalogDirectory } from "@/modules/catalog/files";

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

function git(cwd: string, args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  }).trim();
}

describe("notify diff across archive boundaries", () => {
  const directories: string[] = [];

  afterEach(async () => {
    await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
  });

  it("emails a new job that landed in the archive and ignores rotated rows", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "catalog-git-"));
    directories.push(root);
    const previous = process.cwd();
    const data = path.join(root, "data");
    const hot = path.join(data, "jobs.json");
    const archive = path.join(data, "archive", "jobs");
    const existing = row("https://example.com/jobs/existing");
    const created = row("https://boards.greenhouse.io/acme/jobs/2", {
      postedAt: "2026-03-03T00:00:00.000Z",
    });

    await mkdir(data, { recursive: true });
    await writeCatalogDirectory(hot, archive, [existing], 1);
    git(root, ["init", "-b", "main"]);
    git(root, ["add", "data"]);
    git(root, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "base"]);
    const base = git(root, ["rev-parse", "HEAD"]);

    await writeCatalogDirectory(hot, archive, [existing, created], 1);
    git(root, ["add", "data"]);
    git(root, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "add"]);
    const next = git(root, ["rev-parse", "HEAD"]);

    try {
      process.chdir(root);
      const notified = getNewJobsFromDiff(base, next);
      expect(notified.map((job) => job.link)).toEqual(["https://boards.greenhouse.io/acme/jobs/2"]);
    } finally {
      process.chdir(previous);
    }
  });

  it("emails a new legacy opportunity and ignores an expired first JD", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "catalog-legacy-"));
    directories.push(root);
    const previous = process.cwd();
    const data = path.join(root, "data");
    const hot = path.join(data, "opportunities.ndjson");
    const created = row("https://boards.greenhouse.io/acme/jobs/2");
    const expired = row("https://boards.greenhouse.io/acme/jobs/9", { expired: true });

    await mkdir(data, { recursive: true });
    await writeFile(hot, `${JSON.stringify(row("https://example.com/jobs/existing"))}\n`);
    git(root, ["init", "-b", "main"]);
    git(root, ["add", "data"]);
    git(root, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "base"]);
    const base = git(root, ["rev-parse", "HEAD"]);

    await writeFile(hot, `${JSON.stringify(row("https://example.com/jobs/existing"))}\n${JSON.stringify(created)}\n${JSON.stringify(expired)}\n`);
    git(root, ["add", "data"]);
    git(root, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "add"]);
    const next = git(root, ["rev-parse", "HEAD"]);
    const files = git(root, ["diff", "--name-only", base, next]).split("\n").filter(Boolean);

    try {
      process.chdir(root);
      expect(routePush("scan", files)).toMatchObject({ notify: true, run: true });
      expect(getNewJobsFromDiff(base, next).map((job) => job.link)).toEqual([created.link]);
    } finally {
      process.chdir(previous);
    }
  });

  it("aborts when the baseline commit cannot be read", () => {
    expect(() => getNewJobsFromDiff("deadbeefdeadbeefdeadbeefdeadbeefdeadbeef", "HEAD")).toThrow(
      /Cannot read git snapshot/
    );
  });
});
