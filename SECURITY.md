# Security Policy

Briefing Portal is a self-hosted library for agent output. Harbor Initiative
maintains the project and coordinates security reports for the code, database
schema, deployment templates, and documentation in this repository.

## Supported versions

Security fixes are developed against the current default branch. The project is
pre-1.0, so no long-term support branches are maintained.

| Version | Supported |
| --- | --- |
| Current default branch | Yes |
| Latest tagged release, when one exists | Yes, until superseded |
| Older commits, tags, and forks | No |

If you operate an older deployment, upgrade to the current code to receive
security fixes. Operators who need a supported older deployment should arrange
that separately with Harbor Initiative; community support does not include
backports.

## Reporting a vulnerability

**Do not open a public issue, discussion, or pull request for a suspected
vulnerability.**

Use either private channel:

1. **GitHub private vulnerability reporting (preferred).** Open the repository's
   **Security** tab and select **Report a vulnerability**. Maintainers must
   enable private vulnerability reporting for the repository whenever GitHub
   makes it available. Use this channel whenever it is offered.
2. **Email.** Write to [hello@harborgovcon.com](mailto:hello@harborgovcon.com)
   with `Security report: Briefing Portal` in the subject line. This channel
   remains available as a fallback.

Include as much of the following as you can:

- the affected commit, release, or deployment type;
- the component and URL or API endpoint involved;
- prerequisites and configuration needed to reproduce the issue;
- clear reproduction steps or a minimal proof of concept;
- the observed impact and the security property you believe is broken;
- relevant logs, stack traces, or screenshots with secrets and personal data
  removed;
- how you would like to be credited, or a request to remain anonymous.

If you believe a credential, token, or key has been exposed, rotate or revoke it
immediately. Do not include live production secrets in a report; replace them
with placeholders or test values.

Reports are reviewed on a best-effort basis. This policy does not promise a
response time, a remediation deadline, or a bounty. Harbor Initiative does not
currently operate a bug bounty program, and no payment is offered for reports.

## Coordinated disclosure

Please give the maintainers a reasonable opportunity to investigate and fix the
issue before publishing details. Harbor Initiative will coordinate disclosure
with you, will make a good-faith effort to keep you informed, and will credit
reporters who want credit. If a report is not accepted as a vulnerability, the
maintainers will explain the reasoning when practical.

## Scope

In scope:

- authentication, sessions, magic links, passkeys, and access allowlists;
- authorization, role grants, row-level security policies, and scope checks;
- share links, agent keys, access tokens, and other capability URLs;
- content-origin isolation, host validation, cookie boundaries, and security
  headers;
- injection, cross-site scripting, request forgery, path traversal, and
  unsafe file handling in the application or API;
- exposure of secrets, private content, or cross-tenant data;
- privilege escalation through migrations, database functions, or deployment
  defaults;
- vulnerabilities in code or configuration maintained in this repository.

Out of scope:

- findings that require an already compromised administrator, host, database,
  or cloud account;
- social engineering, phishing, or physical attacks;
- volumetric denial of service, spam, and automated scanning noise;
- vulnerabilities in third-party services or dependencies with no plausible
  exploit path in Briefing Portal (report those upstream as well);
- missing hardening measures with no demonstrated security impact;
- issues that affect only a deployment the reporter is not authorized to test.

## Testing rules and safe harbor

Test only an instance you own or operate, or one for which you have explicit
written permission. Do not access, modify, retain, or disclose another person's
data. Do not degrade service, establish persistence, or use a finding for
anything other than reporting it.

Harbor Initiative will not pursue legal action against researchers who act in
good faith under this policy, stay within the scope and testing rules above, and
report findings promptly. This safe harbor does not protect unauthorized access
to data, extortion, or activity that violates applicable law.

## Security updates

Security fixes are applied to the default branch and noted in the repository's
release notes or GitHub security advisories when appropriate. Operators should
watch the repository for releases and advisories and should subscribe to
notifications for security-related changes. Deployment guidance, including
required secret rotation and migration steps, is published with the relevant
change.

## Contact

Security reports: [hello@harborgovcon.com](mailto:hello@harborgovcon.com)

General support and non-security questions: see [SUPPORT.md](SUPPORT.md).
