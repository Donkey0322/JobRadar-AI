import type { Posting, PostingAnalysisFailure } from "@/modules/posting";
import type { Job } from "@/types";

import { reopenFields } from "@/modules/opportunity/reopen";
import { isAIEnabled } from "@/utils/ai/enabled";

export type SkipKind = "idempotent" | "filter" | "ai-disabled" | "ineligible" | "dashboard";

interface DeadlineOutcome {
  effect: "deadline";
  job: Posting;
}

interface SkipOutcome {
  effect: "skip";
  job: Posting;
  record: boolean;
  kind: SkipKind;
  reason: string | null;
  cost: number;
}

interface BatchOutcome {
  effect: "batch";
  job: Posting;
}

interface ReopenOutcome {
  effect: "reopen";
  job: Posting;
  batch: boolean;
}

interface FailOutcome {
  effect: "fail";
  job: Posting;
  failure: PostingAnalysisFailure;
}

interface NotifyOutcome {
  effect: "notify";
  job: Posting;
  cost: number;
}

export type JobOutcome = DeadlineOutcome | SkipOutcome | BatchOutcome | ReopenOutcome | FailOutcome | NotifyOutcome;

export interface ResolveJobGates {
  keys: ReadonlySet<string>;
  existingByKey?: ReadonlyMap<string, Job>;
  shouldStop: () => boolean;
  filter?: (job: Job) => Promise<boolean> | boolean;
}

function deadline(job: Posting): DeadlineOutcome {
  return { effect: "deadline", job };
}

function skip(job: Posting, kind: "idempotent" | "filter" | "ai-disabled"): SkipOutcome;
function skip(job: Posting, kind: "dashboard", extra: { cost: number }): SkipOutcome;
function skip(
  job: Posting,
  kind: "ineligible",
  extra: { cost: number; reason: string | null }
): SkipOutcome;
function skip(
  job: Posting,
  kind: SkipKind,
  extra?: { cost?: number; reason?: string | null }
): SkipOutcome {
  return {
    effect: "skip",
    job,
    // Jobs skipped while AI is disabled stay unseen so they are analyzed once AI is enabled.
    record: kind !== "idempotent" && kind !== "ai-disabled",
    kind,
    reason: extra?.reason ?? null,
    cost: extra?.cost ?? 0,
  };
}

function batch(job: Posting): BatchOutcome {
  return { effect: "batch", job };
}

function reopen(job: Posting, batchNeeded: boolean): ReopenOutcome {
  return { effect: "reopen", job, batch: batchNeeded };
}

function fail(job: Posting, failure: PostingAnalysisFailure): FailOutcome {
  return { effect: "fail", job, failure };
}

function notify(job: Posting, cost: number): NotifyOutcome {
  return { effect: "notify", job, cost };
}

export const Outcome = {
  deadline,
  skip,
  batch,
  reopen,
  fail,
  notify,
};

function assertNever(value: never): never {
  throw new Error(`Unexpected value: ${String(value)}`);
}

export function outcomeAfterAnalysis(job: Posting, cost: number): JobOutcome {
  const decision = job.decideNotification();

  switch (decision.action) {
    case "notify":
      return Outcome.notify(job, cost);
    case "skip":
      switch (decision.kind) {
        case "ineligible":
          return Outcome.skip(job, "ineligible", { cost, reason: decision.reason });
        case "dashboard":
          return Outcome.skip(job, "dashboard", { cost });
        default:
          return assertNever(decision);
      }
    default:
      return assertNever(decision);
  }
}

export async function resolveJob(job: Posting, gates: ResolveJobGates): Promise<JobOutcome> {
  const existing = gates.existingByKey?.get(job.key());

  if (existing?.expired) {
    const fields = reopenFields(existing, new Date().toISOString());
    job.postedAt = fields.postedAt;
    job.reopenedAt = fields.reopenedAt;
    job.expired = false;
    job.jd = fields.jd;
    if (!fields.batch) job.stop = undefined;
    return Outcome.reopen(job, fields.batch);
  }

  if (gates.keys.has(job.key())) {
    return Outcome.skip(job, "idempotent");
  }

  if (gates.shouldStop()) {
    return Outcome.deadline(job);
  }

  if (gates.filter && (await gates.filter(job))) {
    return Outcome.skip(job, "filter");
  }

  if (!isAIEnabled()) {
    return Outcome.skip(job, "ai-disabled");
  }

  if (job.shouldBatchAnalyze()) {
    return Outcome.batch(job);
  }

  return Outcome.skip(job, "filter");
}
