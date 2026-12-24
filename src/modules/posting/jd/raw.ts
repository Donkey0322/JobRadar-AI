import { RED_CROSS } from "@/constants/log";

import type { ATS } from "@/modules/ats/types";

import { fetchCustomJD } from "./custom";
import {
  isExplicitJDRemoval,
  isRetryableJDFetch,
  JD_FETCH_OK,
  jdFetchErrorFromThrown,
  type JDFetchResult,
} from "./fetch";
import { fetchJDByATS } from "./registry";

import { classifyATS } from "@/modules/ats/classify";
import { logger } from "@/utils/logger";
import { normalizeRawText } from "@/utils/text";

function finishRawJD(result: JDFetchResult): JDFetchResult {
  if (!result.jd) return result;

  const jd = normalizeRawText(result.jd);
  return { jd, error: JD_FETCH_OK };
}

const HTML_JD_SOURCES = new Set<ATS>([
  "custom",
  "none",
  "jazzhr",
  "lever",
  "phenom",
  "radancy",
  "rippling",
  "successfactors",
]);

function isGreenhouseHost(url: string): boolean {
  return new URL(url).hostname.toLowerCase().endsWith(".greenhouse.io");
}

export async function fetchPostingJD(url: string, signal: AbortSignal): Promise<JDFetchResult> {
  try {
    const ats = classifyATS(new URL(url));
    const result = finishRawJD(await fetchJDByATS(ats, url, signal));

    if (result.jd || HTML_JD_SOURCES.has(ats) || isRetryableJDFetch(result.error)) {
      return result;
    }

    logger.warn(
      { url, ats, code: result.error.code },
      "⚠️ ATS JD fetch failed, falling back to HTML"
    );

    const page = finishRawJD(await fetchCustomJD(url, signal));

    // A closed Greenhouse job redirects to the company's board, which alone is only a synthetic 404.
    // With the job API's own 404 it is a removal. On a company's own site the board name is a guess,
    // so its API 404 proves nothing there.
    if (
      page.error.failure === "closed" &&
      isExplicitJDRemoval(result.error) &&
      isGreenhouseHost(url)
    ) {
      return result;
    }

    return page;
  } catch (e) {
    logger.error({ err: e, url }, `${RED_CROSS} Error fetching JD`);
    return { jd: null, error: jdFetchErrorFromThrown(e) };
  }
}
