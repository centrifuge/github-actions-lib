# CLAUDE.md

Guidance for Claude Code (claude.ai/code) working in this repository.

## What this repo is

`centrifuge/github-actions-lib` holds the **centralized, reusable CI/CD
pipeline** — reusable workflows (`.github/workflows/app-*.yml`) and composite
actions (`actions/*`) — consumed by the Centrifuge app repos
(`apps-invest`, `apps-management`) via thin caller workflows. A change merged
to `main` here reaches every consumer's **next pipeline run**, executing with
**that consumer's secrets and tokens** (Cloudflare API token, GitHub token,
Slack webhook).

This repository is **public** and sits on the **critical path that builds and
publishes production app code**. Treat every change as a supply-chain change.

## Security model — read before editing

- **`main` is the trust root.** Consumers pin a full commit SHA of this repo,
  so a merge here reaches a pipeline only when a consumer bumps its pin in a
  reviewed PR. Review a lib change as if it ships to both apps' pipelines.
  Protect `main` with branch protection, required reviews, required `lib-ci`
  status checks, and the `CODEOWNERS` review gate. Never weaken these to land a change faster.
- **No secrets in this repo, ever.** No tokens, webhooks, account IDs, or
  private hostnames in workflows, actions, comments, or fixtures. Secrets live
  only in the consumer repos and arrive at call time.
- **Explicit `secrets:` contracts only — never `secrets: inherit`.** Each
  reusable workflow declares exactly the secrets it needs. `inherit` would
  hand a public workflow the caller's entire secret store.
- **Consume `GITHUB_TOKEN` as `github.token`, never as a declared secret.**
  The caller job's `permissions:` block is the ceiling for the callee — keep
  every job least-privilege (`contents: read` unless it demonstrably needs
  more). Widening a job's permissions widens what a compromised step can do
  with the caller's token.
- **All third-party actions are SHA-pinned**, enforced by `lib-ci.yml`
  (pinact). First-party refs to this library are SHA-pinned too (the `# lib-pin`
  comment marks them); never reintroduce `@main`. Never introduce a tag- or branch-pinned
  third-party action; never disable the pin check.
- **Never nest reusable workflows.** A reusable workflow that `uses:` another
  reusable workflow fails the whole graph at parse time (`startup_failure`,
  no logs). Compose with composite *actions* instead (see `build-app` /
  `deploy-app`). The OSV scan lives as a top-level job in each app caller for
  this reason.
- **Workflow inputs are caller-trusted, not attacker-controlled** — the caller
  repos set them. Some are `eval`'d / interpolated into shell (e.g. the CI
  command inputs, `build-env`). That is safe only because callers are trusted;
  never wire a workflow input to a value a fork or PR author controls, and keep
  interpolated values quoted.
- **Composite action refs resolve at compile time against the action's own
  repo tree.** Inside this library, reference sibling composites cross-repo
  (`centrifuge/github-actions-lib/actions/<name>@<sha>`), not `./actions/...`.

## Deployment behavior — intentional decisions, do not silently revert

- **Production promotion is NOT automated on the release event.** On
  `released`, `app-build-deploy-release.yml` posts a Slack notification; the
  actual traffic shift happens through `app-promote-production.yml`, an
  allowlist-gated `workflow_dispatch` flow mirroring centrifuge/backend's
  activate-production model: the dispatching actor must appear in the caller
  repo's `AUTHORIZED_DEPLOYERS` variable (empty fails closed), the workflow
  must be dispatched from `main` **or from the tag that is currently GitHub's
  latest release** (workflow YAML on either of those two refs is trusted —
  dispatching from the tag being released is the natural first move during a
  release, and it's safe: the ref never selects what gets promoted, only
  whether the dispatching copy of the YAML is trusted), any other ref is
  refused, and failed attempts alert to Slack. GitHub environment required-reviewers
  is unavailable on private non-Enterprise repos and the Cloudflare token
  cannot be scoped to forbid deploys, so this GitHub-identity gate is the
  available control. It is a **process control, not a hard control**: token
  holders can still deploy out-of-band and repo admins can edit the
  allowlist. Do not re-add an automatic prod deploy, and do not weaken the
  fail-closed allowlist checks, without an explicit decision recorded in the
  PR.
- **`app-promote-production.yml` takes no `tag` input.** It resolves GitHub's
  latest release (excludes drafts and prereleases) and promotes that, so
  there is nowhere to type an arbitrary tag. Promoting a specific non-latest
  tag is `app-rollback.yml`'s job. Do not re-add a `tag` input here.
- **Hotfix releases promote once merged back to main.** A latest release whose
  commit is not on `main` (cut from an older tag) is promotable only when its
  delta from where it left `main` reverse-applies cleanly to `main`, i.e. the
  hotfix is already merged back. This is a content check because squash
  merges and cherry-picks never make the tag an ancestor of `main`. Do not
  return to an ancestry-only check (it refuses every squash-merged hotfix),
  and do not accept a hotfix that is not merged back.
