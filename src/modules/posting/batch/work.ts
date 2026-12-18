import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

import { BATCH_PATH } from "@/store/paths";

function workPath(): string {
  return path.join(BATCH_PATH, "work.json");
}

function isEnoent(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT");
}

export async function loadWorkIds(): Promise<Map<string, string>> {
  try {
    const file = workPath();
    const parsed = JSON.parse(await fs.readFile(file, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`Invalid batch work file: ${file}`);
    }

    const ids = new Map<string, string>();
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value !== "string" || value.length === 0) {
        throw new Error(`Invalid batch work file: ${file}`);
      }
      ids.set(key, value);
    }
    return ids;
  } catch (error) {
    if (isEnoent(error)) return new Map();
    throw error;
  }
}

async function saveWorkIds(ids: Map<string, string>) {
  const directory = BATCH_PATH;
  const destination = path.join(directory, "work.json");
  await fs.mkdir(directory, { recursive: true });
  const temporary = path.join(directory, `.work.${randomUUID()}.tmp`);
  const body = Object.fromEntries([...ids.entries()].sort(([left], [right]) => left.localeCompare(right)));
  try {
    await fs.writeFile(temporary, `${JSON.stringify(body, null, 2)}\n`, "utf8");
    await fs.rename(temporary, destination);
  } catch (error) {
    await fs.rm(temporary, { force: true });
    throw error;
  }
}

export async function rememberWorkIds(assignments: ReadonlyMap<string, string>): Promise<void> {
  if (assignments.size === 0) return;
  const ids = await loadWorkIds();
  for (const [key, workId] of assignments) ids.set(key, workId);
  await saveWorkIds(ids);
}

export async function forgetWorkIds(keys: Iterable<string>): Promise<Map<string, string>> {
  const ids = await loadWorkIds();
  const removed = new Map<string, string>();
  for (const key of keys) {
    const workId = ids.get(key);
    if (!workId) continue;
    removed.set(key, workId);
    ids.delete(key);
  }
  if (removed.size > 0) await saveWorkIds(ids);
  return removed;
}
