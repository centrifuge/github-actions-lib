# Centrifuge GitHub Actions Library

Centralized CI/CD pipelines for Centrifuge app repos (`apps-invest`,
`apps-management`), published as **reusable workflows** (`workflow_call`).
Each app keeps only thin caller workflows that pass app-specific inputs and
its own secrets — pipeline changes happen once, here, and roll out to every
consumer.

## Contents

```
.github/workflows/
  app-ci-checks.yml             PR quality gate: format-n-lint, pnpm-audit (own check), TruffleHog, pinact
  app-build-deploy-dev.yml      PR → preview deploy; push to main → nightly deploy; optional Lighthouse
  app-build-deploy-release.yml  prereleased → staging (+ optional demo); released → promotion notice
  app-promote-production.yml    allowlist-gated production promotion (workflow_dispatch caller)
  app-rollback.yml              allowlist-gated rollback (prod: version traffic shift; staging/demo: bundle redeploy)
  lib-ci.yml                    this repo's own CI (actionlint, pinact, yamllint, the ai-review renderer's tests)
actions/
  setup-app/                    Node + pnpm bootstrap (pnpm version from package.json "packageManager")
  build-app/                    build + artifact upload (+ release bundle upload on prerelease)
  deploy-app/                   wrangler deploy per environment (preview/nightly/demo/staging/prod)
  linked-issue/                 fails a PR with no linked issue (IT compliance control; any repo)
  ai-review/                    the AI review's output contract (prepare) and its comment (render); any repo
lighthouserc.json               shared LHCI config used by app-build-deploy-dev's performance job
```

## How the workflows find their composite actions

The reusable workflows here reference this library's composite actions
**cross-repo by full path**:

```yaml
- uses: actions/checkout@<sha>            # caller repo
- uses: centrifuge/github-actions-lib/actions/build-app@<full-commit-sha> # pin a lib commit
  with:
    app-name: my-app
    node-version: '24'
```

Do **not** `actions/checkout` this library into a path and reference
`uses: ./that-path/actions/x`: a `./` reference in a reusable workflow
resolves at compile time against the workflow's own repo tree, not the
runtime workspace, and every caller gets a `startup_failure` with zero jobs.

Consumers and the library's own composite refs pin a **full commit SHA**, never
`@main`: a merge here reaches no pipeline until a consumer bumps its pin in a
reviewed PR. Inside the library the SHA names an earlier lib commit, so a
composite change reaches a workflow in the lib only after a follow-up bump.
The only legitimate runtime checkout of this repo is the Lighthouse job
reading `lighthouserc.json` as a plain file.

## Usage

Thin caller examples (see `apps-invest` / `apps-management` for the real ones):

```yaml
# .github/workflows/ci-checks.yml
name: '🔍 CI Checks'
on:
  pull_request:
jobs:
  ci:
    permissions:
      contents: read
      actions: read
      packages: read
    uses: centrifuge/github-actions-lib/.github/workflows/app-ci-checks.yml@<full-commit-sha> # pin a lib commit
    with:
      node-version: '24'
      codespell-skip: 'src/assets/**,.svg,.png'
```

```yaml
# .github/workflows/deploy-prod.yml
name: 🚀 Staging/Production Deploy
on:
  release:
    types: [released, prereleased]
permissions: {}
concurrency: build-${{ github.ref_name }}
jobs:
  build-deploy:
    permissions:
      contents: write        # ceiling: gh release upload in the build job
      deployments: write
      packages: read
    uses: centrifuge/github-actions-lib/.github/workflows/app-build-deploy-release.yml@<full-commit-sha> # pin a lib commit
    with:
      app-name: my-app
      node-version: '24'
      cloudflare-account-id: ${{ vars.CLOUDFLARE_ACCOUNT_ID }}
    secrets:
      cloudflare-api-token: ${{ secrets.CLOUDFLARE_API_TOKEN }}
```

### Caller permission ceilings

The caller job's `permissions:` is the ceiling for every job in the called
workflow (called jobs can only downgrade):

| Workflow | Caller job permissions |
|---|---|
| `app-ci-checks.yml` | `contents: read`, `actions: read`, `packages: read` |
| `app-build-deploy-dev.yml` | `contents: read`, `deployments: write`, `packages: read` |
| `app-build-deploy-release.yml` | `contents: write`, `deployments: write`, `packages: read` |
| `app-promote-production.yml` | `contents: read`, `deployments: write` |
| `app-rollback.yml` | `contents: read`, `deployments: write` |

