# Pull request

<!--
Thanks for contributing to Briefing Portal. Keep the change focused, run the
checks that apply, and remove this comment block before opening the pull
request.
-->

## Summary

<!-- What changes, and why? Link the issue or discussion when one exists. -->

Fixes #

## Tests

<!--
Describe what you ran and any checks you could not run. Use scratch databases
and synthetic content only; never paste credentials, connection strings, or
private content into this description.
-->

- [ ] `pnpm --dir web typecheck`
- [ ] `pnpm --dir web lint`
- [ ] `pnpm --dir web test`
- [ ] `pnpm --dir web test:db` (PostgreSQL 17 with `db/bootstrap.sql` and migrations applied)
- [ ] `pnpm --dir web test:http`
- [ ] `pnpm --dir web test:agent`
- [ ] `pnpm --dir web test:e2e` (Playwright)
- [ ] Not applicable, or covered in the notes below

Notes:

## Security and privacy

- [ ] No secrets, tokens, connection strings, cookies, or private keys are added to code, fixtures, logs, or screenshots.
- [ ] Test data is synthetic; no private library content, personal data, or production exports are included.
- [ ] Changes to authentication, authorization, row-level security, agent scopes, the allowed-email policy, content isolation, or file access are described below.
- [ ] New or changed migrations are compatible with the supported upgrade path, and rollback behavior is documented.
- [ ] New dependencies are necessary and their licenses are compatible with Apache-2.0.

Notes:

## Documentation

- [ ] User-visible behavior is documented in `docs/` or the relevant `README.md`.
- [ ] Configuration changes are reflected in `web/.env.example` or `deploy/portal/.env.example`.
- [ ] No documentation change is needed.

## Release note

<!-- One or two sentences in user-facing terms. This may be reused in release notes. -->

- [ ] No user-visible change.
- [ ] Breaking change; upgrade or migration steps are described below.

Release note:
