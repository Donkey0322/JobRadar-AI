# Security Policy

JobRadar AI is an open-source template that runs inside your own GitHub repository using GitHub Actions. Because it may use API keys, SMTP credentials, personal access tokens, and AI provider credentials, please handle configuration and issue reports carefully.

## Supported Versions

This project is currently maintained from the `main` branch.

| Version                           | Supported   |
| --------------------------------- | ----------- |
| `main`                            | Yes         |
| Older forks or modified templates | Best effort |

If you created your own repository from this template, you are responsible for keeping your copy updated with security-related changes from the upstream repository.

## Reporting a Vulnerability

Please do not open a public issue containing sensitive information.

Sensitive information includes:

- API keys
- SMTP passwords
- GitHub personal access tokens
- GitHub Actions secrets
- Private repository names
- Private email addresses
- Private job preferences
- Workflow logs that expose credentials or internal configuration

If you find a vulnerability, report it privately through [GitHub private vulnerability reporting](https://github.com/Donkey0322/JobRadar-AI/security/advisories/new).

Recommended report contents:

- A clear description of the issue
- Steps to reproduce, if applicable
- Affected files, workflows, or commands
- Whether any secret or token may have been exposed
- Suggested fix, if you have one

Please avoid including real credentials in your report. Use redacted examples instead.

## Secrets and Credentials

JobRadar AI expects sensitive values to be stored in GitHub Actions Secrets, not committed to the repository.

Common secrets may include:

- `AI_API_KEY`
- `SMTP_PASS`
- `PAT`
- Provider-specific API keys or tokens

Never commit secrets into:

- `config.json`
- `.env`
- README files
- Issue descriptions
- Pull requests
- GitHub Actions logs
- Generated data files

If a secret is accidentally exposed, rotate it immediately.

## GitHub Token Permissions

The workflows require a fine-grained personal access token stored as `PAT` for checkout and selected writes, including setup. Jobs and Batch push their own data with the built-in token and publish within the same run. This avoids recursively starting push workflows. See [GitHub workflow triggers](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow) and the [workflow overview](./ARCHITECTURE.md#workflows-and-schedules).

Limit what that token can do:

- Use a [fine-grained token](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens).
- Scope it to this one repository.
- Grant **Contents → Read and write**. Issue comments use the built-in `GITHUB_TOKEN`.
- Set an expiration date and rotate it when it expires.

Workflow-level `permissions:` blocks still limit the built-in `GITHUB_TOKEN` for each job.

## Workflow Security

Before enabling workflows in a public repository, review:

- `.github/workflows/*`
- Issue-triggered workflows
- Pull request-triggered workflows
- Scripts that commit generated files
- Scripts that read issue form contents
- Scripts that call external APIs

Be careful with workflows triggered by issues, pull requests, or external contributors. Treat issue and pull request content as untrusted input.

### Issue-triggered workflows in public repositories

Review these triggers before accepting public submissions. The default conditions check issue content or labels and do not require a collaborator role.

- **Add Job From Issue** (`add-job-from-issue.yml`) processes opened or edited issues with an `Add Job` title prefix or the `add-job` label. A submission can cause a runner to fetch an external URL, queue paid analysis, write catalog data and send an alert. Filtering and deduplication do not establish that a submitted URL is trustworthy.
- **Check Setup** (`check-setup.yml`) runs on any comment containing `/check-setup` on a setup issue. It verifies SMTP login and checks the model when AI is enabled.
- **Setup from Issue** (`setup-from-issue.yml`) can replace `config.json` in template copies when a matching issue is opened or edited. This can change recipients and remove an explicit `dashboard.notify: false`. The workflow skips the original Public repository.

For a public repository, consider one or more of:

- Disable **Add Job From Issue** in the Actions tab if you do not need public submissions.
- Restrict issue workflows to trusted authors. For comment triggers, check the comment author as well as the issue author.
- Disable **Setup from Issue** after use or restrict its trigger to trusted maintainers. Closing one issue leaves future triggers enabled.

## AI Provider Security

Automated screening and optional qualification extraction can send job descriptions and metadata through the provider's Batch API. Manual analysis and location classification can use direct requests. Review [AI provider usage](./PRIVACY.md#ai-provider-usage) when selecting a provider.

Do not send private notes, secrets, internal documents, or confidential job preferences to AI providers unless you understand and accept the provider’s data policy.

Review the privacy and data usage terms of your selected AI provider before enabling AI parsing.

## Email Security

If email notifications are enabled, JobRadar AI sends alerts through your configured SMTP provider.

Protect your SMTP credentials carefully. If your email provider supports app passwords, use an app password instead of your main account password.

## Public Repository Warning

If your JobRadar AI repository is public, the following may be visible to others:

- Generated job data
- README job board output
- Workflow run history
- Workflow logs
- Non-secret configuration values, including sender and receiver email addresses in `config.json`
- Open issues and issue form submissions

Do not put private information in public configuration files or issue forms.

## Dependency Security

This project uses Node.js and pnpm. To reduce dependency risk:

- Keep dependencies updated
- Review lockfile changes
- Run dependency audits when appropriate
- Avoid installing untrusted packages
- Review third-party GitHub Actions before using them
- Consider pinning third-party actions such as `pnpm/action-setup` and `actions/*` to a full commit SHA instead of a version tag. Workflows currently reference version tags, which the action owner can move.

## Maintainer Notes

Security fixes may be released through commits, pull requests, or GitHub Releases.

Users who created repositories from this template should periodically compare their copy with the upstream repository and apply important workflow, dependency, and security updates.
