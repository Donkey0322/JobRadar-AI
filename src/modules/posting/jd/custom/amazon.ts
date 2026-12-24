import * as cheerio from "cheerio";

import type { JDFetchResult } from "../fetch";

import { JD_FETCH_ERROR, JD_FETCH_OK, jdFetchErrorFromResponse } from "../fetch";
import { createJDFetchSignal } from "../signal";
import { extractJobPostingFromJsonLd, limitJDText } from "../text";

import { getLastPathNumber } from "@/modules/ats/job-key/url";
import { normalizeRawText } from "@/utils/text";

const HEADERS = { "User-Agent": "Mozilla/5.0 (JD-Analyzer)" };

function jobPostingText(html: string): string | null {
  const $ = cheerio.load(html);

  for (const element of $('script[type="application/ld+json"]').get()) {
    const text = extractJobPostingFromJsonLd($(element).text(), {
      allowStringAddress: false,
      arraySeparator: ", ",
      convertQualificationsHtml: false,
    });
    if (text) return normalizeRawText(limitJDText(text));
  }

  return null;
}

/**
 * amazon.jobs redirects each job to atoz.amazon, on another host but with the same job ID.
 * An open job has a JobPosting there. A closed job is a 200 page with no JobPosting, and so is
 * a page whose layout changed, so a removal also needs a 404 or 410 from the amazon.jobs JSON URL.
 * That URL redirects while the job is open.
 */
export async function fetchAmazonJD(
  url: string,
  signal: AbortSignal = createJDFetchSignal()
): Promise<JDFetchResult> {
  const jobId = getLastPathNumber(new URL(url).pathname);
  if (!jobId) {
    return { jd: null, error: JD_FETCH_ERROR.invalidUrl("Job ID not found") };
  }

  const page = await fetch(url, { signal, headers: HEADERS });
  if (!page.ok) {
    return { jd: null, error: jdFetchErrorFromResponse(page) };
  }

  const sameJob = !page.url || getLastPathNumber(new URL(page.url).pathname) === jobId;
  const jd = sameJob ? jobPostingText(await page.text()) : null;
  if (jd) return { jd, error: JD_FETCH_OK };

  const status = await fetch(`https://www.amazon.jobs/en/jobs/${jobId}.json`, {
    signal,
    headers: HEADERS,
    redirect: "manual",
  });
  if (status.status === 404 || status.status === 410 || status.status === 429) {
    return { jd: null, error: jdFetchErrorFromResponse(status) };
  }

  return { jd: null, error: JD_FETCH_ERROR.noData() };
}
