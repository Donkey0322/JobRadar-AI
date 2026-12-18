import { promises as fs } from "node:fs";
import path from "node:path";

import { getJobKey } from "@/modules/ats/job-key";
import { listArchiveParts, readNdjsonFile } from "@/utils/ndjson-archive";

function isEnoent(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT");
}

export function formatCatalogJson(records: readonly unknown[]): string {
  if (records.length === 0) return "[]\n";
  return `[\n${records.map((record) => JSON.stringify(record)).join(",\n")}\n]\n`;
}

export function parseCatalogJson<T>(text: string, filePath: string): T[] {
  let parsed: unknown;

  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`Invalid job catalog JSON: ${filePath}`, { cause: error });
  }

  if (!Array.isArray(parsed)) {
    throw new Error(`Job catalog must be a JSON array: ${filePath}`);
  }

  return parsed as T[];
}

function ndjson(records: readonly unknown[]): string {
  if (records.length === 0) return "";
  return `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
}

export async function readCatalogDirectory<T extends { link: string }>(
  hotPath: string,
  archiveDir: string,
  prefix = "jobs"
): Promise<T[] | null> {
  const parts = await listArchiveParts(archiveDir, prefix);
  let hot: string | null = null;

  try {
    hot = await fs.readFile(hotPath, "utf-8");
  } catch (error) {
    if (!isEnoent(error)) throw error;
  }

  if (hot === null && parts.length === 0) return null;
  if (hot !== null && hot.trim() === "") {
    throw new Error(`Invalid job catalog JSON: ${hotPath}`);
  }

  const records: T[] = [];

  for (const part of parts) {
    try {
      records.push(...(await readNdjsonFile<T>(part.filePath)));
    } catch (error) {
      throw new Error(`Invalid job catalog archive: ${part.filePath}`, { cause: error });
    }
  }

  if (hot !== null) records.push(...parseCatalogJson<T>(hot, hotPath));
  return dedupeCatalog(records);
}

export async function writeCatalogDirectory<T extends { link: string }>(
  hotPath: string,
  archiveDir: string,
  records: readonly T[],
  chunkSize: number,
  prefix = "jobs"
): Promise<void> {
  const unique = dedupeCatalog(records);
  const archiveCount = Math.floor(unique.length / chunkSize);
  await fs.mkdir(archiveDir, { recursive: true });

  const existing = await listArchiveParts(archiveDir, prefix);
  const staging = path.join(archiveDir, `.staging-${process.pid}-${Date.now()}`);
  await fs.mkdir(staging, { recursive: true });

  try {
    for (let index = 0; index < archiveCount; index++) {
      const chunk = unique.slice(index * chunkSize, (index + 1) * chunkSize);
      const name = `${prefix}-${String(index + 1).padStart(3, "0")}.ndjson`;
      await fs.writeFile(path.join(staging, name), ndjson(chunk), "utf-8");
    }

    const hotBody = formatCatalogJson(unique.slice(archiveCount * chunkSize));
    const hotTemp = path.join(path.dirname(hotPath), `.${path.basename(hotPath)}.${process.pid}.tmp`);
    await fs.writeFile(hotTemp, hotBody, "utf-8");

    for (let index = 0; index < archiveCount; index++) {
      const name = `${prefix}-${String(index + 1).padStart(3, "0")}.ndjson`;
      await fs.rename(path.join(staging, name), path.join(archiveDir, name));
    }

    await fs.rename(hotTemp, hotPath);

    await Promise.all(
      existing
        .filter((part) => part.index > archiveCount)
        .map((part) => fs.rm(part.filePath, { force: true }))
    );
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}

export function dedupeCatalog<T extends { link: string }>(records: readonly T[]): T[] {
  const seen = new Set<string>();
  const unique: T[] = [];

  for (const record of records) {
    const key = getJobKey(record.link);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(record);
  }

  return unique;
}
