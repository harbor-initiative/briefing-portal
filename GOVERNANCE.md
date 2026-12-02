# Governance

Briefing Portal is an Apache-2.0 open-source project stewarded by Harbor
Initiative. This document explains how the project makes decisions, reviews
security-sensitive work, approves releases, and draws the boundary between the
open-source project and Harbor Initiative's name, brand, and commercial
services.

This is project policy, not a contract. The [Apache License 2.0](LICENSE)
controls the rights to use, modify, and distribute the software. If this
document conflicts with the license, the license controls.

## Principles

- **Open participation.** Anyone may report bugs, propose changes, improve
  documentation, and participate in review.
- **Private by default.** The product's security boundaries are not bargaining
  chips. Changes that weaken access control, content isolation, or auditability
  need explicit security review.
- **Reviewable decisions.** Decisions are made in public issues, pull requests,
  or discussion threads so that the reasoning and objections stay with the code.
- **Boring, reversible steps.** Prefer small changes, additive migrations, and
  a clear rollback path over broad rewrites.
- **No pay-to-play.** Commercial support does not buy roadmap control, votes,
  or exceptions to the license.

## Roles

### Users

Anyone who deploys, evaluates, or reads from an instance of Briefing Portal.
Users are not required to contribute, but reproducible bug reports and
deployment feedback are valuable.

### Contributors

Anyone who submits code, documentation, design, tests, or operational guidance.
Contributors participate in review and discussion but do not merge changes
unless they are also maintainers.

### Maintainers

Maintainers have review, merge, triage, and release responsibilities. They are
expected to:

- review contributions promptly and respectfully;
- keep the security invariants in the documentation true;
- triage issues, security reports, and dependency advisories;
- prepare releases and release notes;
- enforce the [project code of conduct](CODE_OF_CONDUCT.md); and
- act in the interest of the project and its users, not a single employer or
  customer.

Maintainer access is administered by Harbor Initiative at the organization
level. The public maintainer record is [MAINTAINERS.md](MAINTAINERS.md); the
project does not publish individual maintainer names there.

### Security reviewers

Security reviewers are maintainers with demonstrated experience in application
security, database access control, authentication, or content isolation. A
security reviewer may be designated for a specific review without becoming a
permanent role. Harbor Initiative may arrange an independent reviewer when the
active maintainers do not include the expertise a change requires.

### Release manager

The release manager is a maintainer who prepares a release. The role rotates
and is not a separate class of authority. The release manager assembles the
version, changelog, documentation, and verification evidence, and coordinates
approval.

### Harbor Initiative steward

Harbor Initiative holds the repository, project name, domain, and
infrastructure, and handles legal, trademark, and access administration. The
steward does not make technical decisions by fiat. It may act urgently to
protect users or the project, such as suspending compromised credentials or
removing access after a serious conduct or security violation, and must explain
that action to the maintainers afterward.

## Decision making

### Lazy consensus

Most decisions use lazy consensus:

1. A proposal is opened as an issue, pull request, or written plan in the
   repository.
2. Maintainers and contributors review it for a comment period:
   - **Routine changes** (typos, documentation corrections, small fixes with no
     behavior change) may be merged after one maintainer approval.
   - **Normal changes** (features, behavior changes, dependency updates) stay
     open for at least five calendar days.
   - **Significant changes** (security boundaries, access-control or data-model
     changes, public API contracts, licensing, governance, release process, or
     trademark policy) stay open for at least ten calendar days and need two
     maintainer approvals.
3. Silence is consent only after the comment period and only when the required
   reviews are present. Lazy consensus never overrides a required security
   review, a failing check, or a release gate.
4. An objection must be specific, actionable, and relevant to the proposal. The
   author responds, and the group looks for a revised proposal that addresses
   the concern.
5. A maintainer may shorten a comment period for a trivial or urgent change,
   stating the reason in the thread. Security fixes may use the expedited path
   below.

### When consensus fails

If a substantive objection remains after discussion, maintainers resolve the
question by a recorded vote:

- each active maintainer has one vote;
- a quorum is more than half of the active maintainers;
- a simple majority decides ordinary questions, and a tie leaves the status quo
  in place;
- changes to this document need a two-thirds majority of active maintainers;
- a release-blocking security objection cannot be overridden without a written
  risk acceptance from Harbor Initiative recorded in the pull request.

If fewer than two active maintainers are available, Harbor Initiative appoints
an additional maintainer or independent reviewer before a vote or a release.

### Changes to this document

Changes to governance follow the significant-change process: a public pull
request, a ten-day comment period, and a two-thirds majority of active
maintainers. Harbor Initiative reviews changes that affect the license,
trademark, or legal structure.

## Security review

Security-sensitive changes require review by a security reviewer who is not the
author. The author cannot self-approve. If no qualified reviewer is available,
the change waits until Harbor Initiative arranges one.

Security-sensitive areas include, at minimum:

- authentication, sessions, passkeys, and account recovery;
- authorization, row-level security policies, `SECURITY DEFINER` functions, and
  database role or grant changes;
- the content origin, CSP headers, HTML sanitization, upload parsing, and file
  serving;
- agent keys, scopes, share links, content tokens, and capability checks;
- secret handling, configuration defaults, and logging;
- cryptography, random token generation, and password or key storage; and
- dependency updates that address a security advisory or change a trust
  boundary.

A security-sensitive pull request should include the threat being addressed,
the boundary affected, tests that exercise the denial path as well as the happy
path, and a migration and rollback plan where data or policy changes. No
critical or high-severity vulnerability may be knowingly merged or released
without a documented risk acceptance from Harbor Initiative.

### Reporting a vulnerability

