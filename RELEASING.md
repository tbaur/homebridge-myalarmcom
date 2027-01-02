# Releasing

[release-please](https://github.com/googleapis/release-please) makes the releases. It works out the version, `CHANGELOG.md`, the git tag, the GitHub Release, and `npm publish` from the commit messages, so don't edit or run any of those by hand.

## Flow

1. Create a branch and commit your changes.
2. Open a PR with a **Conventional Commit title**. When the PR is squash-merged into `main`, the title decides the next version:

   | PR title prefix                                   | Example                                | Version bump |
   | ------------------------------------------------- | -------------------------------------- | ------------ |
   | `fix:`, `perf:`                                   | `fix: handle 409 two-factor challenge` | patch (1.0.0 → 1.0.1) |
   | `feat:`                                           | `feat: add night arming support`       | minor (1.0.0 → 1.1.0) |
   | `feat!:` / `fix!:` or a `BREAKING CHANGE:` footer | `feat!: drop Node 20`                  | major (1.0.0 → 2.0.0) |
   | `chore:`, `docs:`, `refactor:`, `test:`, `ci:`    | `docs: fix typo`                       | no release |

   From `1.0.0` on, these have their normal SemVer meanings: a `feat:` is a minor bump and a breaking change is a major bump. `release-please-config.json` still sets `bump-minor-pre-major` / `bump-patch-for-minor-pre-major`, but those only make the bumps smaller while the version is below `1.0.0`.

3. The **Tests** workflow runs on the PR, on Node 22, 24 and 26, together with a security audit. Then squash-merge the PR to `main`.
4. **release-please** opens or updates a **Release PR** titled `chore(main): release X.Y.Z`. It has the new version in `package.json` and the new `CHANGELOG.md` entries. If you merge several code PRs before a release, they all go into the same Release PR.
5. When you merge the Release PR, the `release.yml` workflow:
   - creates the `vX.Y.Z` git tag,
   - publishes a GitHub Release with the changelog notes,
   - runs the `build`, `verify` and `publish` jobs described in [Release jobs](#release-jobs).

So a release comes down to this: merge the code PR or PRs, approve the Release PR's checks, then merge the Release PR.

## Release jobs

A release has three jobs in `release.yml`. They're separate so that no development tool ever runs in a place where it could change or publish the package:

- **`build`** installs with `--ignore-scripts`, audits the runtime dependencies, builds with `tsc`, checks the build against the committed `dist/`, and packs the tarball. Only npm and the TypeScript compiler run here. The `dist/` check makes sure that the published files are exactly the ones in git.
- **`verify`** runs the code checks and the tests on the same commit. It can't publish, and it never touches the tarball.
- **`publish`** downloads that tarball and publishes it with provenance. It's the only job with `id-token: write`, and publishing a tarball doesn't run any of the package's scripts.

`publish` only runs if `build` and `verify` both pass. If an advisory comes out between the merge and the release, the runtime audit in `build` stops the release.

### If a release job fails

release-please has already tagged `vX.Y.Z` and published the GitHub Release by the time these jobs run, so if one fails, you have a release that never reached npm. The most likely cause is the runtime audit, because an advisory came out after the Release PR was merged.

1. Fix the cause on a branch. For an advisory, update the runtime dependency it's about. Dependabot's `fix:` pull requests do this for you.
2. Merge it. release-please opens the next Release PR, `vX.Y.Z+1`, and that one publishes as usual.
3. Edit the GitHub Release for `vX.Y.Z` to say it was never published to npm. Don't delete or move the tag, because release-please reads it.

## Approve the Release PR checks

`github-actions[bot]` opens the Release PR, because `release.yml` passes `github.token` to release-please. GitHub creates its checks, but holds them until someone with write access approves them.

**Approve them before you merge.** Click "Approve and run" on the Release PR's Checks tab, or do it from the command line:

```bash
sha=$(gh pr view <PR> --json headRefOid --jq .headRefOid)
gh api "repos/tbaur/homebridge-myalarmcom/actions/runs?head_sha=$sha" --jq '.workflow_runs[] | select(.conclusion=="action_required" or .status=="action_required") | .id'
gh api -X POST repos/tbaur/homebridge-myalarmcom/actions/runs/<RUN_ID>/approve
```

- Approve each run id that the list returns. A Release PR usually has two.
- You have to do this for every release, and again each time release-please updates an open Release PR.
- **If you merge without approving, the runs turn red.** They show up as `failure`, with no jobs and no logs. Nothing is broken. It only means that nobody approved them.

GitHub added this step when it [changed how pull requests from bots work](https://github.blog/changelog/2026-06-11-bot-created-pull-requests-can-run-workflows-if-approved/), and it took effect here in late August 2026. It applies to branches in the same repository too, not just to forks, and there's no setting to turn it off. The only way around it is to open the Release PR as somebody else, which needs a GitHub App or a PAT. Neither is set up here, and approving each release is less work.

## Branch protection

The settings that protect `main` are chosen to work with the automated flow above:

- **Require a pull request before merging** (0 required approvals). Nobody can push straight to `main`, but a maintainer who works alone can still merge.
- **Block force-pushes and deletions.**
- **`main` is protected** by the repository ruleset `main` (Settings → Rules → Rulesets): a PR is required (0 approvals) and merged by squash, history stays linear, force-pushes and deletions are blocked, and two checks from GitHub Actions must pass before a PR can merge: `Tests passed` and `scan-pr / osv-scan`. `Tests passed` is green only when the whole `test` matrix and `security` are. The branch also has to be up to date with `main`. If `main` has moved, run `gh pr update-branch <PR>` and wait for the checks again. Nobody is on the bypass list, so not even the maintainer can merge past a red check. If you rename `Tests passed` or the job of the OSV scan, update the ruleset at the same time, or every PR waits for a check that never comes. If you add a job to `test.yml` that has to pass, add it to the `needs` of `tests-passed`. The checks on a Release PR wait until someone approves them, so it can't be merged before they pass. The `build` and `verify` jobs run the runtime audit, build, lint and tests before `publish` starts, so nothing reaches npm untested.

> The Release PR can have required checks, because its runs do start once someone approves them. That makes the approval a step you can't skip. Only a GitHub App or a PAT would remove it.

## Publishing authentication

Publishing uses **npm Trusted Publishing (OIDC)**, so there's no `NPM_TOKEN` secret. On npmjs.com, the package is linked to this repo's `release.yml` workflow:

- Package → **Settings → Trusted Publisher** (Publishing access)
- GitHub Actions publisher: organization/user `tbaur`, repository `homebridge-myalarmcom`, workflow `release.yml`, no environment.

Set up this link before the first Release PR is merged. You only have to do that once, not for each release.

## Forcing a version

To ship an exact version, for example to go from `0.x` to `1.0.0`, put a `Release-As:` footer on the squash commit that lands on `main`:

```text
feat: graduate to 1.0.0

Release-As: 1.0.0
```

In this repository, a squash merge uses the PR title as the subject and leaves the body **blank**, so a footer that's only in the PR description gets lost. When you merge with `gh`, pass the footer yourself:

```bash
gh pr merge <n> --squash \
  --subject "feat: graduate to 1.0.0" \
  --body "Release-As: 1.0.0"
```

release-please then opens a Release PR for that version. Don't edit `package.json`, `.release-please-manifest.json` or `CHANGELOG.md` by hand.

## Notes

- **PR titles decide the releases.** With squash merges, the PR title becomes the commit that release-please reads. Titles with `chore:`/`docs:`/`ci:` don't make a release, and that's on purpose.
- **The Release PR's checks wait for approval.** They don't run on their own, and they go red if the PR is merged first. See [Approve the Release PR checks](#approve-the-release-pr-checks). The code was already tested on its own PR, and the `build` and `verify` jobs build, lint and test it again before `publish` starts, so nothing ships untested.
- **The version comes from `.release-please-manifest.json`.** release-please also sets the one in `package.json`, so don't edit it by hand.
- **release-please settings** are in `release-please-config.json`.

## Manual fallback

You'll rarely need this. It skips the provenance from CI and doesn't update the manifest. If there's no other way:

```bash
npm run clean && npm run build && npm run lint && npm run typecheck && npm test
npm publish --dry-run                  # verify contents
npm publish --access public            # requires npm login + OTP
```

Provenance only works in CI, so a version that you publish by hand has none. It's better to fix the problem and make a new release, as [If a release job fails](#if-a-release-job-fails) describes.
