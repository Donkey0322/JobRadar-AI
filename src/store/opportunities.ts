import type { Job, Opportunity } from "@/types";

import { appendJobs, loadJobs, replaceJobs } from "@/store/jobs";

export async function loadOpportunities(): Promise<Opportunity[]> {
  return (await loadJobs()) as Opportunity[];
}

export async function appendOpportunities(opportunities: Job[]) {
  await appendJobs(opportunities);
}

export async function replaceOpportunities(opportunities: Job[]) {
  await replaceJobs(opportunities);
}

export const opportunities = {
  load: loadOpportunities,
  append: appendOpportunities,
  replace: replaceOpportunities,
};
