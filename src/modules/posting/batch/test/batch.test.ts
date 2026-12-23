import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { JobCategory } from "@/constants/job-category";
import { SEASONS } from "@/constants/season";

import type { Job } from "@/types";
import type { JD } from "@/types/jobs";

import { CONFIG } from "@/config";
import { HttpStatusCode, JD_FETCH_ERROR, JD_FETCH_OK } from "@/modules/posting/jd";
import { Posting } from "@/modules/posting/posting";

const readNdjsonFileIfExistsMock = vi.hoisted(() => vi.fn());
const readJsonFileMock = vi.hoisted(() => vi.fn());
const writeFileMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const mkdirMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const renameMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const getAIProviderMock = vi.hoisted(() => vi.fn());
const getRawJDMock = vi.hoisted(() => vi.fn());
const analyzeJDMock = vi.hoisted(() => vi.fn());
const analyzeQualificationsMock = vi.hoisted(() => vi.fn());
const getAnalyzeJDConfigMock = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ schema: { type: "object" }, systemInstruction: "sys" })
);
const getQualificationConfigMock = vi.hoisted(() =>
  vi.fn().mockResolvedValue({
    schema: { type: "object", properties: { qualifications: {} } },
    systemInstruction: "sys",
  })
);

vi.mock("node:fs", async (importOriginal) => {
  const actual = (await importOriginal()) as {
    promises: Record<string, unknown>;
    [key: string]: unknown;
  };
  return {
    ...actual,
    promises: {
      ...actual.promises,
      writeFile: writeFileMock,
      mkdir: mkdirMock,
      rename: renameMock,
    },
  };
});

vi.mock("@/utils/ndjson-archive", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    readNdjsonFileIfExists: readNdjsonFileIfExistsMock,
  };
});

const failureStore = vi.hoisted(() => {
  const store = {
    records: [] as unknown[],
    load: async () => structuredClone(store.records),
    save: async (records: unknown[]) => {
      store.records = structuredClone(records);
    },
  };
  return store;
});

vi.mock("@/store/batch", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    batchFailures: { load: failureStore.load, save: failureStore.save },
  };
});

vi.mock("@/store/json", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    readJsonFile: readJsonFileMock,
  };
});

vi.mock("@/utils/ai", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    getAIProvider: getAIProviderMock,
  };
});

vi.mock("@/modules/posting/analysis/ai", () => ({
  default: analyzeJDMock,
  analyzeQualifications: analyzeQualificationsMock,
  formatJDPrompt: (rawJD: string, listingLocation?: string | null) => {
    const listing = listingLocation?.trim();
    if (!listing) return rawJD;
    return `${rawJD}\n\nListing location:\n${listing}`;
  },
  formatQualificationPrompt: (rawJD: string) => `${rawJD}\n\nExtract qualifications only.`,
  getAnalyzeJDConfig: getAnalyzeJDConfigMock,
  getQualificationConfig: getQualificationConfigMock,
}));

