import { execFileSync } from "node:child_process";

import type { Job } from "@/types";

import { selectNotifyCandidates } from "@/modules/catalog/candidates";
import { parseCatalogJson } from "@/modules/catalog/files";
import { Posting } from "@/modules/posting";
import { isNotifyCandidate } from "@/modules/posting/screening";

const GIT_MAX_BUFFER = 50 * 1024 * 1024;

function git(args: string[]): string {
  try {
    return execFileSync("git", args, { encoding: "utf-8", maxBuffer: GIT_MAX_BUFFER });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Cannot read git snapshot (${args.join(" ")}): ${detail}`, { cause: error });
  }
}

function listFiles(rev: string): string[] {
  return git(["ls-tree", "-r", "--name-only", rev])
    .split("\n")
    .filter(Boolean);
}

function show(rev: string, file: string): string {
  return git(["show", `${rev}:${file}`]);
}

function readNdjson(rev: string, file: string): Job[] {
  const text = show(rev, file);
  const rows: Job[] = [];

  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line) as Job);
    } catch (error) {
      throw new Error(`Invalid catalog NDJSON ${rev}:${file}`, { cause: error });
    }
  }

  return rows;
}

function catalogAt(rev: string): Job[] {
  const files = listFiles(rev);
  const jobsJson = files.includes("data/jobs.json");

  if (jobsJson) {
    const archived = files
      .filter((file) => /^data\/archive\/jobs\/jobs-\d+\.ndjson$/.test(file))
      .sort();
    const rows: Job[] = [];

    for (const file of archived) rows.push(...readNdjson(rev, file));
    rows.push(...parseCatalogJson<Job>(show(rev, "data/jobs.json"), `${rev}:data/jobs.json`));
    return rows;
  }

  const rows: Job[] = [];
  const archived = files
    .filter((file) => /^data\/archive\/opportunities-\d+\.ndjson$/.test(file))
    .sort();

  for (const file of archived) rows.push(...readNdjson(rev, file));

  if (files.includes("data/opportunities.ndjson")) {
    rows.push(...readNdjson(rev, "data/opportunities.ndjson"));
  }

  return rows;
}

function canNotify(job: Job): boolean {
  if (!job.jd) return false;
  const posting = Posting.from(job);
  const [eligible] = posting.isEligible();
  return eligible && isNotifyCandidate(job.role);
}

export function getNewJobsFromDiff(from: string, to: string): Job[] {
  return selectNotifyCandidates(catalogAt(from), catalogAt(to)).filter(canNotify);
}
