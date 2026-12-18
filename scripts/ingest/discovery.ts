import type { Job } from "@/types";

import { createSyncContext } from "./index";

import { classifyLocations } from "@/modules/posting/analysis/location";

export class Discovery {
  private constructor(private readonly context: Awaited<ReturnType<typeof createSyncContext>>) {}

  static async start() {
    return new Discovery(await createSyncContext());
  }

  get keys() {
    return this.context.keys;
  }

  async prepare({ jobs, source }: { jobs: Job[]; source: "scan" | "sync" }) {
    if (source === "scan") {
      const countries = await classifyLocations(jobs);
      for (const [index, job] of jobs.entries()) {
        const country = countries[index];
        if (country) job.country = country;
      }
    }
    return { ...this.context, jobs };
  }
}
