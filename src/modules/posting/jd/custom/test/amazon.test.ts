import { afterEach, describe, expect, it, vi } from "vitest";

import { fetchCustomJD } from "../index";

import { HttpStatusCode, isExplicitJDRemoval, JD_FETCH_ERROR } from "@/modules/posting/jd";

const JOB = "https://amazon.jobs/en/jobs/10553888";
const MOVED = "https://atoz.amazon/en-us/jobs/job/10553888#origurl=https%3A%2F%2Famazon.jobs";
const OPEN_PAGE = `<html><body><script type="application/ld+json">${JSON.stringify({
  "@type": "JobPosting",
  title: "Software Development Engineer",
  description: "Build the service. Basic Qualifications: one language.",
})}</script></body></html>`;
const SHELL = "<html><title>Job Details - Candidate Hub</title><body>Log in Home Jobs</body></html>";
const ROBOT_CHECK = `<html><body><form method="get" action="/errors_page/validateCaptcha"></form></body></html>`;

function stub(html: string, landed: string, jsonStatus: number) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      calls.push(String(input));
      if (String(input).endsWith(".json")) return new Response(null, { status: jsonStatus });
      const page = new Response(html, { status: 200 });
      Object.defineProperty(page, "url", { value: landed });
      return page;
    })
  );
  return calls;
}

describe("fetchAmazonJD", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reads the job after the redirect to atoz.amazon", async () => {
    const calls = stub(OPEN_PAGE, MOVED, 302);

    const result = await fetchCustomJD(JOB);

    expect(result.error.code).toBe(HttpStatusCode.OK);
    expect(result.jd).toContain("Software Development Engineer");
    expect(result.jd).toContain("Basic Qualifications");
    expect(calls).toEqual([JOB]);
  });

  it("reports a removal when the page has no job and the JSON URL is 404", async () => {
    stub(SHELL, MOVED, 404);

    const { jd, error } = await fetchCustomJD(JOB);

    expect(jd).toBeNull();
    expect(isExplicitJDRemoval(error)).toBe(true);
  });

  it("keeps an open job whose page cannot be read", async () => {
    stub(SHELL, MOVED, 302);

    expect(await fetchCustomJD(JOB)).toEqual({ jd: null, error: JD_FETCH_ERROR.noData() });
  });

  it("does not read a different job after a redirect", async () => {
    stub(OPEN_PAGE, "https://atoz.amazon/en-us/jobs/job/10999999", 302);

    expect(await fetchCustomJD(JOB)).toEqual({ jd: null, error: JD_FETCH_ERROR.noData() });
  });

  it.each([
    ["job page", ROBOT_CHECK, new Response(null, { status: 302 })],
    ["JSON URL", SHELL, new Response(ROBOT_CHECK, { status: 200 })],
  ])("reports a robot check on the %s as a rate limit", async (_name, html, json) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) =>
        String(input).endsWith(".json") ? json : new Response(html, { status: 200 })
      )
    );

    const { jd, error } = await fetchCustomJD(JOB);

    expect(jd).toBeNull();
    expect(error.code).toBe(HttpStatusCode.TOO_MANY_REQUESTS);
  });

  it("passes on a rate limit so the caller can retry", async () => {
    stub(SHELL, MOVED, 429);

    expect((await fetchCustomJD(JOB)).error.code).toBe(HttpStatusCode.TOO_MANY_REQUESTS);
  });
});
