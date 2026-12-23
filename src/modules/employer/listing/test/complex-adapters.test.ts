import { beforeEach, describe, expect, it, vi } from "vitest";

import type * as CompanyUtils from "@/modules/posting/screening";

vi.mock("@/modules/posting/screening", async (importOriginal) => {
  const actual = await importOriginal<typeof CompanyUtils>();
  return { ...actual, isTarget: vi.fn(() => true) };
});

vi.mock("@/store", () => ({ errorLog: { append: vi.fn() } }));

import type { Company } from "@/types";

import { Board } from "../../employer";
import { icimsBoard } from "../icims";
import { phenomBoard } from "../phenom";
import { radancyBoard } from "../radancy";
import { workdayBoard } from "../workday";

import { getJobKey, toJobKeySet } from "@/modules/ats/job-key";
import { isTarget } from "@/modules/posting/screening";
import { errorLog } from "@/store";
import { logger } from "@/utils/logger";

const mockFetch = vi.fn<typeof fetch>();

function response(body: string, url: string, headers?: HeadersInit): Response {
  const result = new Response(body, { headers });
  Object.defineProperty(result, "url", { value: url });
  return result;
}

function jsonResponse(data: unknown, url: string): Response {
  return response(JSON.stringify(data), url, { "content-type": "application/json" });
}

const workdayDiscoveryCompany: Company = {
  name: "acme",
  ats: "workday",
  identifier: "acme-external",
  domain: "https://acme.wd1.myworkdayjobs.com/en-US/external",
  page: "https://acme.wd1.myworkdayjobs.com/wday/cxs/acme/external/jobs",
  urls: [],
};

function workdayPosting(id: number, postedOn?: string) {
  return {
    title: `Software Engineer ${id}`,
    ...(postedOn ? { postedOn } : {}),
    locationsText: "Remote",
    externalPath: `/job/Engineer_R${id}`,
  };
}

function workdayFullPage(start: number, postedOn?: string) {
  return Array.from({ length: 20 }, (_, index) => workdayPosting(start + index, postedOn));
}

function workdayLink(id: number): string {
  return `${workdayDiscoveryCompany.domain}/job/Engineer_R${id}`;
}

function requestedOffsets(): number[] {
  return mockFetch.mock.calls.map((call) => JSON.parse(String(call[1]?.body)).offset as number);
}