### Contracts

Every input/secret/output is documented inline in each workflow's
`on.workflow_call` block — that block *is* the contract. Highlights:

- **`app-ci-checks.yml`** — required: `node-version` only. Jobs:
  `format-n-lint` (defaults: `pnpm run format:check`, `pnpm run lint`,
  codespell over `src` with shared skip globs; `codespell-blocking: false`
  makes codespell advisory), `pnpm-audit` (own status check; default command
  routes through pnpm@11 while the apps are on pnpm <11), `secrets-scan`
  (TruffleHog), `pinned-actions-check` (pinact). Every command and glob is an
  input, so apps override only where they diverge. No secrets.
- **`app-build-deploy-dev.yml`** — required: `app-name`, `node-version`,
  `cloudflare-account-id`; secret `cloudflare-api-token`. Defaults:
  `build-args: --mode testnet`, Lighthouse on PR previews enabled
  (`run-lighthouse: true`) with this library's `lighthouserc.json`;
  `build-env` takes multiline `KEY=VALUE` pairs for the build step.
  Output: `deployment-url`.
- **`app-build-deploy-release.yml`** — same core contract plus
  `bundle-name-prefix` (release zip name, defaults to `app-name`),
  `pool-cache-base-url`, `production-url`,
  `production-worker-name`, plus `demo-build-args` (default `--mode testnet`)
  and `demo-build-env`. **The demo leg has no opt-in input**: prereleases run
  a second, testnet-mode build and `wrangler deploy --env demo` it whenever
  the caller's `wrangler.toml` declares an `[env.demo]` section, taking the
  deployment URL from that section's custom-domain route. It uploads its own
  artifact (`<app-name>-demo-build-<sha>`) and release bundle
  (`<bundle-prefix>-demo-bundle<tag>.zip`). Secrets:
  `cloudflare-api-token`, `slack-webhook-url`. Outputs: `staging-url`,
  `demo-url`. **A tag must be `prereleased` before it can be
  `released`.** `prereleased` builds once and deploys to staging;
  `released` does **not** deploy — it posts a Slack notification with the
  gated promotion instructions (`gh workflow run promote-production.yml
  ...`). For a hotfix that promote would refuse, it gives the
  `rollback.yml` command instead (see [Hotfix releases](#hotfix-releases)).
  The notification links to the caller repo's `promote-production.yml` and
  `rollback.yml`, so name those callers exactly that.
  The demo leg is prerelease-only and never touches production.
  Release bundles are immutable: rebuilding a tag whose bundle already exists
  fails; cut a new prerelease, or delete the asset from the release page to
  rebuild the same tag.
- **`app-promote-production.yml`** — required: `app-name`,
  `production-worker-name`, `cloudflare-account-id`, `authorized-deployers`;
  secrets `cloudflare-api-token`, `slack-webhook-url`. Called from a
  `workflow_dispatch` caller with no inputs of its own. **No `tag` input** —
  it resolves GitHub's own "latest release" (excludes drafts and
  prereleases) and shifts production traffic to the Worker version staged
  for that tag (`versions deploy <id>@100%`). An arbitrary tag can't be
  promoted through this workflow; that's what the gated rollback path is
  for. Gated: the dispatching actor must be in `authorized-deployers` (pass
  `vars.AUTHORIZED_DEPLOYERS`; empty fails closed), the dispatch must run
  from `main` or the latest release tag, and the resolved tag's commit must
  be on `main` or be a hotfix whose changes are already merged back to
  `main` (squash merges and cherry-picks count; checked by content). A
  backport, whose fix `main` has only in another form, never passes and
  ships through `app-rollback.yml` instead (see
  [Hotfix releases](#hotfix-releases)). Failed
  attempts and successful promotions are
  announced to Slack. Mirrors centrifuge/backend's activate-production
  model; a process control, not a hard control (see the workflow header).
- **`app-rollback.yml`** — required: `tag`, `app-name`,
  `cloudflare-account-id`; secret `cloudflare-api-token` (optional
  `slack-webhook-url` for failed-attempt alerts). `environment: prod`
  (default) shifts traffic to the version tagged with `tag`;
  `environment: staging` re-uploads the release bundle behind the staging
  preview alias; `environment: demo` redeploys the demo release bundle to
  the standalone demo Worker. Gated by the same `authorized-deployers`
  allowlist as promotion — for every environment, demo included — declared optional for parse-compat, but empty **fails
  closed at runtime**; callers must pass `vars.AUTHORIZED_DEPLOYERS`.

## Hotfix releases

A hotfix is a release cut from the tag running in production instead of
from `main`, for a fix that can't wait for the next release from `main`.

1. Branch from the production tag, for example
   `git switch -c release/v1.4.1 v1.4.0 && git push -u origin release/v1.4.1`.
2. Open the fix as a PR into that branch and merge it there. For a fix that
   already exists on `main`, cherry-pick it (`git cherry-pick -x <sha>`) so
   the commit names its source.
3. Tag the branch head and publish the tag as a **prerelease**. As for any
   release, that builds the bundle and stages the version on staging (and
   demo). Check staging.
4. **Release** the tag (un-prerelease it). The Slack notification compares
   the tag with `main`, using the same check as promote, and gives one of
   two commands:
   - **Promote** (`promote-production.yml`) when `main` already has the
     hotfix line for line, for example a small change also squash-merged to
     `main` and untouched since.
   - **Rollback** (`rollback.yml -f tag=<tag> -f environment=prod`)
     otherwise. That is the path for a backport: `main` has the fix in
     another form (it shipped there first, or `main` has rewritten those
     lines since), which no line-for-line check can verify. If `main` does
     not have the fix at all, merge it into `main` first and promote. If
     production can't wait, ship it with rollback now and land it on `main`
     before the next release, or that release reverts it.
5. Rollback announces failed attempts to Slack but not a success, so post in
   the release thread once production is verified.

`rollback.yml`'s prod path is the same traffic shift as promote, to the
version staged for the tag, behind the same `AUTHORIZED_DEPLOYERS`
allowlist, dispatched from `main`. Promote has no override for backports on
purpose: it only succeeds when `main` provably has the release.

## Adding an environment

Derive the deployment target from config the app repo already owns rather
than adding a caller input for it: an input duplicates what `wrangler.toml`
already states, and forces every consumer into a workflow PR to adopt the
feature. `detect-demo` is the worked example — declaring `[env.demo]` is the
opt-in, and adopting it needs no caller-workflow edit.

Parse that config with `tomllib` in a `python3` step, not `grep`.
`actions/deploy-app` still greps for the prod Worker name; comments, key
order or quoting can change its answer. Don't add more of it.

Note the contract this implies: a Worker section added purely for local
`wrangler dev` becomes a real deploy target. Keep the pattern for deployment
targets, not for behavioral flags.

## Rules for consumers

- **GitHub Packages is opt-in from the app's `.npmrc`.** `setup-app` writes the
  auth line, and the install step gets `github.token`, only when the app's
  `.npmrc` routes a scope to `https://npm.pkg.github.com` (for example
  `@centrifuge:registry=https://npm.pkg.github.com`). Every installing job
  requests `packages: read`, so callers must grant it even if they never opt
  in. For a private package, also grant the app repo read access once in the
  package settings under "Manage Actions access", or the install gets a 403.
- **Concurrency groups live in the caller** (they need caller context like
  the PR number). Called workflows define none.
- **Artifacts are scoped to the workflow run.** `build-app` uploads
  `<app-name>-build-<sha>` and v4 artifact names are immutable per run —
  never trigger two builds for the same `app-name` in one run.
- **Don't nest reusable workflows here.** A reusable workflow that itself
  calls another reusable workflow (e.g. the OSV scanner) fails the whole graph
  at compile time (`startup_failure`). That's why the OSV scan lives as a
  top-level job in each app's `ci-checks.yml` caller, not inside
  `app-ci-checks.yml`. Compose via composite *actions* (as the build/deploy
  workflows do), not nested `workflow_call`s.
- **Pinning**: consumers reference a full commit SHA with a `# lib-pin`
  comment, never `@main`, so a library merge reaches a pipeline only when the
  consumer bumps its pins. Bump every `# lib-pin` that names a changed workflow
  or action, including direct composite refs such as `actions/linked-issue` and
  `actions/setup-app`. If your repo runs pinact, add an ignore for this library
  (see the apps' `.pinact.yaml`); everything *inside* this library is
  SHA-pinned and `lib-ci.yml` enforces that.
- **`AUTHORIZED_DEPLOYERS` repository variable** (required for promotion and
  rollback): comma-separated GitHub usernames, matched case-insensitively
  against the dispatching actor. Empty or unset **fails closed** — nobody can
  promote or roll back until it's populated. This gates non-admin write
  users; repo admins can edit variables, so it's a process control layered on
  top of (not a replacement for) branch protection, CODEOWNERS on
  `.github/workflows/**`, and restricted repo access. Name your callers
  `promote-production.yml` and `rollback.yml`: the release notification and
  the promote refusal give commands for both.

### Pinned pipeline-only tool versions (not caller-overridable, by design)

Some version knobs are internal to how this library executes jobs, not to the
apps' own toolchain — they're deliberately hardcoded literals, not
`workflow_call` inputs, so apps can't drift them. (GitHub Actions can't source
an input `default:` from an external file at runtime, so this table is the
single place to look before changing any of them — not a machine-read config.)

| Where | Value | Why |
|---|---|---|
| `app-ci-checks.yml` → `audit-command` default, embedded `pnpm@11.13.0` | exact stable release | pnpm <11 hits the retired classic audit endpoint (HTTP 410); pnpm 11 uses the working bulk-advisory endpoint. Pinned to an exact version (not `latest`) for reproducibility — bump deliberately, not automatically. |
| `app-ci-checks.yml` → `pnpm-audit` job, `setup-app` `node-version` | `'24'` | The `pnpm@11` audit tool needs Node ≥22.13 (`node:sqlite`), independent of the app's own `node-version`. |
| `actions/deploy-app/action.yml` → `wrangler-version` default | `'4.156.0'` | The wrangler CLI used for `versions upload`/`versions deploy`/`deploy`. No caller passes this input; every reusable workflow that deploys relies on this default. Keep it equal to the `wrangler` version in each caller's lockfile (apps-invest-v3, apps-management), so local dev, CI and production run one version; bump the apps and this value together. |
| `actions/deploy-app/action.yml` → `node-version` default | `'24'` | Runs wrangler itself, not the app's build (that already happened in `build-app`). **Must satisfy `wrangler-version`'s own Node minimum** — wrangler 4.x requires Node ≥22; this default was previously `'20'`, which broke every deploy once `wrangler-version` was bumped to `4.111.0`. Bump these two together. |
| `app-rollback.yml` / `app-promote-production.yml` → `env.WRANGLER_VERSION` | `'4.156.0'` | Same CLI, same reasoning, but these workflows call wrangler directly rather than through `deploy-app` — kept in sync with the value above manually, not mechanically linked. |
| `app-rollback.yml` / `app-promote-production.yml` → wrangler-install step, `setup-node` `node-version` | `'24'` | Same Node-minimum constraint as `deploy-app` above — must satisfy `env.WRANGLER_VERSION`'s minimum, not the app's own toolchain. |

This is distinct from **`actions/setup-app`'s pnpm version**, which has no
hardcoded default at all — it's resolved from each app's own `package.json`
`"packageManager"` field, because that pnpm *is* the one developers use
locally (`pnpm install`, `pnpm build`, …) and should stay under app control.

**On the pnpm audit endpoint pin specifically:** an earlier version of this
pin used `pnpm@11.0.0-rc.1` after testing suggested only that release worked.
Further testing disproved that: the classic-vs-bulk-endpoint code path is
byte-identical between that RC and later stable releases, and repeated,
interleaved calls against `11.0.0-rc.1`, `11.0.0`, and `11.13.0` all succeeded
consistently (confirmed against a lockfile with real known vulnerabilities, to
rule out a silent no-op). The original RC-only failures were transient
registry-side behavior, not a client version regression. Pin the exact stable
release; there's no reason to run a release candidate here.

## Making changes

Consumers track `@main`, so a merge here rolls out to every app's next
workflow run immediately:

1. Branch, edit, and open a PR here; `lib-ci.yml` (actionlint + pinact +
   yamllint) must pass.
2. For risky changes, point one app's caller at your branch
   (`...@your-branch`) in a draft PR to exercise the real pipeline, then
   revert the ref to `@main` before merging.
3. Behavior changes to deploy commands, artifact naming, or contracts must be
   coordinated with both app repos — grep their `.github/workflows/` callers
   first.
4. Tag notable states (`v1.0.0`, …) as human-readable restore points.

## Pinning

- Consumers reference this library by full commit SHA. To take a change, bump
  the SHA in the caller workflows (and the `# lib-pin` marker stays as is).

## Linked-issue check

`actions/linked-issue` fails a pull request that has no linked issue. A closing
keyword in the PR description (`Closes #123`) and an issue linked in the
Development sidebar both count. Dependabot PRs are exempt by default (see
[Exempt authors](#exempt-authors)). It is not tied to the app pipelines, so any
repo can use it. Add a workflow like this:

```yaml
name: Compliance
on:
  pull_request:
    types: [opened, reopened, edited, synchronize, ready_for_review]
concurrency:
  group: compliance-${{ github.event.pull_request.number }}
  cancel-in-progress: true
permissions:
  contents: read
  pull-requests: read
  issues: read # without it the linked issue is hidden and the check always fails
jobs:
  linked-issue:
    name: Linked issue
    runs-on: ubuntu-latest
    timeout-minutes: 2
    steps:
      - uses: centrifuge/github-actions-lib/actions/linked-issue@<full-commit-sha> # lib-pin
```

The check shows up as **Compliance / Linked issue**. Linking in the sidebar fires
no webhook, so re-run the check afterwards.

### Exempt authors

| Input | Default | Meaning |
|---|---|---|
| `exempt-authors` | `dependabot[bot]` | Comma-separated pull request author logins that pass without a linked issue, as they appear in the event payload (bots end in `[bot]`). |

Matching is exact and case-insensitive. A match exits 0 without querying
GitHub. Every exemption is the calling repo's decision, written in its
workflow; the action exempts only the logins in this input. Setting the input
replaces the default, so list `dependabot[bot]` again when it should stay exempt:

```yaml
      - uses: centrifuge/github-actions-lib/actions/linked-issue@<full-commit-sha> # lib-pin
        with:
          exempt-authors: 'dependabot[bot],api-gitops[bot]'
```

## AI review comment

`actions/ai-review` holds the part of the AI pull request review that is the
same in every repo: the JSON shape a review dimension answers in, and the script
that turns those answers into one comment. The review steps, their prompts and
the choice of dimensions stay in the calling repo.

- `ai-review/prepare` writes the output contract to `out/pr-review-output.md`.
  Each prompt ends with: read that file and write your review to
  `out/pr-review-<id>.json` in the shape it gives.
- `ai-review/render` reads the files and posts the comment: a verdict, counts
  per severity, one folded section per finding, worst first (effect, trigger,
  where, evidence, fix), "What could not be reviewed", and a footer with the
  commit, the run and the models. Two dimensions that flag overlapping lines of
  one file share a section. A rerun edits the comment, and a BLOCK verdict
  fails the job.

```yaml
permissions:
  contents: read
  pull-requests: write # the comment
jobs:
  review:
    runs-on: ubuntu-latest
    env:
      REVIEW_MODEL_TRANSACTIONS: sonnet
      REVIEW_MODEL_HYGIENE: haiku
    steps:
      - uses: actions/checkout@<sha>
      - uses: centrifuge/github-actions-lib/actions/ai-review/prepare@<full-commit-sha> # lib-pin
      # One review step per dimension, each writing out/pr-review-<id>.json.
      - uses: centrifuge/github-actions-lib/actions/ai-review/render@<full-commit-sha> # lib-pin
        with:
          marker: '<!-- my-repo-ai-review -->'
          dimensions: |
            transactions | Transactions | ${{ env.REVIEW_MODEL_TRANSACTIONS }}
            hygiene | Hygiene | ${{ env.REVIEW_MODEL_HYGIENE }}
```

| Input (`render`) | Default | Meaning |
|---|---|---|
| `dimensions` | required | One `id \| Label \| model` per line. `id` names the file, `Label` is shown, `model` is optional and shown in the footer. |
| `marker` | required | Hidden first line of the comment, `<!-- <repo>-ai-review -->`. A rerun finds its comment by it, so changing it leaves the old comment behind. |
| `out-dir` | `out` | Folder the dimensions write to; the same value goes to `prepare`. |
| `post` | `true` | `false` only renders `<out-dir>/pr-review.md`. |
| `fail-on-block` | `true` | Fail the job on a BLOCK verdict. |

Output: `verdict` (`PASS`, `CONCERN` or `BLOCK`), the worst of the stated
verdicts and the findings' severities.

Pin `prepare` and `render` to the same commit: the contract and the script that
reads it change together. A dimension that wrote no file, or a file that is not
the contract's JSON, is listed under "What could not be reviewed" and the other
dimensions still count. Every string a dimension writes is escaped as untrusted
text: HTML, link brackets, table pipes and `@` mentions render as text.
