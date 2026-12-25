# How JobRadar AI works

[Installation](./installation.md) · [Configuration](./CONFIGURATION.md) · [Job types](./src/types/jobs.ts)

The catalog holds one posting per job key. The board reads the current catalog. Email compares two saved versions of that catalog. A record can remain useful for deduplication, expiry or JD reuse even when it does not match the current filters.

## From discovery to publication

```mermaid
flowchart TD
  A[ATS scan, community sync or submitted job] --> B[Resolve job key and check known URLs]
  B -->|Known active job| C[Skip duplicate]
  B -->|Seen again after expiry| D[Reopen existing row]
  B -->|New job| E[Check title and location]
  E -->|Needs a JD| F[Queue provider Batch screening]
  D -->|No usable JD| F
  D -->|Reuse JD| H[Save catalog]
  F -->|Screened JD| G{Needs qualifications?}
  G -->|Yes| I[Queue provider Batch extraction]
  G -->|No| H
  I --> H
  H --> J[Render matching rows]
  H --> K[Compare saved Git snapshots]
  K --> L[Send new matches if enabled]
```

The diagram follows successful analysis. A filtered or stopped posting may have a catalog row with `jd: null`. A newly queued job can be known before it has a catalog row. The queue and result files allow work to continue across workflow runs.

1. [Ingestion](./scripts/ingest/index.ts) resolves a [job key](./src/modules/ats/job-key/index.ts) from the posting URL. Different Apply URLs can identify the same job. A repeat sighting of a known active job normally skips fetching its JD again.
2. [Title screening](./src/modules/posting/screening.ts) and location checks narrow the work. An installation with upstream reuse can also supply a previously parsed JD.
3. [Batch processing](./src/modules/posting/batch/index.ts) fetches the description and submits eligible work to the selected provider. A screening result supplies category, country, season, citizenship and sponsorship. The optional second pass extracts qualifications for eligible jobs that still need them. A failed extraction can leave a usable JD with `qualifications: null`.
4. After a data commit, the [publish action](./.github/actions/publish-saved/action.yml) can refresh the board and evaluate email separately. The board can advance to the branch tip. Notification uses the saved data commit or explicit range, even if the board has since produced a newer commit.

## Catalog and lifecycle

All paths below are relative to `data/`. Some files exist only while work is pending.

| File | Purpose |
| --- | --- |
| `jobs.json` | Current rows in a JSON array. An empty array is valid when older rows have moved to the archive |
| `archive/jobs/jobs-NNN.ndjson` | Older rows in numbered partitions of 5,000 jobs, one JSON object per line. Readers combine these with the main file |
| `urls.json` | Known posting URLs, including aliases. This file cannot tell you whether a job has a JD or an email was sent |
| `company.json` | Company mappings used during discovery and maintenance |
| `batch/queue.ndjson`, `batch/inflight.json` | Work waiting to be submitted and provider submissions awaiting collection |
| `batch/results.ndjson` | Collected results waiting for durable storage or replay |
| `batch/failures.ndjson` | Attempt history, retry timing, known costs and exhausted work |
| `batch/work.json`, `batch/cancelled.json` | Work identifiers and cancellations that distinguish separate submissions for the same job |

