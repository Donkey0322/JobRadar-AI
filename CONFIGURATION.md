# Configuration

[Installation](./installation.md) · [Architecture](./ARCHITECTURE.md) · [Active config](./config.json) · [Validation schema](./src/config/schema.ts)

The board and email use the same job filters. Two separate switches control sending email and spending an extra AI request on qualifications. Neither switch changes which jobs match.

## Example

This example tracks US software and data internships and entry-level roles. It keeps roles with citizenship or visa restrictions visible, skips qualifications and disables email. Replace the example addresses and select a model available to your account.

```json
{
  "target": {
    "intern": ["summer intern", "off-season intern"],
    "full-time": ["entry level"],
    "countries": ["USA"],
    "filter": {
      "USA": {
        "allow_citizenship_required": true,
        "allow_no_sponsorship": true
      }
    },
    "keywords": ["software", "swe", "data"],
    "priorityKeywords": ["software", "swe"],
    "excludeKeywords": ["hardware", "firmware"]
  },
  "ai": {
    "enabled": true,
    "provider": "google",
    "model": "gemini-3.5-flash-lite",
    "qualifications": false
  },
  "dashboard": { "notify": false },
  "sender": {
    "host": "smtp.gmail.com",
    "port": 587,
    "user": "sender@example.com",
    "email": "sender@example.com"
  },
  "receiver": { "emails": ["reader@example.com"] }
}
```

To exclude US jobs that explicitly require citizenship or rule out sponsorship and receive alerts for the remaining matches, set both US allowances to `false` and `dashboard.notify` to `true`. Unknown citizenship or sponsorship remains eligible. Turn on `ai.qualifications` separately if you want the extra detail.

## How a job matches

The [Posting class](./src/modules/posting/posting.ts) combines two decisions in `evaluate(config)`. A job must pass both.

1. **Title** — `isTarget(config)` checks the role against the [title rules](./src/modules/posting/screening.ts) and the configured keywords and levels. Discovery also uses the title to decide which jobs merit screening.
2. **Description** — `isEligible(config)` checks the parsed job description (JD) against the selected countries, categories and per-country restrictions. A job can list several countries, and one selected country is enough. The JD countries can differ from the listing location.

For example, a **Software Engineer Intern** in the USA with a summer JD and `citizenship: true` matches the example config. Changing `allow_citizenship_required` to `false` removes it from the board and rules it out for future alerts. Changing only `dashboard.notify` leaves the board intact.

The catalog retains jobs that fail these checks. The board also requires a company, role, link, timestamp and a JD with a country and category. Email additionally requires a [new, active match in the Git range](./ARCHITECTURE.md#when-email-is-sent).

### Roles and keywords

| Setting under `target` | Meaning |
| --- | --- |
| `intern` | Choose `summer intern`, `off-season intern` or both |
| `full-time` | Choose one or more of `entry level`, `mid level`, `senior level` |
| `keywords` | Domain matches. If omitted, the defaults are `software`, `swe` and `fde`. An explicit empty array supplies no domain matches |
| `priorityKeywords` | A match overrides `excludeKeywords` and satisfies the domain check. Other title and JD checks still apply |
| `excludeKeywords` | Reject matching titles unless a priority word also matches |

Select at least one category. Omit an unused role group instead of giving it an empty array. Title matching is case-insensitive and uses word boundaries. A pattern like `back-end` matches “back end”, “back-end” and “backend”. A title must also match a technical occupation and avoid the built-in non-tech exclusions. A technical title without a clear level, such as **Software Engineer**, can be screened so its JD can establish the level.

### Countries and eligibility

- `target.countries` is required. See [accepted country names](./src/constants/country.ts), including `Remote`, `Other` and `Unsure`. Select `Unsure` explicitly to accept an undetermined country. A manually configured empty array accepts every country except `Unsure`. During a scan, a job whose listing location is undetermined still goes to JD analysis, and this setting applies to the countries found there. A job based in several countries matches when any of them is selected.
- Every key in `target.filter` must appear in `target.countries`. An omitted country rule adds no restrictions. A job in several selected countries passes when any one of their rules accepts it. The setup form applies the same options to all selected countries. Edit the file directly for different country rules.

| Country rule | When set to `false` | When `true` or omitted |
| --- | --- | --- |
| `allow_citizenship_required` | Exclude only `jd.citizenship === true` | Allow citizenship requirements |
| `allow_no_sponsorship` | Exclude only `jd.sponsorship === false` | Allow jobs without sponsorship |

The board can show restriction badges for allowed jobs. Unknown values (`null`) pass both rules.

## AI and qualifications

| Setting | Behavior |
| --- | --- |
| `ai.enabled` | Required. Use `"ai": { "enabled": false }` to disable new automated AI analysis. Existing parsed jobs can still appear |
| `ai.provider` | Required when enabled. Choose `google`, `openai` or `anthropic` |
| `ai.model` | Required when enabled. Choose a model with Batch API support and supply `AI_API_KEY` separately |
| `ai.qualifications` | Defaults to `true` when AI is enabled. Set to `false` to screen descriptions without requesting additional qualifications |

Automatic JD screening and qualification extraction use the provider's Batch API. The old `dashboard.batchOnly` setting has been retired. Location classification and manual `job analyze` can use direct requests.

A new, matching job with no qualifications can require a second batch item. Expired or reopened jobs and jobs with existing qualifications skip that pass. A manually analyzed bare link has no title, so its qualification check uses JD eligibility. Turning the switch off preserves stored qualifications. Turning it on does not rescan the entire catalog.

## Email

| Setting | Behavior |
| --- | --- |
| `dashboard.notify` | Defaults to `true`, including when `dashboard` is absent. Set to `false` for a board without email |
| `sender.host`, `sender.port` | SMTP host and integer port from 1 to 65535 |
| `sender.user`, `sender.email` | SMTP login and sender address. Provide the password separately as `SMTP_PASS` |
| `receiver.emails` | At least one valid recipient address |

The schema requires the sender and recipients even with delivery disabled. Configuration checks still verify SMTP. These addresses are visible to readers of the repository and the setup issue.

## Optional upstream and scheduling

Only checkouts that implement upstream reuse use the `upstream` object. Its fields are `countries` (where to wait for a shared JD), `waitDays` (nonnegative integer) and `selfAnalysisLimit` (positive integer per run). See `UPSTREAM.md` in those checkouts. Adding this object alone cannot install the integration.

[Workflow files and routing rules](./ARCHITECTURE.md#workflows-and-schedules) control timing. A config-only change can redraw the board without sending historical alerts. The [setup form](./.github/ISSUE_TEMPLATE/setup.yml) rewrites the file and omits advanced settings, including `dashboard` and `upstream`.
