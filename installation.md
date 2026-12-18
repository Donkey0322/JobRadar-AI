# Install JobRadar AI

Use the [job board](./README.md) directly, or create your own tracker to change the filters and receive email. The workflows run in your GitHub repository. You can complete setup without installing Node locally.

[Configuration reference](./CONFIGURATION.md) · [Pipeline and storage](./ARCHITECTURE.md) · [Privacy](./PRIVACY.md) · [Security](./SECURITY.md)

## 1. Create a repository

1. Open [JobRadar-AI](https://github.com/Donkey0322/JobRadar-AI) and select **Use this template → Create a new repository**.
2. Choose **Private** if your addresses or preferences should stay private. The template includes a populated catalog, a list of known URLs and an example configuration. Replace the sender and recipients before running the pipelines.
3. In your copy, review the [issue workflows](./SECURITY.md#issue-triggered-workflows-in-public-repositories). Enable Actions and Issues if needed. You can disable **Add Job From Issue** if you do not accept submissions.

## 2. Add the repository token

Before opening a setup issue, go to **Settings → Secrets and variables → Actions → New repository secret**. Add a secret named `PAT` with a [fine-grained personal access token](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens) scoped to this repository and **Contents → Read and write**. The setup workflow uses it for checkout and to push the generated config. Issue comments use the built-in GitHub token.

Keep passwords and keys out of issues and tracked files. A template copy needs its own secrets.

## 3. Set your preferences

Choose one setup method.

- **Issue form.** In your copy, open **Issues → New issue → Setup JobRadar-AI**. Select at least one category and country. Enter keywords and recipients one per line. Choose whether to enable AI screening and whether to pay for a second pass to extract qualifications. Submit the issue and check the **Setup from Issue** run and the resulting [config.json](./config.json).
- **Manual edit.** Start with the [complete example](./CONFIGURATION.md#example). This is the simplest way to keep a board without email, use different rules per country or preserve custom settings.

> Opening or editing a setup issue in a template copy replaces the whole configuration. The form applies one pair of eligibility choices to all selected countries. It omits `dashboard` and `upstream`, which enables email by default and removes custom upstream settings. Review the file before running a pipeline.

The template's board allows US roles with citizenship or sponsorship restrictions. The form starts with both allowances off. Choose **Unsure** explicitly to include jobs whose country could not be determined.

## 4. Connect SMTP and AI

Add the following Actions secrets alongside `PAT`.

| Secret | When needed | What to enter |
| --- | --- | --- |
| `SMTP_PASS` | Every full setup check, including when `dashboard.notify` is false | The SMTP password or app password for `sender.user` |
| `AI_API_KEY` | When `ai.enabled` is true | A key for the configured provider and model with access to its Batch API |

For Gmail, the form uses `smtp.gmail.com` and port `587`. Use the full account address as the SMTP user. If your account supports it, follow [Google's app password instructions](https://support.google.com/accounts/answer/185833) and put the generated value in `SMTP_PASS`.

## 5. Verify the installation

1. Comment `/check-setup` on the setup issue. With manual configuration, use `pnpm jobctl setup check-config` locally or check the **Check configuration** step of Jobs Pipeline. Validation checks for a PAT, verifies SMTP login and validates the model when AI is on. A successful check alone does not test batch submission or mail delivery.
2. Under **Actions → Jobs Pipeline → Run workflow**, choose `sync` for community lists or `scan` for company sources. These are live runs. They can spend API credits, commit data and send alerts. For a board-only trial, set `dashboard.notify` to `false` first.
3. Check the run summary. Jobs can submit and collect batches in the same run. If results are still pending, **Batch Pipeline** can collect them on its next run or you can run it manually.
4. Inspect the [board](./README.md) and [catalog](./data/jobs.json). Older rows are in [archive partitions](./data/archive/jobs/). A run with no new matching jobs can succeed without a commit or an email.

To test the email layout without sending alerts, use `pnpm jobctl email preview` locally. The preview looks for a stored job that requires citizenship and lacks sponsorship. If none exists, it reports `No job found`. Replaying a publish or notify command with delivery enabled can resend real email.

## Operating costs

Estimate screening and qualifications separately. For each stage, multiply input and output token counts by the corresponding model rates and add the two amounts. Count retries and any direct requests for location classification or manual analysis separately. For example, 100 new screens and 12 eligible jobs missing qualifications can produce 100 screening items plus 12 extraction items. Setting `ai.qualifications` to `false` saves the 12 extra items.

Check the rates for your model at [Google](https://ai.google.dev/gemini-api/docs/pricing), [OpenAI](https://openai.com/api/pricing/) or [Anthropic](https://platform.claude.com/docs/en/about-claude/pricing). Also check your Actions usage and SMTP sending limits. To change run frequency, see [workflow schedules](./ARCHITECTURE.md#workflows-and-schedules).

## Troubleshooting

| Symptom | Check |
| --- | --- |
| No config commit | Check Actions, the `setup` label or setup title, the PAT and branch write permissions. The original Public repository skips this workflow. Identical content produces no new commit. |
| No response to `/check-setup` | Post a new comment on the setup issue. Check **Check Setup** and the repository secrets. |
| SMTP validation fails on a board-only install | Check the username, host, port and app password. The config check still verifies the SMTP connection. |
| Jobs are queued for several runs | Inspect the Batch Pipeline summary, provider access, queue and inflight files. A missing Batch API leaves screens queued. See [recovery](./ARCHITECTURE.md#batch-recovery). |
| A job appears in the catalog but is missing from the board | Check the JD, title, country, category and [eligibility rules](./CONFIGURATION.md#how-a-job-matches). Check the category page if the README section is full. |
| The board changed without mail | Check `dashboard.notify`, the publish inputs and the [notification rules](./ARCHITECTURE.md#when-email-is-sent). Expiry, reopen and filter changes alone do not create alerts. |
| A scheduled run skipped work | Check the California time window and whether there was any pending batch work. |

## Local commands

Use the Node version in [.nvmrc](./.nvmrc) and the pnpm version in the [setup action](./.github/actions/setup-jobradar/action.yml). Install dependencies in your checkout.

```sh
pnpm install --frozen-lockfile
pnpm jobctl --help
```

Provide the same secrets through your shell or an untracked local `.env` for commands that need them. If your checkout includes `UPSTREAM.md`, follow its instructions before running discovery.

| Command after `pnpm jobctl` | Effect |
| --- | --- |
| `setup check-config` | Validate the config and credentials |
| `setup get-config` | Write a new config from the setup issue text in `ISSUE_BODY` |
| `scan` / `sync` | Discover postings and save local changes |
| `batch --submit-only` / `batch` | Submit pending work / process batches including collection |
| `batch --retry-failed` | Requeue exhausted jobs and run the batch |
| `job add` / `job add -l <url>` / `job add -f <file>` | Ingest jobs interactively or from a JSON object or array with company, role, link and location. Link mode prompts for missing fields |
| `job analyze -l <url>` | Request a direct analysis and print it without saving a job |
| `job delete -l <url>` / `job delete -f <file>` | Remove exact URLs, one per line in file mode. Removing the last alias deletes the catalog entry and cancels work |
| `job clean` / `job dedup` / `company refresh` | Check dead URLs and prune stale expired jobs / remove duplicates / rebuild company mappings |
| `board refresh` / `email preview` | Regenerate the README, pages and badges / write a local `preview.html` |
| `notify latest` / `notify commit <sha>` / `notify range <from-sha> <to-sha>` | Send eligible alerts from the latest commit, one commit or two Git snapshots |

## Updates

Template copies need to bring in later fixes explicitly. Review code and workflow changes separately from your own configuration and data. Preserve pending batches when updating. Existing users of the legacy two-file layout should read [catalog migration](./ARCHITECTURE.md#legacy-catalog-migration) first.