describe("complex ATS adapters", () => {
  beforeEach(() => {
    mockFetch.mockReset();
    vi.mocked(errorLog.append).mockReset();
    vi.mocked(isTarget).mockReset().mockReturnValue(true);
    vi.stubGlobal("fetch", mockFetch);
  });

  it("exposes stateless singleton fetchers through the common contract", () => {
    expect(workdayBoard).toBeInstanceOf(Board);
    expect(icimsBoard).toBeInstanceOf(Board);
    expect(phenomBoard).toBeInstanceOf(Board);
    expect(radancyBoard).toBeInstanceOf(Board);
    expect(Object.keys(workdayBoard)).toEqual(["ats"]);
    expect(Object.keys(icimsBoard)).toEqual(["ats"]);
    expect(Object.keys(phenomBoard)).toEqual(["ats"]);
    expect(Object.keys(radancyBoard)).toEqual(["ats"]);
  });

  it("keeps Workday pagination for jobs posted today", async () => {
    const company: Company = {
      name: "acme",
      ats: "workday",
      identifier: "acme-external",
      domain: "https://acme.wd1.myworkdayjobs.com/en-US/external",
      page: "https://acme.wd1.myworkdayjobs.com/wday/cxs/acme/external/jobs",
      urls: [],
    };
    const jobPostings = Array.from({ length: 20 }, (_, index) => ({
      title: `Software Engineer ${index}`,
      postedOn: "Posted Today",
      locationsText: "Remote",
      externalPath: `/job/${index}`,
    }));

    mockFetch
      .mockResolvedValueOnce(jsonResponse({ jobPostings }, company.page))
      .mockResolvedValueOnce(jsonResponse({ jobPostings: [] }, company.page));

    const jobs = await workdayBoard.fetch(company, new Set(), AbortSignal.timeout(1000));

    expect(jobs).toHaveLength(20);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(mockFetch.mock.calls[0][1]?.body))).toMatchObject({
      limit: 20,
      offset: 0,
    });
    expect(JSON.parse(String(mockFetch.mock.calls[1][1]?.body))).toMatchObject({
      limit: 20,
      offset: 20,
    });
  });

  it("lists all Workday jobs rather than only posts from today", async () => {
    const company: Company = {
      name: "acme",
      ats: "workday",
      identifier: "acme-external",
      domain: "https://acme.wd1.myworkdayjobs.com/en-US/external",
      page: "https://acme.wd1.myworkdayjobs.com/wday/cxs/acme/external/jobs",
      urls: [],
    };
    const today = Array.from({ length: 20 }, (_, index) => ({
      title: `Software Engineer ${index}`,
      postedOn: "Posted Today",
      locationsText: "Remote",
      externalPath: `/job/Engineer_R${1000 + index}`,
    }));
    const older = Array.from({ length: 5 }, (_, index) => ({
      title: `Older Engineer ${index}`,
      postedOn: "Posted 3 Days Ago",
      locationsText: "Remote",
      externalPath: `/job/Older_R${2000 + index}`,
    }));

    mockFetch
      .mockResolvedValueOnce(jsonResponse({ jobPostings: today }, company.page))
      .mockResolvedValueOnce(jsonResponse({ jobPostings: older }, company.page));

    const keys = await workdayBoard.listJobKeys(company, AbortSignal.timeout(1000));

    expect(keys?.size).toBe(25);
    expect(keys?.has("workday:acme:R1000")).toBe(true);
    expect(keys?.has("workday:acme:R2004")).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockFetch.mock.calls[0][1]).toMatchObject({
      method: "POST",
      headers: { "Accept-Language": "en-US" },
    });
  });

  describe("Workday location counts", () => {
    const detailUrl = (id: number) =>
      `https://acme.wd1.myworkdayjobs.com/wday/cxs/acme/external/job/Engineer_R${id}`;

    function listing(...postings: object[]) {
      return jsonResponse({ jobPostings: postings }, workdayDiscoveryCompany.page);
    }

    function counted(id: number) {
      return { ...workdayPosting(id, "Posted Today"), locationsText: "2 Locations" };
    }

    it("names the places of a new multi-location job", async () => {
      mockFetch.mockResolvedValueOnce(listing(counted(1), workdayPosting(2, "Posted Today")));
      mockFetch.mockResolvedValueOnce(
        jsonResponse(
          {
            jobPostingInfo: {
              location: "California - San Francisco",
              additionalLocations: ["Washington - Bellevue", "California - San Francisco"],
            },
          },
          detailUrl(1)
        )
      );

      const jobs = await workdayBoard.fetch(
        workdayDiscoveryCompany,
        new Set(),
        AbortSignal.timeout(1000)
      );

      expect(jobs.map((job) => job.location)).toEqual([
        "California - San Francisco, Washington - Bellevue",
        "Remote",
      ]);
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(mockFetch.mock.calls[1]?.[0]).toBe(detailUrl(1));
    });

    it("does not look up known or non-target jobs", async () => {
      vi.mocked(isTarget).mockImplementation((title) => title !== "Software Engineer 2");
      mockFetch.mockResolvedValueOnce(listing(counted(1), counted(2)));

      const jobs = await workdayBoard.fetch(
        workdayDiscoveryCompany,
        toJobKeySet([workdayLink(1)]),
        AbortSignal.timeout(1000)
      );

      expect(jobs).toEqual([]);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it("keeps every job and stops looking up after a failure", async () => {
      mockFetch.mockResolvedValueOnce(listing(counted(1), counted(2)));
      mockFetch.mockResolvedValueOnce(new Response("", { status: 429 }));

      const jobs = await workdayBoard.fetch(
        workdayDiscoveryCompany,
        new Set(),
        AbortSignal.timeout(1000)
      );

      expect(jobs.map((job) => job.location)).toEqual(["2 Locations", "2 Locations"]);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });
  });

  it("keeps Workday jobs already fetched when a later discover page fails", async () => {
    const company: Company = {
      name: "acme",
      ats: "workday",
      identifier: "acme-external",
      domain: "https://acme.wd1.myworkdayjobs.com/en-US/external",
      page: "https://acme.wd1.myworkdayjobs.com/wday/cxs/acme/external/jobs",
      urls: [],
    };
    const today = Array.from({ length: 20 }, (_, index) => ({
      title: `Software Engineer ${index}`,
      postedOn: "Posted Today",
      locationsText: "Remote",
      externalPath: `/job/${index}`,
    }));

    mockFetch
      .mockResolvedValueOnce(jsonResponse({ jobPostings: today }, company.page))
      .mockResolvedValueOnce(new Response("", { status: 500, statusText: "Unavailable" }));

    await expect(workdayBoard.fetch(company, new Set(), AbortSignal.timeout(1000))).resolves.toHaveLength(
      20
    );
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(errorLog.append).toHaveBeenCalledWith("Workday: acme - 500 - Unavailable");
  });

  it("keeps listed Workday jobs when a later page fails", async () => {
    const company: Company = {
      name: "acme",
      ats: "workday",
      identifier: "acme-external",
      domain: "https://acme.wd1.myworkdayjobs.com/en-US/external",
      page: "https://acme.wd1.myworkdayjobs.com/wday/cxs/acme/external/jobs",
      urls: [],
    };
    const today = Array.from({ length: 20 }, (_, index) => ({
      title: `Software Engineer ${index}`,
      postedOn: "Posted Today",
      locationsText: "Remote",
      externalPath: `/job/Engineer_R${1000 + index}`,
    }));

    mockFetch
      .mockResolvedValueOnce(jsonResponse({ jobPostings: today }, company.page))
      .mockResolvedValueOnce(new Response("", { status: 500, statusText: "Unavailable" }));

    const keys = await workdayBoard.listJobKeys(company, AbortSignal.timeout(1000));

    expect(keys?.size).toBe(20);
    expect(keys?.has("workday:acme:R1000")).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(errorLog.append).toHaveBeenCalledWith("Workday: acme - 500 - Unavailable");
  });

  it("drops a known Workday job and stops when the page is short", async () => {
    const company: Company = {
      name: "acme",
      ats: "workday",
      identifier: "acme-external",
      domain: "https://acme.wd1.myworkdayjobs.com/en-US/external",
      page: "https://acme.wd1.myworkdayjobs.com/wday/cxs/acme/external/jobs",
      urls: [],
    };
    const known = `${company.domain}/job/Engineer_R1000`;

    mockFetch.mockResolvedValueOnce(
      jsonResponse(
        {
          jobPostings: [
            {
              title: "Platform Engineer",
              postedOn: "Posted Today",
              locationsText: "Remote",
              externalPath: "/job/Engineer_R2000",
            },
            {
              title: "Known Engineer",
              postedOn: "Posted Today",
              locationsText: "NYC",
              externalPath: "/job/Engineer_R1000",
            },
            {
              title: "Quant Engineer",
              postedOn: "Posted Yesterday",
              locationsText: "SF",
              externalPath: "/job/Engineer_R3000",
            },
          ],
        },
        company.page
      )
    );

    const jobs = await workdayBoard.fetch(
      company,
      toJobKeySet([`${known}?src=1`]),
      AbortSignal.timeout(1000)
    );

    expect(jobs.map((job) => job.link)).toEqual([`${company.domain}/job/Engineer_R2000`]);
    expect(mockFetch).toHaveBeenCalledOnce();
  });

  it("requests the next page when the first full page is entirely older", async () => {
    const signal = new AbortController().signal;
    mockFetch
      .mockResolvedValueOnce(
        jsonResponse(
          { jobPostings: workdayFullPage(0, "Posted Yesterday") },
          workdayDiscoveryCompany.page
        )
      )
      .mockResolvedValueOnce(
        jsonResponse(
          { jobPostings: [workdayPosting(100, "Posted Today")] },
          workdayDiscoveryCompany.page
        )
      );

    const jobs = await workdayBoard.fetch(workdayDiscoveryCompany, new Set(), signal);

    expect(requestedOffsets()).toEqual([0, 20]);
    expect(jobs.map((job) => job.link)).toEqual([workdayLink(100)]);
    expect(mockFetch.mock.calls[0]?.[1]).toMatchObject({
      method: "POST",
      headers: { "Content-Type": "application/json", "Accept-Language": "en-US" },
      signal,
    });
    expect(JSON.parse(String(mockFetch.mock.calls[0]?.[1]?.body))).toEqual({
      appliedFacets: {},
      limit: 20,
      offset: 0,
    });
  });

  it("continues after one full page of older jobs and resets when a later page hits", async () => {
    const todayThenOld = [
      ...workdayFullPage(0, "Posted Today").slice(0, 19),
      workdayPosting(19, "Posted Yesterday"),
    ];
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ jobPostings: todayThenOld }, workdayDiscoveryCompany.page))
      .mockResolvedValueOnce(
        jsonResponse(
          { jobPostings: workdayFullPage(100, "Posted Yesterday") },
          workdayDiscoveryCompany.page
        )
      )
      .mockResolvedValueOnce(
        jsonResponse(
          { jobPostings: workdayFullPage(200, "Posted Today") },
          workdayDiscoveryCompany.page
        )
      )
      .mockResolvedValueOnce(
        jsonResponse(
          { jobPostings: workdayFullPage(300, "Posted Yesterday") },
          workdayDiscoveryCompany.page
        )
      )
      .mockResolvedValueOnce(
        jsonResponse(
          { jobPostings: workdayFullPage(400, "Posted Yesterday") },
          workdayDiscoveryCompany.page
        )
      );

    const jobs = await workdayBoard.fetch(workdayDiscoveryCompany, new Set(), AbortSignal.timeout(1000));

    expect(requestedOffsets()).toEqual([0, 20, 40, 60, 80]);
    expect(jobs.map((job) => job.link)).toEqual([
      ...Array.from({ length: 19 }, (_, index) => workdayLink(index)),
      ...Array.from({ length: 20 }, (_, index) => workdayLink(200 + index)),
    ]);
  });

  it("stops after two consecutive full pages with no dated hits", async () => {
    mockFetch
      .mockResolvedValueOnce(
        jsonResponse(
          { jobPostings: workdayFullPage(0, "Posted Yesterday") },
          workdayDiscoveryCompany.page
        )
      )
      .mockResolvedValueOnce(
        jsonResponse(
          { jobPostings: workdayFullPage(20, "Posted Yesterday") },
          workdayDiscoveryCompany.page
        )
      )
      .mockImplementation(() => {
        throw new Error("requested a third page");
      });

    await expect(
      workdayBoard.fetch(workdayDiscoveryCompany, new Set(), AbortSignal.timeout(1000))
    ).resolves.toEqual([]);
    expect(requestedOffsets()).toEqual([0, 20]);
  });

  it("treats a job with no postedOn as a dated hit and resets the gap", async () => {
    const undatedPage = [...workdayFullPage(20, "Posted Yesterday").slice(0, 19), workdayPosting(39)];
    mockFetch
      .mockResolvedValueOnce(
        jsonResponse(
          { jobPostings: workdayFullPage(0, "Posted Yesterday") },
          workdayDiscoveryCompany.page
        )
      )
      .mockResolvedValueOnce(jsonResponse({ jobPostings: undatedPage }, workdayDiscoveryCompany.page))
      .mockResolvedValueOnce(
        jsonResponse(
          { jobPostings: workdayFullPage(40, "Posted Yesterday") },
          workdayDiscoveryCompany.page
        )
      )
      .mockResolvedValueOnce(
        jsonResponse(
          { jobPostings: workdayFullPage(60, "Posted Yesterday") },
          workdayDiscoveryCompany.page
        )
      );

    const jobs = await workdayBoard.fetch(workdayDiscoveryCompany, new Set(), AbortSignal.timeout(1000));

    expect(requestedOffsets()).toEqual([0, 20, 40, 60]);
    expect(jobs.map((job) => job.link)).toEqual([workdayLink(39)]);
  });

  it("stops on an empty page without treating it as a full page of older jobs", async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse({ jobPostings: [] }, workdayDiscoveryCompany.page)
    );

    await expect(
      workdayBoard.fetch(workdayDiscoveryCompany, new Set(), AbortSignal.timeout(1000))
    ).resolves.toEqual([]);
    expect(requestedOffsets()).toEqual([0]);
  });

  it("keeps a short page of jobs posted today and does not request another page", async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse({ jobPostings: [workdayPosting(7, "Posted Today")] }, workdayDiscoveryCompany.page)
    );

    const jobs = await workdayBoard.fetch(workdayDiscoveryCompany, new Set(), AbortSignal.timeout(1000));

    expect(requestedOffsets()).toEqual([0]);
    expect(jobs.map((job) => job.link)).toEqual([workdayLink(7)]);
  });

  it("requests exactly 20 pages while every full page still has a dated hit", async () => {
    const signal = new AbortController().signal;
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    mockFetch.mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { offset: number };
      return jsonResponse(
        { jobPostings: workdayFullPage(body.offset, "Posted Today") },
        workdayDiscoveryCompany.page
      );
    });

    try {
      const jobs = await workdayBoard.fetch(workdayDiscoveryCompany, new Set(), signal);

      expect(requestedOffsets()).toEqual(Array.from({ length: 20 }, (_, index) => index * 20));
      expect(jobs).toHaveLength(400);
      expect(mockFetch.mock.calls.every((call) => call[1]?.signal === signal)).toBe(true);
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ company: "acme", pages: 20 }),
        "⚠️ Workday hit MAX_PAGES limit"
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("returns no jobs when the first Workday page fails", async () => {
    mockFetch.mockResolvedValueOnce(new Response("", { status: 500, statusText: "Unavailable" }));

    await expect(
      workdayBoard.fetch(workdayDiscoveryCompany, new Set(), AbortSignal.timeout(1000))
    ).resolves.toEqual([]);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(errorLog.append).toHaveBeenCalledWith("Workday: acme - 500 - Unavailable");
  });

  it("keeps earlier jobs when the probe page fails", async () => {
    const openedByOld = [
      ...workdayFullPage(0, "Posted Today").slice(0, 19),
      workdayPosting(19, "Posted Yesterday"),
    ];
    const kept = openedByOld.slice(0, 19).map((job) => `${workdayDiscoveryCompany.domain}${job.externalPath}`);
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ jobPostings: openedByOld }, workdayDiscoveryCompany.page))
      .mockResolvedValueOnce(new Response("", { status: 500, statusText: "Unavailable" }));

    const jobs = await workdayBoard.fetch(workdayDiscoveryCompany, new Set(), AbortSignal.timeout(1000));

    expect(requestedOffsets()).toEqual([0, 20]);
    expect(jobs.map((job) => job.link)).toEqual(kept);
    expect(errorLog.append).toHaveBeenCalledWith("Workday: acme - 500 - Unavailable");
  });

  it("keeps earlier jobs when a later page is not valid JSON", async () => {
    const openedByOld = [
      ...workdayFullPage(0, "Posted Today").slice(0, 19),
      workdayPosting(19, "Posted Yesterday"),
    ];
    const error = vi.spyOn(logger, "error").mockImplementation(() => {});
    mockFetch
      .mockResolvedValueOnce(jsonResponse({ jobPostings: openedByOld }, workdayDiscoveryCompany.page))
      .mockResolvedValueOnce(
        new Response("not-json", { status: 200, headers: { "content-type": "application/json" } })
      );

    try {
      const jobs = await workdayBoard.fetch(workdayDiscoveryCompany, new Set(), AbortSignal.timeout(1000));

      expect(requestedOffsets()).toEqual([0, 20]);
      expect(jobs).toHaveLength(19);
      expect(error).toHaveBeenCalledWith(
        expect.objectContaining({ company: "acme", url: workdayDiscoveryCompany.page }),
        expect.stringContaining("Workday JSON parse error")
      );
    } finally {
      error.mockRestore();
    }
  });

  it("keeps earlier jobs when the caller aborts before the probe page", async () => {
    const controller = new AbortController();
    const openedByOld = [
      ...workdayFullPage(0, "Posted Today").slice(0, 19),
      workdayPosting(19, "Posted Yesterday"),
    ];
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    mockFetch.mockImplementation(async () => {
      controller.abort();
      return jsonResponse({ jobPostings: openedByOld }, workdayDiscoveryCompany.page);
    });

    try {
      const jobs = await workdayBoard.fetch(workdayDiscoveryCompany, new Set(), controller.signal);

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(jobs).toHaveLength(19);
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ company: "acme" }),
        "⚠️ Workday aborted before fetch"
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("keeps earlier jobs when a later fetch times out or aborts", async () => {
    const openedByOld = [
      ...workdayFullPage(0, "Posted Today").slice(0, 19),
      workdayPosting(19, "Posted Yesterday"),
    ];
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});

    try {
      for (const name of ["TimeoutError", "AbortError"] as const) {
        mockFetch.mockReset();
        warn.mockClear();
        mockFetch
          .mockResolvedValueOnce(jsonResponse({ jobPostings: openedByOld }, workdayDiscoveryCompany.page))
          .mockRejectedValueOnce(new DOMException(name, name));

        const jobs = await workdayBoard.fetch(
          workdayDiscoveryCompany,
          new Set(),
          AbortSignal.timeout(1000)
        );

        expect(requestedOffsets()).toEqual([0, 20]);
        expect(jobs).toHaveLength(19);
        expect(warn).toHaveBeenCalledWith(
          expect.objectContaining({ company: "acme", url: workdayDiscoveryCompany.page }),
          "⚠️ Workday request aborted"
        );
      }
    } finally {
      warn.mockRestore();
    }
  });

  it("keeps paging when every dated hit on the page is already known", async () => {
    const known = toJobKeySet(Array.from({ length: 20 }, (_, index) => workdayLink(index)));
    mockFetch
      .mockResolvedValueOnce(
        jsonResponse({ jobPostings: workdayFullPage(0, "Posted Today") }, workdayDiscoveryCompany.page)
      )
      .mockResolvedValueOnce(
        jsonResponse(
          { jobPostings: workdayFullPage(100, "Posted Yesterday") },
          workdayDiscoveryCompany.page
        )
      )
      .mockResolvedValueOnce(
        jsonResponse({ jobPostings: [workdayPosting(200, "Posted Today")] }, workdayDiscoveryCompany.page)
      );

    const jobs = await workdayBoard.fetch(workdayDiscoveryCompany, known, AbortSignal.timeout(1000));

    expect(requestedOffsets()).toEqual([0, 20, 40]);
    expect(jobs.map((job) => job.link)).toEqual([workdayLink(200)]);
  });

  it("keeps paging liveness through full pages of older jobs", async () => {
    mockFetch
      .mockResolvedValueOnce(
        jsonResponse(
          { jobPostings: workdayFullPage(0, "Posted Yesterday") },
          workdayDiscoveryCompany.page
        )
      )
      .mockResolvedValueOnce(
        jsonResponse(
          { jobPostings: workdayFullPage(20, "Posted Yesterday") },
          workdayDiscoveryCompany.page
        )
      )
      .mockResolvedValueOnce(
        jsonResponse(
          { jobPostings: workdayFullPage(40, "Posted Yesterday") },
          workdayDiscoveryCompany.page
        )
      )
      .mockResolvedValueOnce(jsonResponse({ jobPostings: [] }, workdayDiscoveryCompany.page));

    const keys = await workdayBoard.listJobKeys(workdayDiscoveryCompany, AbortSignal.timeout(1000));

    expect(requestedOffsets()).toEqual([0, 20, 40, 60]);
    expect(keys?.size).toBe(60);
    expect(keys?.has(getJobKey(workdayLink(0)))).toBe(true);
    expect(keys?.has(getJobKey(workdayLink(59)))).toBe(true);
  });

  it("parses iCIMS HTML without mutating the caller's key set", async () => {
    const company: Company = {
      name: "acme",
      ats: "icims",
      identifier: "acme",
      domain: "https://careers-acme.icims.com",
      page: "https://careers-acme.icims.com/jobs/search",
      urls: [],
    };
    const knownKeys = toJobKeySet(["https://careers-acme.icims.com/jobs/1/existing-job"]);
    const html = `
      <div class="iCIMS_JobsTable">
        <a href="/jobs/2/software-engineer/job?in_iframe=1">
          <h3>Software Engineer</h3>
          <span>US-CA-San Francisco</span>
        </a>
      </div>
    `;

    mockFetch.mockResolvedValueOnce(response(html, `${company.page}?pr=0`));

    const jobs = await icimsBoard.fetch(company, knownKeys, AbortSignal.timeout(1000));

    expect(jobs).toEqual([
      {
        company: "Acme",
        role: "Software Engineer",
        link: "https://careers-acme.icims.com/jobs/2/software-engineer/job",
        location: "US-CA-San Francisco",
      },
    ]);
    expect([...knownKeys]).toEqual(["icims:careers-acme.icims.com:1"]);
  });

  it("drops a known iCIMS job after tracking parameters are removed", async () => {
    const company: Company = {
      name: "acme",
      ats: "icims",
      identifier: "acme",
      domain: "https://careers-acme.icims.com",
      page: "https://careers-acme.icims.com/jobs/search",
      urls: [],
    };
    const html = `
      <div class="iCIMS_JobsTable">
        <a href="/jobs/1/known-engineer/job?in_iframe=1&mobile=true">
          <h3>Software Engineer</h3>
          <span>US-CA-San Francisco</span>
        </a>
      </div>
      <div class="iCIMS_JobsTable">
        <a href="/jobs/2/platform-engineer/job?mobile=true">
          <h3>Platform Engineer</h3>
          <span>US-NY-New York</span>
        </a>
      </div>
    `;

    mockFetch.mockResolvedValueOnce(response(html, `${company.page}?pr=0`));

    const jobs = await icimsBoard.fetch(
      company,
      toJobKeySet(["https://careers-acme.icims.com/jobs/1/known-engineer/job?in_iframe=1"]),
      AbortSignal.timeout(1000)
    );

    expect(jobs).toEqual([
      {
        company: "Acme",
        role: "Platform Engineer",
        link: "https://careers-acme.icims.com/jobs/2/platform-engineer/job",
        location: "US-NY-New York",
      },
    ]);
    expect(mockFetch).toHaveBeenCalledOnce();
  });

  function jibeJob(id: number, postedDate: string, title = `Software Engineer ${id}`) {
    return {
      data: {
        req_id: String(id),
        title,
        full_location: "Herndon, Virginia",
        posted_date: postedDate,
        apply_url: `https://careers-acme.icims.com/jobs/${id}/login`,
      },
    };
  }

  it("follows a retired iCIMS portal to its Jibe listing API", async () => {
    const company: Company = {
      name: "acme",
      ats: "icims",
      identifier: "acme",
      domain: "https://careers-acme.icims.com",
      page: "https://careers-acme.icims.com/jobs/search",
      urls: [],
    };
    const redirect = "<script>location.href = 'https:\\/\\/careers.acme.com\\/jobs'</script>";
    const jobs = Array.from({ length: 3 }, (_, index) => jibeJob(index + 1, "2020-01-01"));

    mockFetch
      .mockResolvedValueOnce(response(redirect, `${company.page}?pr=0`))
      .mockResolvedValueOnce(jsonResponse({ jobs }, "https://careers.acme.com/api/jobs"));

    const keys = await icimsBoard.listJobKeys(company, AbortSignal.timeout(1000));

    expect(keys).toEqual(
      new Set(["icims:careers.acme.com:1", "icims:careers.acme.com:2", "icims:careers.acme.com:3"])
    );
    expect(String(mockFetch.mock.calls[1][0])).toMatch(
      /^https:\/\/careers\.acme\.com\/api\/jobs\?/
    );
  });

  it("reads Jibe rows directly and stops at the first stale page", async () => {
    const company: Company = {
      name: "Acme Corp",
      ats: "icims",
      identifier: "careers.acme.com",
      domain: "https://careers.acme.com",
      page: "https://careers.acme.com/api/jobs",
      urls: [],
    };
    const today = new Date().toISOString();
    const firstPage = [
      ...Array.from({ length: 99 }, (_, index) => jibeJob(index + 1, today)),
      jibeJob(100, "2020-01-01"),
    ];

    mockFetch.mockResolvedValueOnce(jsonResponse({ jobs: firstPage }, company.page));

    const jobs = await icimsBoard.fetch(
      company,
      toJobKeySet(["https://careers.acme.com/jobs/1?icims=1"]),
      AbortSignal.timeout(1000)
    );

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(jobs).toHaveLength(98);
    expect(jobs[0]).toEqual({
      company: "Acme Corp",
      role: "Software Engineer 2",
      link: "https://careers.acme.com/jobs/2?icims=1",
      location: "Herndon, Virginia",
    });
  });

  it("keeps an empty listing when an iCIMS portal redirects to a non-Jibe site", async () => {
    const company: Company = {
      name: "americas",
      ats: "icims",
      identifier: "americas",
      domain: "https://careers-americas.icims.com",
      page: "https://careers-americas.icims.com/jobs/search",
      urls: [],
    };
    const redirect = "<script>location.href = 'https:\\/\\/www.example.com\\/careers'</script>";

    mockFetch
      .mockResolvedValueOnce(response(redirect, `${company.page}?pr=0`))
      .mockResolvedValueOnce(new Response("Not Found", { status: 404 }));

    expect(await icimsBoard.listJobKeys(company, AbortSignal.timeout(1000))).toEqual(new Set());
  });

  it.each([
    "https://careers-acme.icims.com/jobs/261797/job?mobile=true&needsRedirect=false",
    "https://api.icims.com/v1/companies/acme/jobs",
  ])("lists the portal search page when the stored page is %s", async (page) => {
    const company: Company = {
      name: "acme",
      ats: "icims",
      identifier: "acme",
      domain: "https://careers-acme.icims.com",
      page,
      urls: [],
    };
    mockFetch.mockResolvedValueOnce(response("<html></html>", page));

    await icimsBoard.listJobKeys(company, AbortSignal.timeout(1000));

    expect(String(mockFetch.mock.calls[0][0])).toBe(
      "https://careers-acme.icims.com/jobs/search?in_iframe=1&pr=0"
    );
  });

  it.each([
    [
      "https://api.icims.com/v1/companies/acme/jobs",
      "https://careers-acme.icims.com",
      "https://careers-acme.icims.com/jobs/search",
    ],
    [
      "https://campus-acme.icims.com/jobs/261797/job?mobile=true&needsRedirect=false",
      "https://campus-acme.icims.com",
      "https://campus-acme.icims.com/jobs/search",
    ],
    [
      "https://careers-acme.icims.com/jobs/search",
      "https://careers-acme.icims.com",
      "https://careers-acme.icims.com/jobs/search",
    ],
    [
      "https://careers.acme.com/api/jobs",
      "https://careers.acme.com",
      "https://careers.acme.com/api/jobs",
    ],
  ])("repairs the stored page %s", (page, domain, expected) => {
    const company: Company = {
      name: "acme",
      ats: "icims",
      identifier: "acme",
      domain,
      page,
      urls: [],
    };

    expect(icimsBoard.repairCompany(company).page).toBe(expected);
  });

  it("writes a failed iCIMS listing to the error log", async () => {
    const company: Company = {
      name: "acme",
      ats: "icims",
      identifier: "acme",
      domain: "https://careers-acme.icims.com",
      page: "https://careers-acme.icims.com/jobs/search",
      urls: [],
    };
    vi.mocked(errorLog.append).mockClear();
    mockFetch.mockResolvedValueOnce(new Response("Gone", { status: 410, statusText: "Gone" }));

    await expect(
      icimsBoard.fetch(company, new Set(), AbortSignal.timeout(1000))
    ).resolves.toEqual([]);
    expect(errorLog.append).toHaveBeenCalledWith(
      "iCIMS: acme - 410 - Gone (https://careers-acme.icims.com/jobs/search?in_iframe=1&pr=0)"
    );
  });

  it("forms a Jibe row from a listing URL without ?icims=1", async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(
        { jobs: [{ data: { req_id: "1", title: "Engineer", hiring_organization: "Akima, LLC" } }] },
        "https://careers.akima.com/api/jobs"
      )
    );

    const company = await icimsBoard.formCompany(
      new URL("https://careers.akima.com/jobs?keywords=&page=1")
    );

    expect(company).toEqual({
      name: "Akima",
      ats: "icims",
      identifier: "careers.akima.com",
      domain: "https://careers.akima.com",
      page: "https://careers.akima.com/api/jobs",
      urls: [],
    });
  });

  it("reports a failed Jibe row as unknown rather than empty", async () => {
    const company: Company = {
      name: "Acme Corp",
      ats: "icims",
      identifier: "careers.acme.com",
      domain: "https://careers.acme.com",
      page: "https://careers.acme.com/api/jobs",
      urls: [],
    };

    mockFetch.mockResolvedValueOnce(new Response("", { status: 503 }));

    expect(await icimsBoard.listJobKeys(company, AbortSignal.timeout(1000))).toBeNull();
  });

  it("reports a failed iCIMS page as unknown rather than empty", async () => {
    const company: Company = {
      name: "acme",
      ats: "icims",
      identifier: "acme",
      domain: "https://careers-acme.icims.com",
      page: "https://careers-acme.icims.com/jobs/search",
      urls: [],
    };

    mockFetch.mockResolvedValueOnce(new Response("", { status: 503 }));

    expect(await icimsBoard.listJobKeys(company, AbortSignal.timeout(1000))).toBeNull();
  });

  it("lists every Phenom page regardless of age for job keys", async () => {
    const company: Company = {
      name: "acme",
      ats: "phenom",
      identifier: "careers.acme.com",
      domain: "https://careers.acme.com",
      page: "https://careers.acme.com",
      urls: [],
    };
    const pages = [Array.from({ length: 100 }, (_, index) => `R${index}`), ["R100"]];
    const froms: number[] = [];

    mockFetch.mockImplementation(async (input, init) => {
      const url = String(input);

      if (!url.endsWith("/widgets")) {
        return response(
          `<script>{"csrfToken":"token"}</script>`,
          "https://careers.acme.com/us/en/"
        );
      }

      const { from } = JSON.parse(String(init?.body)) as { from: number };
      froms.push(from);
      const jobs = (pages[from / 100] ?? []).map((jobId) => ({
        jobId,
        title: "Accountant",
        postedDate: "2020-01-01T00:00:00Z",
      }));

      return jsonResponse({ refineSearch: { data: { jobs } } }, url);
    });

    const keys = await phenomBoard.listJobKeys(company, AbortSignal.timeout(1000));

    expect(froms).toEqual([0, 100]);
    expect(keys?.size).toBe(101);
    expect(keys?.has(getJobKey("https://careers.acme.com/us/en/job/R100?ph_id=R100"))).toBe(true);
  });

  it("stops Phenom at the first old job and does not request the next page", async () => {
    vi.mocked(isTarget).mockImplementation((title: string) => /engineer/i.test(title));
    const company: Company = {
      name: "acme",
      ats: "phenom",
      identifier: "careers.acme.com",
      domain: "https://careers.acme.com",
      page: "https://careers.acme.com",
      urls: [],
    };
    const recent = new Date().toISOString();
    const jobs = [
      { jobId: "R1", title: "Software Engineer", postedDate: recent },
      { jobId: "R2", title: "Accountant", postedDate: recent },
      { jobId: "R3", title: "Platform Engineer", postedDate: "2020-01-01T00:00:00Z" },
      ...Array.from({ length: 97 }, (_, index) => ({
        jobId: `R${index + 4}`,
        title: "Software Engineer",
        postedDate: recent,
      })),
    ];
    const froms: number[] = [];

    mockFetch.mockImplementation(async (input, init) => {
      const url = String(input);
      if (!url.endsWith("/widgets")) {
        return response(`<script>{"csrfToken":"token"}</script>`, "https://careers.acme.com/us/en/");
      }
      const { from } = JSON.parse(String(init?.body)) as { from: number };
      froms.push(from);
      return jsonResponse({ refineSearch: { data: { jobs } } }, url);
    });

    await expect(phenomBoard.fetch(company, new Set(), AbortSignal.timeout(1000))).resolves.toEqual(
      [
        {
          company: "acme",
          role: "Software Engineer",
          link: "https://careers.acme.com/us/en/job/R1?ph_id=R1",
          location: "",
        },
      ]
    );
    expect(froms).toEqual([0]);
  });

  it("drops a known Phenom job after the tracking parameter is added", async () => {
    vi.mocked(isTarget).mockImplementation((title: string) => /engineer/i.test(title));
    const company: Company = {
      name: "cisco",
      ats: "phenom",
      identifier: "careers.cisco.com",
      domain: "https://careers.cisco.com",
      page: "https://careers.cisco.com",
      urls: [],
    };
    const recent = new Date().toISOString();
    const froms: number[] = [];

    mockFetch.mockImplementation(async (input, init) => {
      const url = String(input);
      if (!url.endsWith("/widgets")) {
        return response(
          `<script>{"csrfToken":"token"}</script>`,
          "https://careers.cisco.com/global/en/"
        );
      }
      const { from } = JSON.parse(String(init?.body)) as { from: number };
      froms.push(from);
      return jsonResponse(
        {
          refineSearch: {
            data: {
              jobs: [
                { jobId: "R1", title: "Platform Engineer", postedDate: recent, location: "Remote" },
                { jobId: "R2", title: "Accountant", postedDate: recent, location: "NYC" },
                { jobId: "R3", title: "Known Engineer", postedDate: recent, location: "SF" },
                { jobId: "R4", title: "Quant Engineer", postedDate: recent, location: "Austin" },
              ],
            },
          },
        },
        url
      );
    });

    const jobs = await phenomBoard.fetch(
      company,
      toJobKeySet(["https://careers.cisco.com/global/en/job/R3"]),
      AbortSignal.timeout(1000)
    );

    expect(jobs.map((job) => job.link)).toEqual([
      "https://careers.cisco.com/global/en/job/R1?ph_id=R1",
      "https://careers.cisco.com/global/en/job/R4?ph_id=R4",
    ]);
    expect(froms).toEqual([0]);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("isolates concurrent Phenom sessions, cookies, CSRF tokens, and links", async () => {
    const companies: Company[] = ["alpha", "beta"].map((name) => ({
      name,
      ats: "phenom",
      identifier: name,
      domain: `https://${name}.example`,
      page: `https://${name}.example`,
      urls: [],
    }));
    const widgetRequests: Array<{ url: string; csrf: string | null; cookie: string | null }> = [];

    mockFetch.mockImplementation(async (input, init) => {
      const url = String(input);
      const host = new URL(url).hostname.split(".")[0];

      if (!url.endsWith("/widgets")) {
        return response(
          `<script>{"csrfToken":"token-${host}","companyName":"${host.toUpperCase()}"}</script>`,
          url,
          { "set-cookie": `session=${host}; Path=/; HttpOnly` }
        );
      }

      const headers = new Headers(init?.headers);
      widgetRequests.push({
        url,
        csrf: headers.get("x-csrf-token"),
        cookie: headers.get("cookie"),
      });

      return jsonResponse(
        {
          refineSearch: {
            data: {
              jobs: [
                {
                  jobId: `${host}-job`,
                  title: "Software Engineer",
                  postedDate: new Date().toISOString(),
                  location: "Remote",
                },
              ],
            },
          },
        },
        url
      );
    });

    const [alphaJobs, betaJobs] = await Promise.all(
      companies.map((company) => phenomBoard.fetch(company, new Set(), AbortSignal.timeout(1000)))
    );

    expect(alphaJobs[0]).toMatchObject({
      company: "ALPHA",
      link: "https://alpha.example/job/alpha-job?ph_id=alpha-job",
    });
    expect(betaJobs[0]).toMatchObject({
      company: "BETA",
      link: "https://beta.example/job/beta-job?ph_id=beta-job",
    });
    expect(widgetRequests).toEqual(
      expect.arrayContaining([
        {
          url: "https://alpha.example/widgets",
          csrf: "token-alpha",
          cookie: "session=alpha",
        },
        {
          url: "https://beta.example/widgets",
          csrf: "token-beta",
          cookie: "session=beta",
        },
      ])
    );
  });

  it("forms Arm companies and fetches Date Posted search results", async () => {
    const jobUrl =
      "https://careers.arm.com/job/bengaluru/ip-verification-engineer/33099/99500560928";
    const company = radancyBoard.formCompany(new URL(jobUrl));
    const knownKeys = toJobKeySet([
      "https://careers.arm.com/job/cambridge/existing-engineer/33099/1",
    ]);

    expect(company).toEqual({
      name: "arm",
      ats: "radancy",
      identifier: "careers.arm.com",
      domain: "https://careers.arm.com",
      page: "https://careers.arm.com/search-jobs/resultspost",
      urls: [],
    });

    mockFetch.mockResolvedValueOnce(
      jsonResponse(
        {
          hasJobs: true,
          results: `
            <ul id="search-results-jobs">
              <li class="job-card">
                <a class="job-card__title" href="/job/cambridge/existing-engineer/33099/1" data-job-id="1">
                  Existing Engineer
                </a>
                <span class="location">Cambridge, United Kingdom</span>
              </li>
              <li class="job-card">
                <a class="job-card__title" href="/job/bengaluru/ip-verification-engineer/33099/99500560928" data-job-id="99500560928">
                  IP Verification Engineer
                </a>
                <span class="location">Bengaluru, India</span>
              </li>
            </ul>
          `,
        },
        company.page
      )
    );

    const jobs = await radancyBoard.fetch(company, knownKeys, AbortSignal.timeout(1000));

    expect(jobs).toEqual([
      {
        company: "Arm",
        role: "IP Verification Engineer",
        link: jobUrl,
        location: "Bengaluru, India",
      },
    ]);
    expect(JSON.parse(String(mockFetch.mock.calls[0][1]?.body))).toMatchObject({
      CurrentPage: 1,
      RecordsPerPage: 50,
      SortCriteria: 1,
      SortDirection: 1,
    });
    expect([...knownKeys]).toEqual(["radancy:1"]);
  });

  it("reposts the listing when a Radancy host redirects to another origin", async () => {
    const company: Company = {
      name: "disney",
      ats: "radancy",
      identifier: "jobs.disneycareers.com",
      domain: "https://jobs.disneycareers.com",
      page: "https://jobs.disneycareers.com/search-jobs/resultspost",
      urls: [],
    };
    const movedPage = "https://www.disneycareers.com/search-jobs/resultspost";

    mockFetch
      .mockResolvedValueOnce(
        new Response(null, {
          status: 301,
          statusText: "Moved Permanently",
          headers: { location: "https://www.disneycareers.com/" },
        })
      )
      .mockResolvedValueOnce(
        jsonResponse(
          {
            hasJobs: true,
            results: `
              <ul>
                <li>
                  <a href="/job/orlando/engineer/391/42" data-job-id="42">
                    <h3>Engineer</h3>
                  </a>
                  <span class="location">Orlando, Florida</span>
                </li>
              </ul>
            `,
          },
          movedPage
        )
      );

    const jobs = await radancyBoard.fetch(company, new Set(), AbortSignal.timeout(1000));

    expect(jobs).toEqual([
      {
        company: "Disney",
        role: "Engineer",
        link: "https://www.disneycareers.com/job/orlando/engineer/391/42",
        location: "Orlando, Florida",
      },
    ]);
    expect(mockFetch.mock.calls[0]?.[0]).toBe(company.page);
    expect(mockFetch.mock.calls[0]?.[1]).toMatchObject({ redirect: "manual" });
    expect(mockFetch.mock.calls[1]?.[0]).toBe(movedPage);
  });
});
