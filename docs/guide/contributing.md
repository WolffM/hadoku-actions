# Contributing

This is a map of the repo and its checks. [`README.md`](../../README.md) has
each action's usage reference; [`features.md`](features.md) has what each one
does, its limits, and the incident that shaped it — read that before changing
one.

## The actions

| Action | What it does |
| --- | --- |
| [`report-job`](../../report-job/action.yml) | Posts a job's outcome to the execution log. |
| [`report-e2e`](../../report-e2e/action.yml) | Parses a Playwright, vitest or pytest report into per-test rows and posts them to the nightly e2e store. |
| [`setup-pnpm`](../../setup-pnpm/action.yml) | Installs Node and the pinned pnpm, and asserts a registry credential is present. |
| [`vault-fetch`](../../vault-fetch/action.yml) | Reads any vault secret at job time, for a caller that isn't `setup-pnpm`. |
| [`setup-python-venv`](../../setup-python-venv/action.yml) | Sets up Python, then builds an isolated throwaway venv. |
| [`repo-action`](../../repo-action/action.yml) | Fast-forwards a bot branch onto the default branch, or sends a release notification. |
| [`repo-action-cli`](../../repo-action-cli/action.yml) | Exposes `repo-action`'s own script as `$REPO_ACTION`, for a caller that must retry it from inside a loop. |
| [`git-push`](../../git-push/action.yml) | Pushes one refspec, retrying when the remote refuses it. |
| [`update-wolffm`](../../update-wolffm/action.yml) | Bumps every `@wolffm/*` dependency to latest and promotes the result through `repo-action`. |
| [`publish-npmjs`](../../publish-npmjs/action.yml) | Mirrors an already-built `@wolffm/*` package to npmjs as `@hadoku/*`: this half packs and leak-checks it, and [`publish-npmjs/publish`](../../publish-npmjs/publish/action.yml) is the second, GitHub-hosted half that runs the trusted-publishing handoff. |
| [`next-version`](../../next-version/action.yml) | Computes one patch above the newest published version. |
| [`publish-gate`](../../publish-gate/action.yml) | Skips a publish whose tarball is equivalent to the registry's newest. |
| [`deploy-decide`](../../deploy-decide/action.yml) | Says whether a run should deploy and which commit: the one CI passed, when something servable changed since the last deploy. [`deploy-decide/record`](../../deploy-decide/record/action.yml) records each deploy for the next run. |
| [`publish-range`](../../publish-range/action.yml) | The commit a publish ships and the commit to diff it from: the registry newest's `gitHead`. |
| [`wait-for-ci`](../../wait-for-ci/action.yml) | Waits until every named CI workflow has answered for a commit; go only when all passed. |
| [`wait-for-live`](../../wait-for-live/action.yml) | Polls a URL until it reports a given version. |
| [`prune-prereleases`](../../prune-prereleases/action.yml) | Deletes a repo's oldest prereleases past a keep count. |
| [`keep-evidence`](../../keep-evidence/action.yml) | Keeps a run's evidence in the repo's namespace of the fleet data store, an artifact only as the fallback. |

## Layout

```
<action>/action.yml          one composite action per top-level directory
report-job/job-cap.awk       the timeout-minutes of the job a report-job step
                              reports, read from its workflow file
report-e2e/parse.mjs         the report parser report-e2e's action.yml calls
publish-npmjs/prepare.mjs    the pack/rewrite/leak-gate publish-npmjs's action.yml calls
publish-npmjs/public-packages.json   the allow-list prepare.mjs checks against
publish-npmjs/publish/       the second, GitHub-hosted half of publish-npmjs
publish-npmjs/publish/publish.sh   the publish loop that half's action.yml calls
repo-action/call.sh          the HTTP call repo-action, repo-action-cli and
                              update-wolffm all share
git-push/push.sh             the push retry, shared by git-push's own action
                              and update-wolffm's bot-branch push
vault-fetch/fetch.sh         the vault read, shared by vault-fetch's own
                              action and setup-pnpm's vault path
report-tests/install-id.mjs  the machine's X-Hadoku-Install header, read by
                              report-tests and report-e2e's .mjs callers
next-version/next-version.mjs   the version arithmetic, with its own test file
publish-gate/compare.mjs        the tarball comparison, with its own test file
publish-gate/gate.mjs           the skip rules around it (reads next-version.mjs
                              and publish-npmjs/public-packages.json)
update-wolffm/keep-floors.mjs   which ranges a bump puts back, with its own test file
update-wolffm/lockfile.mjs      what a pnpm-lock.yaml resolves, read without a
                              YAML dependency; assert-latest.mjs (the
                              latest-version assert) and already-on.mjs (the
                              re-run check) both ask it
keep-evidence/stage.sh          gathers the paths into one tarball; report-e2e
                              runs it too
keep-evidence/keep.mjs          the PUT to the data store and the prune, with its
                              own test file (report-e2e runs it too)
deploy-decide/decide.mjs        the deploy decision, with its own test file
deploy-decide/record/           the record the next run's decision reads
publish-range/range.mjs         a publish's range, with its own test file
                              (reads next-version.mjs)
wait-for-ci/wait.mjs            the wait on CI's verdict, with its own test file
.github/workflows/selftest.yml  the one CI workflow: a job per action
.github/workflows/vibecheck.yml the nightly vibeCheck scan, on the fleet's
                              runners, started only by a dispatch
.github/selftest/            fixtures and stand-ins the self-test drives:
                              fake-broker.py, fake-e2e-store.py, fake-npm.sh,
                              fake-gate-npm.mjs, fake-range-npm.sh,
                              fake-ci-api.mjs,
                              and a *-cases.sh per action whose `run:` shell
                              is extracted and tested directly
```