- **Backport hotfixes ship through `app-rollback.yml`, by decision.** When
  `main` has a hotfix's fix only in another form (it shipped there first, or
  `main` has rewritten those lines), the content check can never pass. Promote
  stays strict and has no override input; its refusal and the `released`
  notification give the `rollback.yml ... -f environment=prod` command
  instead. The notification repeats promote's check only to pick that
  command; keep the two in sync, and keep the copy non-blocking.
- **`app-rollback.yml`'s prod path retains `versions deploy` on purpose** —
  it is the emergency traffic-shift path — but it is gated by the same
  `AUTHORIZED_DEPLOYERS` allowlist (fail-closed). Its `authorized-deployers`
  input is optional only for parse-compat with existing callers; empty
  refuses to roll back at runtime.
- **Release bundles are immutable.** `build-app` fails rather than overwrite an
  existing release asset; the deploy/rollback flows depend on that bundle not
  changing under a fixed tag.
- **The `demo` leg is a second, independent pipeline on the same prerelease**:
  its own testnet-mode build (`--mode testnet` — the chain, not the
  environment name), artifact and release bundle, and a direct
  `wrangler deploy --env demo` to a standalone Worker — no staging alias or
  version promotion, and it never touches the production Worker. Keep the
  artifact/bundle names suffixed or the two builds overwrite each other.
- **It activates from the caller's `wrangler.toml`, not an input.**
  `detect-demo` enables the leg when `[env.demo]` exists and takes the
  deployment URL from its `custom_domain` route. Do not re-add a
  `deploy-demo`/`demo-url` input; for future environments follow the same
  pattern (README, "Adding an environment") and parse with `tomllib`, never
  `grep`.
- **Environment vocabulary** (one name per tier, used for the pipeline input,
  the wrangler env and the GitHub environment): `preview` (PR build),
  `nightly` (tracks `main`), `demo` (release tag on testnet data), `staging`
  (release tag on mainnet, a version alias on the prod Worker), `prod`.
  `preview` and `nightly` share one Worker; `staging` and `prod` share
  another. Only two names differ from their wrangler env: `staging`→`prod`
  and `preview`→`nightly`.

## Layout

```
.github/workflows/
  lib-ci.yml                    # this repo's own CI: actionlint + pinact + yamllint + ai-review tests
  app-ci-checks.yml             # workflow_call: format/lint/audit/secrets-scan/pinact
  app-build-deploy-dev.yml      # workflow_call: PR preview + nightly (+ Lighthouse)
  app-build-deploy-release.yml  # workflow_call: prerelease→staging (+opt. demo), release→notify
  app-promote-production.yml    # workflow_call: allowlist-gated prod traffic shift
  app-rollback.yml              # workflow_call: gated prod traffic-shift / staging|demo re-upload
actions/
  setup-app/                    # pnpm (from packageManager) + node + cache
  build-app/                    # build + artifact upload + release bundle
  deploy-app/                   # wrangler env mapping + deploy
  linked-issue/                 # fails a PR with no linked issue
  ai-review/                    # AI review: output contract (prepare/), comment renderer (render/)
lighthouserc.json               # shared LHCI config (consumed by app-build-deploy-dev)
```

## Making changes

1. Branch, edit, open a PR. `lib-ci.yml` (actionlint + pinact + yamllint) must
   pass; `CODEOWNERS` review is required for sensitive paths.
2. Validate locally before pushing: `actionlint` (bundles shellcheck for `run:`
   steps) and yamllint (relaxed profile, line-length disabled — matches CI).
   Cross-check every consumer `with:`/`secrets:` key against the callee's
   `on.workflow_call` block.
3. For behavior changes to deploy commands, artifact naming, permissions, or
   secret contracts, grep both app repos' `.github/workflows/` callers and
   coordinate — a contract change breaks every caller's next run at once.
4. To exercise a risky change against a real app pipeline, point one app
   caller at your branch's commit SHA in a draft PR, then revert the ref to the
   reviewed pin before merging.
5. Tag notable states (`v1.0.0`, …) as human-readable restore points.
6. After the merge, bump the pins in both app repos (`apps-invest`,
   `apps-management`) in a reviewed PR each, or the change reaches no
   pipeline. Move every `# lib-pin` that names a workflow or action the merge
   changed, not only the pipeline callers: `compliance.yml` pins
   `actions/linked-issue`, and some jobs pin `actions/setup-app` directly. Check
   with `git grep '# lib-pin' -- .github` in each app. A contract change (a new
   required input or secret, a dropped permission) lands in the same app PR as
   the bump.

## AI review — the renderer reads model output

`actions/ai-review/render-review.mjs` turns JSON written by a model that read
the pull request into a comment posted with the caller's `pull-requests: write`
token. Every field of that JSON is untrusted: it goes through `inline`,
`summaryText` or `codeBlock`, never into the comment as written, and never into
shell. A new field gets a fixture with HTML, a pipe and an `@name` in it
(`render-review.test.mjs`, run by `lib-ci`). `review-output.md` and the script
are one contract: change them in the same PR.

## Conventions

- Keep comments to spec decisions and non-obvious constraints; don't narrate
  the obvious.
- Least-privilege permissions on every job.
- `persist-credentials: false` on checkouts that don't need the token in
  `.git/config`.
