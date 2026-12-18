import { promises as fs } from "node:fs";
import path from "node:path";

import { readJsonFile } from "@/store/json";
import { URLS_PATH } from "@/store/paths";

function isEnoent(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT");
}

function invalidUrls(cause?: unknown): Error {
  return new Error(`Invalid urls.json: ${URLS_PATH}`, { cause });
}

export async function loadUrls(): Promise<Set<string>> {
  let parsed: unknown;

  try {
    parsed = await readJsonFile<unknown>(URLS_PATH);
  } catch (error) {
    if (isEnoent(error)) return new Set();
    if (error instanceof SyntaxError) throw invalidUrls(error);
    throw error;
  }

  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string")) {
    throw invalidUrls();
  }

  return new Set(parsed);
}

/**
 * Rewrite urls to the urls file.
 * A write failure aborts the caller. The previous file is left in place.
 */
export async function saveUrls(urlsSet: Set<string>) {
  const sorted = Array.from(urlsSet).sort();
  const json = JSON.stringify(sorted, null, 2);
  const directory = path.dirname(URLS_PATH);
  await fs.mkdir(directory, { recursive: true });
  const temporary = path.join(directory, `.${path.basename(URLS_PATH)}.${process.pid}.tmp`);

  try {
    await fs.writeFile(temporary, json, "utf-8");
    await fs.rename(temporary, URLS_PATH);
  } catch (error) {
    await fs.rm(temporary, { force: true });
    throw error;
  }
}

export const urls = {
  load: loadUrls,
  save: saveUrls,
};