One action is used as a plain step (`uses:`); the rest that depend on each
other call directly into the other action's own script instead:

```mermaid
flowchart LR
    UpdateWolffm["update-wolffm"] -->|uses:| SetupPnpm["setup-pnpm"]
    UpdateWolffm -->|promote| RepoActionScript["repo-action/call.sh"]
    UpdateWolffm -->|bot push| GitPushScript["git-push/push.sh"]
    GitPush["git-push"] --> GitPushScript
    RepoAction["repo-action"] --> RepoActionScript
    RepoActionCli["repo-action-cli"] -->|$REPO_ACTION| RepoActionScript
    SetupPnpm -->|vault-key| VaultFetchScript["vault-fetch/fetch.sh"]
    VaultFetch["vault-fetch"] --> VaultFetchScript
```

There is no root `package.json`. Every action is a composite action with a
plain `run:` shell or a `node`/`node -e` one-liner — deliberately no
dependency to install, since nothing here can assume a package manager ran
first.

## Why referenced, not vendored

A local `uses: ./.github/actions/...` is a path into the workspace, so every
caller must run `actions/checkout` first. tenhands' `deploy.yml` was a pure
dispatch job that needed no checkout, and it went red the day it gained that
step (2026-08-30) — the failure was in the very reporter that exists so a
silent failure cannot hide. Referenced instead, the runner fetches the action
before the job's first step: no checkout, one copy, and adding a repo to
coverage is the five lines in [`README.md`](../../README.md#use).

## Running the self-test locally

Several of the `*-cases.sh` scripts under `.github/selftest/` run outside a
runner — e.g. `bash .github/selftest/report-job-cases.sh` extracts
`report-job`'s own shell from `action.yml` and runs it against a stand-in
`curl` that records what it would have sent. That lets the guards — an
unset key warns, a colon-less `job-name` is refused, a `cancelled` outcome
at or past `timeout-minutes` is reported as `failed` — be asserted without
a real runner or a real key. The same script runs `report-job/job-cap.awk`
against `.github/selftest/report-job-workflows/`, which holds every way the
fleet writes a reporting job and each shape the reader must refuse. `next-version` additionally has its own unit test,
`node --test next-version/next-version.test.mjs`, covering the version
arithmetic directly. `publish-gate` has two:
`node --test publish-gate/compare.test.mjs publish-gate/gate.test.mjs`, the
comparison's allowed differences (and each real change that could hide behind
one) and every rule that makes the gate ship, run against a stand-in npm.
`update-wolffm` has `node --test update-wolffm/keep-floors.test.mjs` (the
floors a bump keeps and the lockfile reader) and `deploy-decide` has
`node --test deploy-decide/decide.test.mjs` (every way a deploy is decided,
against a table of API answers). `publish-range` has
`node --test publish-range/range.test.mjs` (every way a base is chosen or
distrusted, against real git histories) and `wait-for-ci` has
`node --test wait-for-ci/wait.test.mjs` (every answer GitHub can give), and
`keep-evidence` has `node --test keep-evidence/keep.test.mjs` (the PUT, its
retry and refusals, and the prune, against
`.github/selftest/fake-data-store.mjs`) and
`bash .github/selftest/keep-evidence-stage-cases.sh` (what gets gathered).

Most of the other coverage — the `uses:`-based jobs in
[`.github/workflows/selftest.yml`](../../.github/workflows/selftest.yml) —
needs a real GitHub Actions runner and is easiest to exercise by pushing a
branch and letting the workflow run; it fires on `pull_request`, on `push` to
`main`, and on `workflow_dispatch`.

## Tests and gates