Do not open a public issue for a suspected vulnerability. Report it privately
through GitHub's private vulnerability reporting when the repository offers it,
or by email to **hello@harborgovcon.com**. The full reporting process, scope,
and safe-harbor terms are in [SECURITY.md](SECURITY.md). Include the affected
version or commit, a description, reproduction steps, and any suggested fix or
mitigation. The project will acknowledge the report, investigate, and coordinate
disclosure on a best-effort basis. Please allow time for a fix and a release
before publishing details. Reporters are credited in the advisory or release
notes if they wish.

### Dependency and advisory handling

Maintainers triage dependency advisories and security reports as project work.
A security release may bypass the normal comment periods when necessary: two
maintainers, including a security reviewer, must approve the exact commit, and
the expedited release is documented afterward. A release is blocked while a
known critical or high-severity issue remains unresolved without an explicit
risk acceptance.

## Release approval

Only maintainers may publish a release. Every release follows the same gate:

1. **Prepare.** The release manager opens a release pull request containing the
   version, [CHANGELOG.md](CHANGELOG.md) entry, documentation updates, known
   limitations, and migration notes.
2. **Verify.** Checks run on the exact commit being released. The release must
   build, migrate, and pass the project's test suites for the supported
   deployment paths.
3. **Review.** At least one maintainer other than the release manager approves
   the release. Security-sensitive releases also need security reviewer
   sign-off.
4. **Confirm no blockers.** No unresolved release-blocking security issue,
   license problem, or private-data finding remains.
5. **Tag.** The approved commit receives an annotated tag, and the release notes
   are published from that tag.

Briefing Portal follows [Semantic Versioning](https://semver.org/). Before
1.0.0, minor versions may include breaking changes; pre-release tags such as
`-rc.1` are explicitly not stable and may change without a compatibility path.
The changelog records user-visible changes and known limitations.

An urgent security release may use an expedited review with two maintainers,
including a security reviewer, and a post-release review. A release may be
withdrawn or superseded if a serious defect is found; the changelog and release
notes identify the replacement.

## Maintainer lifecycle

### Becoming a maintainer

A contributor may be nominated by an existing maintainer after a sustained
record of useful contributions, sound review, and good judgment. The nomination
is a public issue or pull request and follows the significant-change process.
Harbor Initiative provisions repository access after consensus and confirms the
organization-level maintainer record.

### Inactivity and emeritus status

A maintainer who has not participated for six months may be moved to emeritus
status after contact and a stated intention to step back. Emeritus maintainers
are credited for their work and may return through the normal nomination
process. Emeritus status does not imply a continuing vote.

### Removal

A maintainer may be removed for sustained inactivity, repeated bad-faith review,
a serious code-of-conduct violation, a security violation, or loss of the
trust required for repository access. Removal follows consensus of the other
active maintainers, except that Harbor Initiative may suspend access immediately
when necessary to protect users or the project. Any immediate action is
reviewed by the remaining maintainers afterward.

## Trademark and brand boundary

The Apache License 2.0 grants copyright and patent rights. It does **not** grant
trademark or brand rights.

The names **Harbor Initiative** and **Briefing Portal**, and their associated
logos and visual identifiers, are used by Harbor Initiative to identify the
official project. You may:

- use the code under the Apache License 2.0, including in commercial and
  modified distributions;
- make accurate, nominative references such as "a fork of Briefing Portal" or
  "compatible with Briefing Portal"; and
- configure an instance's own display name, colors, and materials for a
  white-label deployment.

You may not use the project names or logos in a way that states or implies that
a fork, hosted service, or modified distribution is the official project or is
endorsed by Harbor Initiative. A modified distribution that could be confused
with the official project should use a different name and logo. Preserve the
[LICENSE](LICENSE) and [NOTICE](NOTICE) files and any attribution required by
the license.

White-label configuration changes the appearance of one deployment; it does not
transfer ownership of the project marks. Questions about brand use can be sent
to **hello@harborgovcon.com**.

## Commercial support separation

Harbor Initiative may offer commercial deployment, hosting, support, training,
or custom development for Briefing Portal under separate agreements. Those
services are separate from the open-source project:

- The project remains community-supported on a best-effort basis through public
  issues and discussions. The community channel has no response-time or
  resolution guarantee.
- Buying commercial services is not required to use, modify, distribute, or
  contribute to the project.
- Commercial work does not change the license, add a proprietary feature tier to
  this repository, or give a customer extra votes, roadmap control, or an
  exception to security review.
- Maintainers disclose conflicts of interest and recuse themselves from
  decisions that directly benefit a commercial arrangement they control.
- Paid support does not grant access to another customer's data or to private
  project infrastructure.
- A hosted demo, when offered, is a separate deployment using synthetic
  content. It is provided for evaluation, not as a production service or a
  commitment to host user content.

Community support and commercial support are both expected to follow the same
security and privacy rules. A commercial agreement may add obligations between
Harbor Initiative and its customer, but it cannot remove rights granted to
everyone else by the Apache License 2.0.

## Code of conduct

All project spaces, including issues, pull requests, discussions, reviews, and
release channels, are covered by the [project code of
conduct](CODE_OF_CONDUCT.md). Maintainers enforce it. Reports may be sent
privately to **hello@harborgovcon.com**; reports
are handled by maintainers who are not involved in the incident, with Harbor
Initiative available for escalation.

## Contributions and licensing

Unless a contribution explicitly states otherwise, it is submitted under the
Apache License 2.0, consistent with the repository license. The project uses the
Developer Certificate of Origin instead of a separate contributor license
agreement: commits must carry a `Signed-off-by` line certifying that the
contributor has the right to submit the work on those terms. Contribution
mechanics, development setup, and review expectations are described in
[CONTRIBUTING.md](CONTRIBUTING.md).
