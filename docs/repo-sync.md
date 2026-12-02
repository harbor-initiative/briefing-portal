# Repository sync and release flow

Briefing Portal has two repositories with different jobs:

| Repository | Visibility | Contents | Role |
|---|---|---|---|
| `harbor-initiative/briefing-portal` | Public | Shared `web/**` product code, public documentation, release notes, and tags | Canonical for shared product code and every public release |
| Private downstream checkout | Private | The synced shared tree plus private Python, operations, and deployment material | Downstream deployment fork; production builds from `master` |

## The rule

1. **Shared code lands in public first.** Every change under `web/**` that both
   repositories carry is opened as a pull request against public `main`,
   reviewed there, and merged there.
2. **Tags define a release.** A public release is an annotated tag on public
   `main` (for example `v0.1.0-rc.4`). Publish the tag only after review and CI
   pass.
3. **Private `master` follows the tag.** After a public tag, sync it into private
   `master`. Private `master` is a superset: the shared web tree plus
   private-only material.
4. **Private-only web changes go upstream before the next tag.** If a change
   under `web/**` exists only in private, open a public pull request for it. Do
   not tag a public release while shared code differs between the two trees.
5. **Public-demo-only assets stay public.** The hosted public demo is a separate
   deployment. Its corpus and runbook do not have to be copied into private;
   exclude them from the sync instead of deleting them from public.
6. **Private material never enters public.** Do not push private history,
   remotes, author identities, internal plans and reviews, the legacy Python
   application, estate deployment files, or secrets to the public repository.

## Set up the remotes

Clone both checkouts separately. In the private checkout, add the public
repository as a read-only remote once:

```bash
# Private checkout.
git remote add public https://github.com/harbor-initiative/briefing-portal.git
git fetch public --tags --prune
git remote -v
```

The public checkout already has `origin` pointing at
`harbor-initiative/briefing-portal`. Do not add the private remote to the public
checkout.

## Release from public

Branch from `main`, open a pull request, and merge it before tagging. Release
candidates are tagged on `main`, never on a feature branch.

```bash
cd path/to/public
git switch main
git pull --ff-only
git switch -c fix/demo-theme
# Edit and commit on the branch.
git push -u origin fix/demo-theme
gh pr create --fill
```

After the pull request is reviewed and merged:

```bash
git switch main
git pull --ff-only
# Run the release checks in docs/development.md.
git tag -a v0.1.0-rc.5 -m "Briefing Portal v0.1.0-rc.5"
git push origin v0.1.0-rc.5
```

The tag and the public `main` commit it points at are the release identity. The
hosted public demo is rebuilt from that release as described in
[demo operations](demo-operations.md).

## Sync the release into private `master`

The public tree was created as a clean-room release and does not share a root
commit with the private history, so an ordinary merge is not available. Sync
the release delta instead:

```bash
cd path/to/private
git switch master
git pull --ff-only
git fetch public --tags --prune

# Export the shared product paths changed by the release.
git -C path/to/public diff v0.1.0-rc.4...v0.1.0-rc.5 \
  -- web > /tmp/briefing-portal-rc.5.patch

git apply --3way /tmp/briefing-portal-rc.5.patch
git add -A
git commit -m "chore: sync public v0.1.0-rc.5 into master"
git push origin master
```

If the repositories ever share a base commit, a normal
`git merge --no-ff v0.1.0-rc.5` replaces the patch step. Until then, do not use
`git merge --allow-unrelated-histories` to join the histories; it makes every
later sync harder to review.

The shared sync scope is `web/**`. A release that also changes `db/migrations`
needs a separate, reviewed migration commit on private `master`: compare the
files, apply only the intended steps, and keep private-only schema helpers such
as `db/schema.sql` and `db/local_auth_shim.sql` out of public.

### Public-demo-only files

When the private deployment does not ship the hosted public demo, exclude the
demo chain as a unit:

```bash
git apply --3way \
  --exclude='web/demo-pages/html-effectiveness/*' \
  --exclude='web/scripts/demo-corpus.ts' \
  --exclude='web/scripts/demo-seed-lib.ts' \
  --exclude='web/scripts/demo-content.ts' \
  --exclude='web/scripts/seed-public-demo.ts' \
  /tmp/briefing-portal-rc.5.patch
```

The corpus loader reads the tracked pages at module load, and
`web/scripts/demo-content.ts` imports it. Exclude the whole chain, or copy the
pages with it. If the private deployment still runs `pnpm seed:demo`, keep the
pages and the loaders together; do not split a loader from the files it reads.
Public-only documentation such as `docs/demo-assets.md` and
`docs/demo-operations.md` is outside the `web/**` sync; keep it in public.

### Verify the sync

Compare the private tree with the public tag before pushing:

```bash
git diff --stat v0.1.0-rc.5 -- web
```

The only differences should be the intentionally excluded demo set and any
private override that is tracked as private-only. A difference in shared product
code is drift: resolve it before deploying. Then build the private deployment
from `master`; do not deploy from a public tag or a feature branch.

## Upstream private-only web changes

A web change that originates in private must reach public before the next tag.
Export only the private-authored commits, not the sync commits:

```bash
cd path/to/private
git log --oneline v0.1.0-rc.5..master -- web
git format-patch <first-private-commit>^..master -- web -o /tmp/upstream-web
```

Apply them on a public branch and follow the normal pull-request flow:

```bash
cd path/to/public
git switch main
git pull --ff-only
git switch -c fix/upstream-<topic>
git am /tmp/upstream-web/*.patch
git push -u origin fix/upstream-<topic>
gh pr create --fill
```

After that pull request merges and a new tag is cut, sync the tag back into
private `master`. This keeps the private tree a superset instead of a fork.

## Release checklist

- [ ] The public pull request is reviewed, CI is green, and `main` is current.
- [ ] `CHANGELOG.md` has a dated section for the tag, with correct compare and
      release links.
- [ ] `README.md`, `ROADMAP.md`, and `docs/index.md` name the current release.
- [ ] The annotated tag is created from public `main` and pushed.
- [ ] Private `master` is synced from the tag; shared `web/**` has no unexpected
      diff.
- [ ] The private deployment is rebuilt from `master`; the hosted demo is
      rebuilt from the public release.
- [ ] No private material appears in the public tree or history.

## What not to do

- Do not tag a release from a private branch or a feature branch.
- Do not merge unrelated public and private histories.
- Do not delete a public-demo file from public because private does not need it.
- Do not add the private remote to the public checkout, or push private history
  to the public repository.
- Do not deploy the private instance from a public tag instead of `master`.
