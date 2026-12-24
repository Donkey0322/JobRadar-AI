import * as cheerio from "cheerio";

import { RED_CROSS } from "@/constants/log";

import type { JDFetchResult } from "../fetch";

import {
  JD_FETCH_ERROR,
  JD_FETCH_OK,
  jdFetchErrorFromResponse,
  jdFetchErrorFromThrown,
} from "../fetch";
import { createJDFetchSignal } from "../signal";
import {
  extractJobPostingFromJsonLd,
  extractRelevantJDWindow,
  isLikelyJDText,
  limitJDText,
} from "../text";

import { fetchAmazonJD } from "./amazon";
import { fetchAppleJD } from "./apple";
import { landedOnSameJob } from "./landed";
import { fetchMetaJD } from "./meta";
import { fetchNetflixJD } from "./netflix";
import { fetchRadancyJobDocument } from "./radancy";

import { parseCustomCompanyIdentifier } from "@/modules/ats/custom";
import { isRadancyJobUrl } from "@/modules/ats/radancy";
import { logger } from "@/utils/logger";
import { normalizeRawText } from "@/utils/text";

const CLOSED_JD_PHRASES = ["not found", "no longer available"];

const JD_KEYWORDS = [
  "minimum qualifications",
  "preferred qualifications",
  "basic qualifications",
  "responsibilities",
  "requirements",
  "qualifications",
  "about the job",
  "about this role",
  "job description",
  "what you'll do",
  "what you will do",
  "who you are",
];

async function fetchJobDocument(
  url: string,
  signal: AbortSignal
): Promise<{ response: Response; landedOnJob: boolean }> {
  const response = await fetch(url, {
    signal,
    headers: {
      "User-Agent": "Mozilla/5.0 (JD-Analyzer)",
      "Accept-Encoding": "identity",
    },
  });

  return {
    response,
    landedOnJob: landedOnSameJob(url, response.url),
  };
}

function extractFallbackJD(html: string): string | null {
  const $ = cheerio.load(html);

  const ldJsonTexts = $('script[type="application/ld+json"]')
    .map((_, el) => $(el).text())
    .get()
    .filter(Boolean);
  const structuredText = ldJsonTexts
    .map((text) =>
      extractJobPostingFromJsonLd(text, {
        allowStringAddress: false,
        arraySeparator: ", ",
        convertQualificationsHtml: false,
      })
    )
    .find(Boolean);

  if (structuredText) {
    return normalizeRawText(limitJDText(structuredText));
  }

  $("script, style, noscript, svg, img, iframe, link, meta, nav, header, footer, aside").remove();

  const selectors = [
    "[data-automation-id='jobPostingDescription']",
    "[data-testid='job-description']",
    "[class*='job-description']",
    "[class*='jobDescription']",
    "[id*='job-description']",
    "[id*='jobDescription']",
    "main",
    "article",
  ];

  for (const selector of selectors) {
    const text = normalizeRawText($(selector).first().text());

    if (
      text &&
      isLikelyJDText(text, {
        keywords: JD_KEYWORDS,
        minLength: 300,
      })
    ) {
      return limitJDText(text);
    }
  }

  const bodyText = normalizeRawText($("body").text());

  if (!bodyText) {
    return null;
  }

  return normalizeRawText(
    limitJDText(
      extractRelevantJDWindow(bodyText, {
        keywords: JD_KEYWORDS,
      })
    )
  );
}

export async function fetchCustomJD(
  url: string,
  signal: AbortSignal = createJDFetchSignal()
): Promise<JDFetchResult> {
  const identifier = parseCustomCompanyIdentifier(new URL(url));

  try {
    switch (identifier) {
      case "amazon": {
        return await fetchAmazonJD(url, signal);
      }
      case "apple": {
        return await fetchAppleJD(url, signal);
      }
      case "meta": {
        return await fetchMetaJD(url, signal);
      }
      case "netflix": {
        return await fetchNetflixJD(url, signal);
      }
      // TODO: google
      default: {
        const document = isRadancyJobUrl(new URL(url))
          ? await fetchRadancyJobDocument(url, signal)
          : await fetchJobDocument(url, signal);

        if (!document.landedOnJob) {
          return { jd: null, error: JD_FETCH_ERROR.noData() };
        }

        const res = document.response;

        if (!res.ok) {
          logger.error({ url, status: res.status }, `${RED_CROSS} Failed to fetch text`);
          return {
            jd: null,
            error: jdFetchErrorFromResponse(res),
          };
        }

        const html = await res.text();
        const jd = extractFallbackJD(html);
        const normalized = jd?.toLowerCase();

        if (!normalized || CLOSED_JD_PHRASES.some((phrase) => normalized.includes(phrase))) {
          return { jd: null, error: JD_FETCH_ERROR.noData() };
        }

        return { jd, error: JD_FETCH_OK };
      }
    }
  } catch (e) {
    return {
      jd: null,
      error: jdFetchErrorFromThrown(e),
    };
  }
}
