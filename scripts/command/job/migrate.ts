import type { Opportunity } from "@/types";

import { migrateOpportunities, sameMigratedCatalog } from "@/modules/catalog/migrate";
import { catalogIsActive, loadJobs, writeMigratedCatalog } from "@/store/jobs";
import { ARCHIVE_PATH, OPPORTUNITIES_PATH } from "@/store/paths";
import { loadNdjsonPartitions } from "@/utils/ndjson-archive";

export default async function migrateCatalog(write = false) {
  const rows = await loadNdjsonPartitions<Opportunity & { id?: number }>(
    OPPORTUNITIES_PATH,
    ARCHIVE_PATH,
    "opportunities"
  );
  const { jobs, report } = migrateOpportunities(rows);
  console.log(JSON.stringify({ source: "opportunities", ...report, jobs: jobs.length, write }, null, 2));

  if (!write) return;

  if (await catalogIsActive()) {
    const current = await loadJobs();

    if (sameMigratedCatalog(current, jobs)) return;

    throw new Error(
      "Refusing to overwrite the active job catalog because it differs from the migration output"
    );
  }

  await writeMigratedCatalog(jobs);
}