vi.mock("@/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { collectInflightBatches, enqueueBatchJobs, submitQueuedJobs } from "..";

import { getJobKey } from "@/modules/ats/job-key";

const getRawJDSpy = vi.spyOn(Posting.prototype, "getRawJD");

const usaJd: JD = {
  citizenship: false,
  sponsorship: true,
  qualifications: ["Bachelor's degree"],
  countries: ["USA"],
  location: "Austin, TX",
  category: JobCategory.SENIOR_LEVEL,
  season: "None",
};

function queuedLine(link: string): { workId?: string } {
  const call = writeFileMock.mock.calls.find((args) => {
    return String(args[0]).endsWith(`${path.sep}queue.ndjson`) && String(args[1]).includes(link);
  });
  const line = String(call?.[1] ?? "")
    .split("\n")
    .find((item) => item.includes(link));
  return JSON.parse(line ?? "{}") as { workId?: string };
}

function makeJob(): Job {
  return {
    company: "Acme",
    role: "Senior Software Engineer",
    link: "https://job-boards.greenhouse.io/acme/jobs/99",
    location: "Austin, TX",
  };
}

describe("batch-queue", () => {
  beforeEach(() => {
    failureStore.records = [];
    readNdjsonFileIfExistsMock.mockReset().mockResolvedValue([]);
    readJsonFileMock.mockReset().mockResolvedValue([]);
    writeFileMock.mockReset().mockResolvedValue(undefined);
    mkdirMock.mockReset().mockResolvedValue(undefined);
    renameMock.mockReset().mockResolvedValue(undefined);
    getAIProviderMock.mockReset();
    getRawJDMock.mockReset();
    getRawJDSpy.mockReset();
    getRawJDSpy.mockImplementation(function (this: Posting) {
      return getRawJDMock(this.link);
    });
    analyzeJDMock.mockReset();
    analyzeQualificationsMock.mockReset();
    getAnalyzeJDConfigMock.mockReset().mockResolvedValue({
      schema: { type: "object" },
      systemInstruction: "sys",
    });
    getQualificationConfigMock.mockReset().mockResolvedValue({
      schema: { type: "object", properties: { qualifications: {} } },
      systemInstruction: "sys",
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("appends unseen jobs to the batch queue", async () => {
    const job = { ...makeJob(), countries: ["USA" as const] };

    await enqueueBatchJobs([job, job]);

    const stored = queuedLine(job.link);
    expect(stored).toMatchObject({
      company: job.company,
      role: job.role,
      link: job.link,
      location: job.location,
      countries: ["USA"],
    });
    expect(stored.workId).toEqual(expect.any(String));
  });

  it("collects succeeded batch results and maps them back to jobs", async () => {
    const job = makeJob();
    readJsonFileMock.mockResolvedValue([
      {
        name: "batches/abc",
        submittedAt: "2026-09-01T00:00:00.000Z",
        jobs: [job],
      },
    ]);
    getAIProviderMock.mockReturnValue({
      getBatch: vi.fn().mockResolvedValue({
        state: "succeeded",
        durationMs: 240_000,
        results: [
          {
            key: getJobKey(job.link),
            result: JSON.stringify(usaJd),
            cost: 0.001,
          },
        ],
      }),
    });

    const { analyzed, remaining, completedDurationMs } = await collectInflightBatches();

    expect(remaining).toEqual([]);
    expect(completedDurationMs).toBe(240_000);
    expect(analyzed).toEqual([
      expect.objectContaining({
        job,
        jd: usaJd,
        cost: 0.001,
      }),
    ]);
    expect(writeFileMock).not.toHaveBeenCalledWith(
      expect.stringContaining(`${path.sep}batch${path.sep}inflight.json`),
      expect.any(String),
      "utf-8"
    );
  });

  it("retries a spilled batch result once and keeps the cleaned retry", async () => {
    const job = makeJob();
    const spilled = {
      ...usaJd,
      qualifications: [`Bachelor${"\n".repeat(40)}---END JD TEXT---`],
    };
    readJsonFileMock.mockResolvedValue([
      {
        name: "batches/abc",
        submittedAt: "2026-09-01T00:00:00.000Z",
        jobs: [job],
      },
    ]);
    getRawJDMock.mockResolvedValue({ jd: "raw jd", error: JD_FETCH_OK });
    analyzeJDMock.mockResolvedValue({ result: JSON.stringify(usaJd), cost: 0.02 });
    getAIProviderMock.mockReturnValue({
      getBatch: vi.fn().mockResolvedValue({
        state: "succeeded",
        durationMs: 1_000,
        results: [
          {
            key: getJobKey(job.link),
            result: JSON.stringify(spilled),
            cost: 0.001,
          },
        ],
      }),
    });

    const { analyzed } = await collectInflightBatches();

    expect(analyzeJDMock).not.toHaveBeenCalled();
    expect(analyzed).toEqual([]);
    expect(writeFileMock).toHaveBeenCalledWith(
      expect.stringContaining(`${path.sep}batch${path.sep}queue.ndjson`),
      expect.stringContaining(job.link),
      "utf-8"
    );
  });

  it("keeps the original batch cost when a spill retry returns nothing", async () => {
    const job = makeJob();
    const spilled = {
      ...usaJd,
      qualifications: [`Bachelor${"\n".repeat(40)}---END JD TEXT---`],
    };
    readJsonFileMock.mockResolvedValue([
      {
        name: "batches/abc",
        submittedAt: "2026-09-01T00:00:00.000Z",
        jobs: [job],
      },
    ]);
    getRawJDMock.mockResolvedValue({ jd: "raw jd", error: JD_FETCH_OK });
    analyzeJDMock.mockResolvedValue({ result: null, cost: 0.02 });
    getAIProviderMock.mockReturnValue({
      getBatch: vi.fn().mockResolvedValue({
        state: "succeeded",
        durationMs: 1_000,
        results: [
          {
            key: getJobKey(job.link),
            result: JSON.stringify(spilled),
            cost: 0.001,
          },
        ],
      }),
    });

    const { analyzed } = await collectInflightBatches();

    expect(analyzeJDMock).not.toHaveBeenCalled();
    expect(analyzed).toEqual([]);
    expect(writeFileMock).toHaveBeenCalledWith(
      expect.stringContaining(`${path.sep}batch${path.sep}queue.ndjson`),
      expect.stringContaining(job.link),
      "utf-8"
    );
  });

  it("does not retry a screening result that did not spill", async () => {
    const job = makeJob();
    readJsonFileMock.mockResolvedValue([
      {
        name: "batches/abc",
        submittedAt: "2026-09-01T00:00:00.000Z",
        jobs: [job],
      },
    ]);
    getAIProviderMock.mockReturnValue({
      getBatch: vi.fn().mockResolvedValue({
        state: "succeeded",
        durationMs: 1_000,
        results: [
          {
            key: getJobKey(job.link),
            result: JSON.stringify(usaJd),
            cost: 0.001,
          },
        ],
      }),
    });

    const { analyzed } = await collectInflightBatches();

    expect(analyzeJDMock).not.toHaveBeenCalled();
    expect(getRawJDMock).not.toHaveBeenCalled();
    expect(analyzed).toEqual([expect.objectContaining({ jd: usaJd, cost: 0.001 })]);
  });

  it("re-queues jobs whose succeeded batch result is empty or unparseable", async () => {
    const job = makeJob();
    readJsonFileMock.mockResolvedValue([
      {
        name: "batches/abc",
        submittedAt: "2026-09-01T00:00:00.000Z",
        jobs: [job],
      },
    ]);
    getAIProviderMock.mockReturnValue({
      getBatch: vi.fn().mockResolvedValue({
        state: "succeeded",
        durationMs: 240_000,
        results: [
          {
            key: getJobKey(job.link),
            result: null,
            cost: 0,
          },
        ],
      }),
    });

    const { analyzed, remaining } = await collectInflightBatches();

    expect(analyzed).toEqual([]);
    expect(remaining).toEqual([]);
    expect(queuedLine(job.link)).toMatchObject({
      company: job.company,
      role: job.role,
      link: job.link,
      location: job.location,
      workId: expect.any(String),
    });
  });

  it("re-queues a job whose batch result breaks the JD rules and records the attempt", async () => {
    vi.useFakeTimers({ now: new Date("2026-11-07T09:00:00.000Z"), toFake: ["Date"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const job = makeJob();
    readJsonFileMock.mockResolvedValue([
      { name: "batches/abc", submittedAt: "2026-09-01T00:00:00.000Z", jobs: [job] },
    ]);
    getAIProviderMock.mockReturnValue({
      getBatch: vi.fn().mockResolvedValue({
        state: "succeeded",
        durationMs: 240_000,
        results: [
          {
            key: getJobKey(job.link),
            result: JSON.stringify({
              ...usaJd,
              category: JobCategory.SUMMER_INTERN,
              season: SEASONS.fall,
            }),
            cost: 0.001,
          },
        ],
      }),
    });

    const { analyzed, remaining } = await collectInflightBatches();

    expect(analyzed).toEqual([]);
    expect(remaining).toEqual([]);
    expect(analyzeJDMock).not.toHaveBeenCalled();
    expect(failureStore.records).toEqual([
      {
        key: getJobKey(job.link),
        job,
        status: "retrying",
        failure: { stage: "ai", reason: "invalid" },
        attempts: [
          {
            id: "batches/abc",
            at: "2026-11-07T09:00:00.000Z",
            failure: { stage: "ai", reason: "invalid" },
            cost: 0.001,
            round: 0,
          },
        ],
        cost: 0.001,
        firstFailedAt: "2026-11-07T09:00:00.000Z",
        lastFailedAt: "2026-11-07T09:00:00.000Z",
        manualRetries: 0,
      },
    ]);
    expect(queuedLine(job.link)).toMatchObject({
      ...job,
      workId: expect.any(String),
    });
  });

  it("leaves the queue untouched when AI_MODE is DOWN", async () => {
    vi.stubEnv("AI_MODE", "DOWN");
    readNdjsonFileIfExistsMock.mockResolvedValue([makeJob()]);

    const result = await submitQueuedJobs();

    expect(result).toEqual({ submitted: 0, analyzed: [], failed: 0 });
    expect(getRawJDMock).not.toHaveBeenCalled();
    expect(writeFileMock).not.toHaveBeenCalled();
  });

  it("leaves the queue untouched when AI is disabled in config, even without AI_MODE", async () => {
    const ai = CONFIG.ai;
    CONFIG.ai = { enabled: false };
    onTestFinished(() => {
      CONFIG.ai = ai;
    });
    vi.stubEnv("AI_MODE", undefined);
    readNdjsonFileIfExistsMock.mockResolvedValue([makeJob()]);

    const result = await submitQueuedJobs();

    expect(result).toEqual({ submitted: 0, analyzed: [], failed: 0 });
    expect(getAIProviderMock).not.toHaveBeenCalled();
    expect(getRawJDMock).not.toHaveBeenCalled();
    expect(analyzeJDMock).not.toHaveBeenCalled();
    expect(writeFileMock).not.toHaveBeenCalled();
  });

  it("submits fetched jobs to the batch API and records them as inflight", async () => {
    const job = makeJob();
    readNdjsonFileIfExistsMock.mockResolvedValue([job]);
    getRawJDMock.mockResolvedValue({ jd: "raw jd", error: JD_FETCH_OK });
    const submitBatch = vi.fn().mockResolvedValue({ name: "batches/xyz" });
    getAIProviderMock.mockReturnValue({
      submitBatch,
      getBatch: vi.fn(),
    });

    const result = await submitQueuedJobs();

    expect(result).toEqual({ submitted: 1, analyzed: [], failed: 0 });
    expect(submitBatch).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          key: getJobKey(job.link),
          prompt: "raw jd\n\nListing location:\nAustin, TX",
        }),
      ],
      expect.any(String)
    );
    expect(writeFileMock).toHaveBeenCalledWith(
      expect.stringMatching(/[/\\]\.inflight\.json\.\d+\.\d+\.tmp$/),
      expect.stringContaining("batches/xyz"),
      "utf-8"
    );
    expect(renameMock).toHaveBeenCalledWith(
      expect.stringMatching(/[/\\]\.inflight\.json\.\d+\.\d+\.tmp$/),
      expect.stringContaining(`${path.sep}batch${path.sep}inflight.json`)
    );
    expect(writeFileMock).toHaveBeenCalledWith(
      expect.stringContaining(`${path.sep}batch${path.sep}queue.ndjson`),
      "",
      "utf-8"
    );
  });

  it("keeps retryable JD fetch failures in the queue and drops the rest", async () => {
    const retryJob = makeJob();
    const dropJob = {
      ...makeJob(),
      link: "https://job-boards.greenhouse.io/acme/jobs/100",
    };
    readNdjsonFileIfExistsMock.mockResolvedValue([retryJob, dropJob]);
    getRawJDMock.mockImplementation(async (url: string) => {
      if (url === retryJob.link) {
        return { jd: null, error: JD_FETCH_ERROR.fetch("socket hang up") };
      }

      return {
        jd: null,
        error: JD_FETCH_ERROR.http(HttpStatusCode.NOT_FOUND, "Not Found"),
      };
    });
    getAIProviderMock.mockReturnValue({
      submitBatch: vi.fn(),
      getBatch: vi.fn(),
    });

    const result = await submitQueuedJobs();

    expect(result).toEqual({ submitted: 0, analyzed: [], failed: 1 });
    expect(queuedLine(retryJob.link)).toMatchObject({
      company: retryJob.company,
      role: retryJob.role,
      link: retryJob.link,
      location: retryJob.location,
    });
  });

  it("keeps queued jobs pending when the provider has no Batch API", async () => {
    const job = makeJob();
    readNdjsonFileIfExistsMock.mockResolvedValue([job]);
    getRawJDMock.mockResolvedValue({ jd: "raw jd", error: JD_FETCH_OK });
    getAIProviderMock.mockReturnValue({});

    const result = await submitQueuedJobs();

    expect(result).toEqual({ submitted: 0, analyzed: [], failed: 0 });
    expect(analyzeJDMock).not.toHaveBeenCalled();
    expect(queuedLine(job.link)).toMatchObject({ link: job.link });
  });

  it("keeps the screen and makes no second request when qualifications are off", async () => {
    if (CONFIG.ai.enabled) CONFIG.ai.qualifications = false;
    const job = { ...makeJob(), role: "Junior Software Engineer" };
    const screen = { ...usaJd, category: JobCategory.ENTRY_LEVEL, qualifications: null };
    readJsonFileMock.mockResolvedValue([{ name: "screen", phase: "screen", jobs: [job] }]);
    const submitBatch = vi.fn();
    getAIProviderMock.mockReturnValue({
      submitBatch,
      getBatch: async () => ({
        state: "succeeded",
        results: [{ key: getJobKey(job.link), result: JSON.stringify(screen), cost: 0.01 }],
      }),
    });
    const result = await collectInflightBatches();
    expect(result.analyzed[0]?.jd).toEqual(screen);
    expect(result.remaining).toEqual([]);
    expect(submitBatch).not.toHaveBeenCalled();
    expect(getRawJDMock).not.toHaveBeenCalled();
  });

  it("submits a cached JD for qualifications only and preserves the work ID", async () => {
    const job = {
      ...makeJob(),
      role: "Junior Software Engineer",
      workId: "cached-screen",
      jd: { ...usaJd, category: JobCategory.ENTRY_LEVEL, qualifications: null },
    };
    readNdjsonFileIfExistsMock.mockResolvedValue([job]);
    getRawJDMock.mockResolvedValue({ jd: "cached description", error: JD_FETCH_OK });
    const submitBatch = vi.fn().mockResolvedValue({ name: "qualifications-only" });
    getAIProviderMock.mockReturnValue({ submitBatch, getBatch: vi.fn() });
    expect(await submitQueuedJobs()).toEqual({ submitted: 1, analyzed: [], failed: 0 });
    expect(getAnalyzeJDConfigMock).not.toHaveBeenCalled();
    expect(submitBatch).toHaveBeenCalledTimes(1);
    expect(submitBatch.mock.calls[0]?.[0][0].prompt).toContain("Extract qualifications only.");
    const saved = writeFileMock.mock.calls.find((call) =>
      String(call[0]).includes("inflight.json")
    );
    expect(JSON.parse(saved?.[1])[0]).toMatchObject({ phase: "qualifications", jobs: [job] });
  });

  it("submits a qualification batch for screened jobs that will be notified", async () => {
    const job = { ...makeJob(), role: "Junior Software Engineer" };
    const screen: JD = {
      citizenship: false,
      sponsorship: true,
      qualifications: null,
      countries: ["USA"],
      location: "Austin, TX",
      category: JobCategory.ENTRY_LEVEL,
      season: "None",
    };
    readJsonFileMock.mockResolvedValue([
      {
        name: "batches/screen",
        submittedAt: "2026-09-01T00:00:00.000Z",
        phase: "screen",
        jobs: [job],
      },
    ]);
    getRawJDMock.mockResolvedValue({ jd: "raw jd", error: JD_FETCH_OK });
    const submitBatch = vi.fn().mockResolvedValue({ name: "batches/quals" });
    getAIProviderMock.mockReturnValue({
      getBatch: vi.fn().mockResolvedValue({
        state: "succeeded",
        durationMs: 1_000,
        results: [
          {
            key: getJobKey(job.link),
            result: JSON.stringify(screen),
            cost: 0.001,
          },
        ],
      }),
      submitBatch,
    });

    const { analyzed, remaining } = await collectInflightBatches();

    expect(analyzed).toEqual([]);
    expect(submitBatch).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          key: getJobKey(job.link),
          prompt: "raw jd\n\nExtract qualifications only.",
          systemInstruction: "sys",
        }),
      ],
      expect.any(String)
    );
    expect(remaining).toEqual([
      expect.objectContaining({
        name: "batches/quals",
        phase: "qualifications",
        jobs: [expect.objectContaining({ role: job.role, jd: screen })],
        screenCosts: { [getJobKey(job.link)]: 0.001 },
      }),
    ]);
  });

  it("merges a qualification batch onto the screened JD", async () => {
    const job = makeJob();
    const screen: JD = {
      citizenship: false,
      sponsorship: true,
      qualifications: null,
      countries: ["USA"],
      location: "Austin, TX",
      category: JobCategory.ENTRY_LEVEL,
      season: "None",
    };
    readJsonFileMock.mockResolvedValue([
      {
        name: "batches/quals",
        submittedAt: "2026-09-01T00:00:00.000Z",
        phase: "qualifications",
        jobs: [{ ...job, jd: screen }],
        screenCosts: { [getJobKey(job.link)]: 0.001 },
      },
    ]);
    getAIProviderMock.mockReturnValue({
      getBatch: vi.fn().mockResolvedValue({
        state: "succeeded",
        durationMs: 1_000,
        results: [
          {
            key: getJobKey(job.link),
            result: JSON.stringify({ qualifications: ["TypeScript"] }),
            cost: 0.004,
          },
        ],
      }),
    });

    const { analyzed } = await collectInflightBatches();

    expect(analyzeQualificationsMock).not.toHaveBeenCalled();
    expect(getRawJDMock).not.toHaveBeenCalled();
    expect(analyzed).toEqual([
      expect.objectContaining({
        cost: 0.005,
        jd: expect.objectContaining({
          category: JobCategory.ENTRY_LEVEL,
          qualifications: ["TypeScript"],
        }),
      }),
    ]);
  });

  it("retries a spilled qualification result once and adds both costs", async () => {
    const job = makeJob();
    const screen: JD = {
      citizenship: false,
      sponsorship: true,
      qualifications: null,
      countries: ["USA"],
      location: "Austin, TX",
      category: JobCategory.ENTRY_LEVEL,
      season: "None",
    };
    const spilled = {
      qualifications: [`Bachelor${"\n".repeat(40)}---END JD TEXT---`],
    };
    readJsonFileMock.mockResolvedValue([
      {
        name: "batches/quals",
        submittedAt: "2026-09-01T00:00:00.000Z",
        phase: "qualifications",
        jobs: [{ ...job, jd: screen }],
        screenCosts: { [getJobKey(job.link)]: 0.001 },
      },
    ]);
    getRawJDMock.mockResolvedValue({ jd: "raw jd", error: JD_FETCH_OK });
    analyzeQualificationsMock.mockResolvedValue({
      result: JSON.stringify({ qualifications: ["TypeScript"] }),
      cost: 0.02,
    });
    getAIProviderMock.mockReturnValue({
      getBatch: vi.fn().mockResolvedValue({
        state: "succeeded",
        durationMs: 1_000,
        results: [
          {
            key: getJobKey(job.link),
            result: JSON.stringify(spilled),
            cost: 0.004,
          },
        ],
      }),
    });

    const { analyzed } = await collectInflightBatches();

    expect(analyzeQualificationsMock).not.toHaveBeenCalled();
    expect(analyzed).toEqual([
      expect.objectContaining({
        cost: 0.005,
        jd: expect.objectContaining({ qualifications: null }),
      }),
    ]);
  });

  it("adds the failed qualification retry cost and keeps the screened jd", async () => {
    const job = makeJob();
    const screen: JD = {
      citizenship: false,
      sponsorship: true,
      qualifications: null,
      countries: ["USA"],
      location: "Austin, TX",
      category: JobCategory.ENTRY_LEVEL,
      season: "None",
    };
    const spilled = {
      qualifications: [`Bachelor${"\n".repeat(40)}---END JD TEXT---`],
    };
    readJsonFileMock.mockResolvedValue([
      {
        name: "batches/quals",
        submittedAt: "2026-09-01T00:00:00.000Z",
        phase: "qualifications",
        jobs: [{ ...job, jd: screen }],
        screenCosts: { [getJobKey(job.link)]: 0.001 },
      },
    ]);
    getRawJDMock.mockResolvedValue({ jd: "raw jd", error: JD_FETCH_OK });
    analyzeQualificationsMock.mockResolvedValue({ result: null, cost: 0.02 });
    getAIProviderMock.mockReturnValue({
      getBatch: vi.fn().mockResolvedValue({
        state: "succeeded",
        durationMs: 1_000,
        results: [
          {
            key: getJobKey(job.link),
            result: JSON.stringify(spilled),
            cost: 0.004,
          },
        ],
      }),
    });

    const { analyzed } = await collectInflightBatches();

    expect(analyzeQualificationsMock).not.toHaveBeenCalled();
    expect(analyzed).toEqual([
      expect.objectContaining({
        cost: 0.005,
        jd: expect.objectContaining({ qualifications: null }),
      }),
    ]);
  });

  it("refetches an unparsed qualification result and adds that cost", async () => {
    const job = makeJob();
    const screen: JD = {
      citizenship: false,
      sponsorship: true,
      qualifications: null,
      countries: ["USA"],
      location: "Austin, TX",
      category: JobCategory.ENTRY_LEVEL,
      season: "None",
    };
    readJsonFileMock.mockResolvedValue([
      {
        name: "batches/quals",
        submittedAt: "2026-09-01T00:00:00.000Z",
        phase: "qualifications",
        jobs: [{ ...job, jd: screen }],
        screenCosts: { [getJobKey(job.link)]: 0.001 },
      },
    ]);
    getRawJDMock.mockResolvedValue({ jd: "raw jd", error: JD_FETCH_OK });
    analyzeQualificationsMock.mockResolvedValue({
      result: JSON.stringify({ qualifications: ["TypeScript"] }),
      cost: 0.02,
    });
    getAIProviderMock.mockReturnValue({
      getBatch: vi.fn().mockResolvedValue({
        state: "succeeded",
        durationMs: 1_000,
        results: [
          {
            key: getJobKey(job.link),
            result: "not-json",
            cost: 0.004,
          },
        ],
      }),
    });

    const { analyzed } = await collectInflightBatches();

    expect(analyzeQualificationsMock).not.toHaveBeenCalled();
    expect(analyzed).toEqual([
      expect.objectContaining({
        cost: 0.005,
        jd: expect.objectContaining({ qualifications: null }),
      }),
    ]);
  });

  it("does not extract qualifications in real time when the provider has no Batch API", async () => {
    const job = { ...makeJob(), role: "Junior Software Engineer" };
    readNdjsonFileIfExistsMock.mockResolvedValue([job]);
    getRawJDMock.mockResolvedValue({ jd: "raw jd", error: JD_FETCH_OK });
    getAIProviderMock.mockReturnValue({});

    const result = await submitQueuedJobs();

    expect(analyzeJDMock).not.toHaveBeenCalled();
    expect(analyzeQualificationsMock).not.toHaveBeenCalled();
    expect(result).toEqual({ submitted: 0, analyzed: [], failed: 0 });
    expect(queuedLine(job.link)).toMatchObject({ link: job.link });
  });
});

beforeEach(() => {
  if (CONFIG.ai.enabled) CONFIG.ai.qualifications = true;
});
