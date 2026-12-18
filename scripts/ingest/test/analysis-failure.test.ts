import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Job } from "@/types";

import { JD_FETCH_OK } from "@/modules/posting/jd";
import { Posting } from "@/modules/posting/posting";

const analyzeJDMock = vi.hoisted(() => vi.fn());
const dataMocks = vi.hoisted(() => ({
  urls: { save: vi.fn() },
  jobs: { append: vi.fn() },
  opportunities: { load: vi.fn(), append: vi.fn(), replace: vi.fn() },
}));
const enqueueBatchJobsMock = vi.hoisted(() => vi.fn());
const buildCompanyListMock = vi.hoisted(() => vi.fn());
const loggerMocks = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock("@/modules/posting/analysis/ai", () => ({
  default: analyzeJDMock,
  analyzeQualifications: vi.fn(),
}));

vi.mock("@/store", () => dataMocks);

vi.mock("@/modules/posting/batch", () => ({
  enqueueBatchJobs: enqueueBatchJobsMock,
}));

vi.mock("@/modules/employer/build", () => ({
  buildCompanyList: buildCompanyListMock,
}));

vi.mock("@/utils/logger", () => ({
  logger: loggerMocks,
}));

import { processJobs } from "../index";

const getRawJDSpy = vi.spyOn(Posting.prototype, "getRawJD");

const job: Job = {
  company: "Acme",
  role: "Account Executive",
  link: "https://careers.example.com/jobs/1",
  location: "Austin, TX",
};

async function ingestTwice() {
  const context = { urls: new Set<string>(), keys: new Set<string>(), currentId: 0 };
  const first = await processJobs({ jobs: [job], ...context });
  const second = await processJobs({ jobs: [job], ...context });
  return { first, second, context };
}

describe("ingest analysis failures", () => {
  beforeEach(() => {
    vi.stubEnv("AI_MODE", undefined);
    analyzeJDMock.mockReset();
    getRawJDSpy.mockReset().mockResolvedValue({ jd: "Acme is hiring.", error: JD_FETCH_OK });
    dataMocks.opportunities.load.mockReset().mockResolvedValue([]);
    dataMocks.opportunities.append.mockReset().mockResolvedValue(undefined);
    dataMocks.jobs.append.mockReset().mockResolvedValue(undefined);
    dataMocks.urls.save.mockReset().mockResolvedValue(undefined);
    enqueueBatchJobsMock.mockReset().mockResolvedValue(undefined);
    buildCompanyListMock.mockReset().mockResolvedValue(undefined);
    for (const mock of Object.values(loggerMocks)) mock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("skips a non-candidate without fetching, calling AI, or queueing", async () => {
    expect(Posting.from(job).shouldBatchAnalyze()).toBe(false);

    const { first, second, context } = await ingestTwice();

    expect(first).toMatchObject({ count: 0, failed: 0, skipped: 1, batched: 0 });
    expect(second).toMatchObject({ count: 0, failed: 0, skipped: 1, batched: 0 });
    expect(context.urls).toEqual(new Set([job.link]));
    expect(getRawJDSpy).not.toHaveBeenCalled();
    expect(analyzeJDMock).not.toHaveBeenCalled();
    expect(enqueueBatchJobsMock).not.toHaveBeenCalled();
    expect(dataMocks.jobs.append).not.toHaveBeenCalled();
    expect(dataMocks.opportunities.append).toHaveBeenCalled();
  });
});