`.github/workflows/selftest.yml` is the only gate: one
job per action, run on a GitHub-hosted runner (never self-hosted — a public
repo running pull-request code must not touch a persistent, shared runner).
Each job proves its guards by *firing* them and asserting the step actually
failed, rather than trusting that a guard exists — the review standard
stated throughout the repo: a guard nothing fires reads as coverage. A few
actions state a real gap outright rather than fake coverage for it:
`report-job` and `report-e2e` never POST to the real stores from the
self-test, because a public repo's hosted runner holds no real service key.
Faking that would be worse than a known gap, so the real callers exercise
that path instead. The `publish-npmjs` jobs run the real two-runner handoff with
`npm publish --dry-run`, so nothing is actually published. What a failed
publish is called, and which one is retried, is asserted separately by
running `publish.sh` against a stand-in `npm`
(`.github/selftest/publish-npmjs-publish-cases.sh`).

The one other workflow, `vibecheck.yml`, is not a gate: it is the nightly
vibeCheck scan the fleet runs on every repo, started by `repository_dispatch`
or by hand, never by a pull request, so no pull-request code reaches the
self-hosted runners it uses. Its findings arrive as issues.

A few jobs prove more than a single pass/fail. `report-job` passes its own
action a `cancelled` outcome with no `timeout-minutes` and a start back-dated
past the job's cap, so the action has to read `selftest.yml` itself with the
job's token to call it a timeout. GitHub's real kill is not in the self-test:
a job killed at its `timeout-minutes` ends the whole run `cancelled`, and the
release gate needs the run green. `setup-python-venv` runs
twice: once asserting the contract a caller depends on (the interpreter path,
`PATH`, and the pinned console script all resolve from the throwaway venv),
and once firing the isolation assert both ways — a module outside the venv
and one missing entirely — checking both are caught. `setup-pnpm`'s job
asserts the pins actually landed (`pnpm --version`, `node --version`, a
custom `pnpm-version`) and that an empty credential is refused, by firing it.
`update-wolffm`'s four harnesses run the action's own code directly rather
than a copy: commit-and-promote (a re-run after a landed bump, a real
conflict), the latest-version assert, `resolve-targets.mjs` against a
stand-in `npm` and a local tarball server, and the update step against a
stand-in `pnpm`. Its `update-wolffm-floors` job proves the one thing
`keep-floors.mjs` takes on trust against the real pnpm: a relock under the old
floor keeps the new resolution. `deploy-decide`'s job runs the action against
this repo's own runs and records a deploy, so the next run reads a real record
back. `publish-range`'s job runs the action on this checkout against a
stand-in npm whose newest version was published from `HEAD~1`, and
`wait-for-ci`'s runs it against a stand-in API that answers green and one that
answers red. `report-e2e`'s harness reads the stand-in store's own
`{"inserted": N}` response back rather than just trusting a `curl` exit code,
and reads the action's own parsed-rows file out of `$RUNNER_TEMP` to confirm
a rerun mapped to `outcome: flaky, attempts: 2`. `vault-fetch` and
`setup-pnpm`'s vault path run against a stand-in broker
(`.github/selftest/fake-broker.py`): a read, a passthrough with no
`vault-key`, a fallback on an unreachable broker, and a 403 failing even with
a fallback set.

None of these call the real store or broker — a public repo's hosted runner
holds no real service key — so `report-job`, `report-e2e` and the vault path
each state that gap outright rather than fake coverage for it; the real
callers across the fleet (`hadoku-contact-ui`, `hadoku-task`, and the first
caller to adopt `vault-key`) exercise it instead.

There is no separate lint or formatter command in this repo — no root
`package.json`, no `.eslintrc`/`.prettierrc`, and no `shellcheck`/`actionlint`
step in `selftest.yml`. The only gate on a change is the self-test above.

## Releasing

`v1` is a release tag, moved deliberately — never a branch alias, and never
by hand. A change lands on `main` once the self-test is green there, and then
moves through an automated release gate elsewhere in the account — the exact
command is in [`README.md`](../../README.md#versioning). That gate refuses a
commit that is not on `main` or whose self-test did not pass, then runs a
handful of real consumers' own build-and-publish path (`hadoku-aggregator`,
`hadoku-contact-ui`, `hadoku-craft`) against the candidate actions with every
pnpm store cold, and moves `v1` only if every one of them is still green. A
dry run of the gate (canaries alone, `v1` left alone) caught a real
regression this way: against the commit right before the fix (`50383ae`) it
was red on all three consumers with the exact 401 issue #5 describes; against
the fix (`64965a1`) it was green. A caller that cannot afford a fleet-wide
break can pin a commit SHA instead of `@v1`.

## Trivia

The self-test workflow (`.github/workflows/selftest.yml`) is the single most
revised file in the repo after `README.md` itself — 23 separate commits touch
it (`git log --oneline -- .github/workflows/selftest.yml | wc -l`, run
2026-11-16), nearly one for every behavioral change any action made.
