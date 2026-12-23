import { COUNTRIES } from "@/constants/country";
import { JOB_CATEGORIES } from "@/constants/job-category";
import { RED_CROSS } from "@/constants/log";
import { SEASON_VALUES } from "@/constants/season";

import type { JD } from "@/types";
import type { AIResponse, Schema } from "@/utils/ai/provider/utils";

import { getCountryRules } from "../country";
import { jdResponseSpilled } from "../response";

import callAIModel from "@/utils/ai";
import { isAIEnabled } from "@/utils/ai/enabled";
import { buildPrompt, readPromptFile, toBulletList } from "@/utils/ai/prompt";
import { logger } from "@/utils/logger";

const QUALIFICATION_MAX_ITEMS = 30;
const QUALIFICATION_MAX_LENGTH = 200;

const JD_PROPERTIES: Record<keyof JD, unknown> = {
  citizenship: {
    type: ["boolean", "null"],
  },

  sponsorship: {
    type: ["boolean", "null"],
  },

  qualifications: {
    type: "array",
    maxItems: QUALIFICATION_MAX_ITEMS,
    items: {
      type: "string",
      maxLength: QUALIFICATION_MAX_LENGTH,
    },
  },

  countries: {
    type: "array",
    minItems: 1,
    items: {
      type: "string",
      enum: COUNTRIES,
    },
  },

  location: {
    type: ["string", "null"],
  },

  category: {
    type: "string",
    enum: JOB_CATEGORIES,
  },

  season: {
    type: "string",
    enum: SEASON_VALUES,
  },
};

const SCREEN_FIELDS = [
  "citizenship",
  "sponsorship",
  "countries",
  "location",
  "category",
  "season",
] as const satisfies ReadonlyArray<keyof JD>;

const QUALIFICATION_PROMPT_SUFFIX = "\n\nExtract qualifications only.";

function schemaFor(fields: ReadonlyArray<keyof JD>) {
  return {
    type: "object",
    properties: Object.fromEntries(fields.map((field) => [field, JD_PROPERTIES[field]])),
    required: [...fields],
    additionalProperties: false,
  };
}

const SCREEN_SCHEMA = schemaFor(SCREEN_FIELDS);
const QUALIFICATION_SCHEMA = schemaFor(["qualifications"]);

export function formatJDPrompt(rawJD: string, listingLocation?: string | null) {
  const listing = listingLocation?.trim();

  if (!listing) {
    return rawJD;
  }

  return `${rawJD}\n\nListing location:\n${listing}`;
}

export function formatQualificationPrompt(rawJD: string) {
  return `${rawJD}${QUALIFICATION_PROMPT_SUFFIX}`;
}

async function getSystemInstruction() {
  const template = await readPromptFile(import.meta.dirname, "spec.txt");

  return buildPrompt(template, {
    COUNTRY_RULES: await getCountryRules(),
    JOB_CATEGORIES: toBulletList(JOB_CATEGORIES),
    SEASONS: toBulletList(SEASON_VALUES),
  });
}

export async function getAnalyzeJDConfig() {
  return {
    schema: SCREEN_SCHEMA,
    systemInstruction: await getSystemInstruction(),
  };
}

export async function getQualificationConfig() {
  return {
    schema: QUALIFICATION_SCHEMA,
    systemInstruction: await getSystemInstruction(),
  };
}

async function requestAnalysis(
  prompt: string,
  loadConfig: () => Promise<{ schema: Schema; systemInstruction: string }>
): Promise<AIResponse> {
  if (!isAIEnabled()) {
    return { result: null, cost: 0 };
  }

  try {
    const { schema, systemInstruction } = await loadConfig();
    const response = await callAIModel(prompt, schema, {
      systemInstruction,
    });
    return response ?? { result: null, cost: 0 };
  } catch (e) {
    logger.error({ err: e }, `${RED_CROSS} Error calling AI Model`);
    return { result: null, cost: 0 };
  }
}

async function analyzeWithRetry(
  promptFor: (context: string, listingLocation?: string | null) => string,
  loadConfig: () => Promise<{ schema: Schema; systemInstruction: string }>,
  context: string,
  retrySpills: boolean,
  listingLocation?: string | null
): Promise<AIResponse> {
  const prompt = promptFor(context, listingLocation);
  const first = await requestAnalysis(prompt, loadConfig);

  if (!retrySpills || !first.result || !jdResponseSpilled(first.result)) {
    return first;
  }

  logger.warn("⚠️ AI response spilled; retrying once");
  const second = await requestAnalysis(prompt, loadConfig);

  return {
    result: second.result ?? first.result,
    cost: first.cost + second.cost,
  };
}

export default async function analyzeJD(
  context: string,
  retrySpills = true,
  listingLocation?: string | null
): Promise<AIResponse> {
  return analyzeWithRetry(
    formatJDPrompt,
    getAnalyzeJDConfig,
    context,
    retrySpills,
    listingLocation
  );
}

export async function analyzeQualifications(
  context: string,
  retrySpills = true
): Promise<AIResponse> {
  return analyzeWithRetry(formatQualificationPrompt, getQualificationConfig, context, retrySpills);
}
