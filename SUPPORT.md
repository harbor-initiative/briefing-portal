# Support

Briefing Portal is open-source, self-hosted software maintained by Harbor
Initiative. Community support is provided on a best-effort basis by maintainers
and contributors. No response time, resolution time, or service-level agreement
is offered through community channels.

Use the channel that matches your request:

| Request | Where to go |
| --- | --- |
| Usage questions, setup help, design discussion | GitHub Discussions, or the question issue form when Discussions is not enabled |
| Reproducible bug or unexpected behavior | GitHub Issues |
| Security vulnerability or suspected data exposure | Private reporting only: [SECURITY.md](SECURITY.md); never a public issue |
| Commercial deployment or support | [hello@harborgovcon.com](mailto:hello@harborgovcon.com) |

## Before asking a question

Start with the documentation in this repository:

- the repository README for the product overview and quick start;
- [web/README.md](web/README.md) for local development, environment variables,
  access control, and web commands;
- [deploy/portal/README.md](deploy/portal/README.md) for the Docker Compose
  stack, local TLS, backups, restore drills, and smoke tests;
- the Markdown guides in `docs/` for architecture, deployment, content
  isolation, and API details.

Search existing discussions and issues before opening a new one. Include the
commands you ran, the exact error text, and what you already tried. Remove
secrets, tokens, connection strings, email addresses, and briefing content from
anything you post publicly.

## Usage questions and discussions

Use GitHub Discussions for how-to questions, configuration advice, design
questions, and ideas that are not yet a concrete bug. If Discussions is not
enabled for the repository, use the question issue form.

Good usage reports include:

- what you are trying to accomplish;
- your deployment path (direct Node development, Docker Compose, or another
  self-hosted setup);
- the relevant configuration names, with values redacted;
- the command or page involved;
- the behavior you expected and what happened instead.

Do not post production credentials, database dumps, or private briefing
material. Reproduce with synthetic data whenever possible.

## Bug reports

Open a GitHub issue for a reproducible defect in the application, API, database
migrations, deployment templates, or documentation. A useful report includes:

- the commit, release tag, or image tag you are running;
- the deployment method and relevant versions (OS, Node.js, pnpm, PostgreSQL,
  browser);
- clear reproduction steps, preferably against a fresh instance with synthetic
  data;
- the expected result and the actual result;
- sanitized logs, screenshots, or stack traces;
- whether the issue reproduces after upgrading to the current default branch.

If the problem involves a vulnerability, stop and use the private process in
[SECURITY.md](SECURITY.md). Do not file it as a public bug.

## Security vulnerabilities

Report suspected vulnerabilities through GitHub private vulnerability
reporting when available, or by email to
[hello@harborgovcon.com](mailto:hello@harborgovcon.com). Do not open a public
issue, discussion, or pull request. The full policy, scope, testing rules, and
safe-harbor terms are in [SECURITY.md](SECURITY.md).

## Commercial deployment and support

Harbor Initiative separately offers commercial deployment and support for
organizations that need more than community channels. Commercial engagements are
scoped and agreed in writing and may include deployment assistance, upgrades,
operational guidance, or a support arrangement.

Community channels do not create a commercial relationship or an SLA. Contact
[hello@harborgovcon.com](mailto:hello@harborgovcon.com) to discuss commercial
deployment or support.

## What community support does not cover

Community support does not include guaranteed response or fix times, emergency
production response, long-term support for older commits or tags, custom
development, managed hosting, or recovery of data you did not back up. Those
needs require a separate commercial arrangement.

Operators are responsible for their own deployment, backups, access control,
secret management, upgrades, and monitoring. Follow the deployment documentation
and test restores before relying on a backup.