The catalog uses a key derived from `link` instead of an incrementing ID. `postedAt` controls ordering. It is the tracker timestamp and can change when a posting reopens. The [board renderer](./src/modules/board/render.ts) requires company, role, link, timestamp and a JD with country and category. It applies [the same matching policy as email](./CONFIGURATION.md#how-a-job-matches), sorts by newest first and displays up to 30 jobs per README section and 300 per category page.

- **Expiry.** [Cleaning](./scripts/command/job/clean.ts) removes confirmed dead URLs after an HTTP 404 or 410. Transient errors and access denials keep the URL. A closed Greenhouse job redirects to the company's board, so it counts as removed only when the Greenhouse job API also returns 404 or 410. Cleaning stops its Workday JD checks after repeated 429 responses. Any other host that fails is paused, then tried with one URL, and is given up after several failed rounds. Amazon is asked slowly because it shows a robot check after a burst of requests. All checks stop after 90 minutes, and cleaning saves what it confirmed. Unchecked URLs stay for a later run, which uses a different order. An expired matching row can remain visible with a grey Apply button. Cleaning prunes expired rows whose `postedAt` is more than 90 days old.
- **Reopen.** When discovery confirms an [expired posting is live again](./src/modules/opportunity/reopen.ts), it clears `expired` and sets `postedAt` and `reopenedAt` to the confirmation time. It reuses a JD with country and category, otherwise queues screening. The badge uses `reopenedAt` on an active row. File order has no effect on the live badge.
- **Stopped analysis.** The optional `stop` field explains why a JD was unavailable. `gone` records an explicit 404 or 410, `exhausted` records a spent retry budget, and `undetermined` covers cases such as a blocked request or invalid response. Inspect the timestamp, code and optional failure detail. Expiry is a separate field.
- **Manual deletion.** [Deleting one alias](./scripts/command/job/delete.ts) keeps the row and redirects pending work to a surviving URL. Removing the final alias removes the catalog entry and cancels its work. A late result from the cancelled round must not recreate the job. A later fresh submission gets its own work ID.

## When email is sent

[Git snapshot loading](./scripts/command/notify/git.ts) reads the main file and archive at both endpoints. [Candidate selection](./src/modules/catalog/candidates.ts) compares job keys and checks for the first usable JD in that range. The current title and eligibility rules still apply, and delivery requires notifications to be enabled.

| Change between snapshots | Candidate if it matches? |
| --- | --- |
| Absent → active job with a usable JD, even if immediately archived | Yes |
| Active row with no usable JD → first usable JD | Yes |
| Existing usable JD → edited JD, added qualifications, rename or different URL for the same key | No |
| Expired or reopened at either endpoint, including a later JD for a reopened row | No |
| Only an archive move, filter change or board refresh | No |
| Final alias deleted in an earlier snapshot → fresh eligible job absent from the starting snapshot | Yes |

A missing Git revision or unreadable catalog aborts notification. The range is the unit of comparison. Deleting and re-adding a usable job within a single range can leave the same key present at both ends. A board refresh failure can still be followed by notification. There is no separate email delivery ledger. Replaying a range after a partial SMTP failure can resend earlier messages.

## Batch recovery

Automatic screening and qualifications use provider Batch APIs. A provider without a Batch API leaves new screens queued with `batch-api-missing`. Location classification and the explicit `job analyze` command can use direct calls.

- The [batch action](./.github/actions/batch-work/action.yml) checkpoints submitted work before collection. Subsequent runs can resume inflight submissions and replay saved results. [Recovery](./scripts/github/recover-batch.ts) considers the committed and working copies, work IDs and cancellations.
- [Counted failures](./src/modules/posting/batch/failures.ts) share a budget of three attempts per round across JD fetching and analysis. Check `nextAttemptAt` for deferred retries. After fixing the cause, `pnpm jobctl batch --retry-failed` starts a new round for failed jobs and runs batch processing.
- Preserve queue, inflight, result, failure and cancellation files when troubleshooting. Clearing only the URL list can duplicate work. A missing qualifications list alone does not mean screening failed.

## Workflows and schedules

| Workflow | Trigger and responsibility |
| --- | --- |
| [Jobs Pipeline](./.github/workflows/jobs.yml) | ATS scan hourly at minute 10 on California weekdays. Community sync every 20 minutes from 07:00 through 23:40 California time daily. Manual runs choose `scan` or `sync`. An active run can process batches inline |
| [Batch Pipeline](./.github/workflows/batch.yml) | Hourly at minute 47 UTC or manually. Continues queued, inflight or saved work |
| [Add Job From Issue](./.github/workflows/add-job-from-issue.yml) | On a matching issue opened or edited. Validates the submission and uses the ingestion and batch paths |
| [Publish data changes](./.github/workflows/publish-data.yml) | Direct pushes to board inputs or catalog files. A config or renderer change refreshes the board. Catalog changes, including archive-only changes, also trigger candidate selection |
| [Publish Jobs](./.github/workflows/publish-jobs.yml) | Manual publication of `data_sha`, optionally starting at `from_sha`. Disable the `notify` input to refresh without sending |
| [Maintenance](./.github/workflows/maintenance.yml) | Scheduled clean at midnight UTC on days 1, 15 and 29 when present. Manual options also include deduplication, company refresh and board refresh |
| [Contract Check](./.github/workflows/contract-check.yml) | Mondays at 15:30 UTC or manually. Checks live career sites against the listing schemas with `pnpm test:contract`. A site that returns 429 or 5xx is skipped |

Workflow schedules use UTC. The [routing script](./.github/scripts/workflow-route.mjs) recognizes the exact Jobs cron strings and checks California local time across daylight saving changes. Update both places together. Manual discovery bypasses that time gate. ATS discovery normally looks back two days, or three at the Monday midnight catch-up.

Writers share the `job-data-sync` concurrency group. Jobs and Batch publish saved commits within their own runs. A queued run can find that earlier work has already drained the queue. See the run summary before retrying.

## Legacy catalog migration

Current installs already have `data/jobs.json`. Skip migration when that file exists. Older snapshots without it use `opportunities.ndjson` and its archive. The historical `jobs.ndjson` email list is not a migration source.

For an older checkout, preserve a Git snapshot, inspect `pnpm jobctl job migrate` and compare the source count and unique keys. Run `pnpm jobctl job migrate --write` only when ready to create the main JSON file and archive together. [Migration](./scripts/command/job/migrate.ts) infers historical reopen markers once. It skips an identical active catalog and refuses to overwrite a different one. Compare board output at a fixed time and confirm zero migration alerts before retiring legacy files.
