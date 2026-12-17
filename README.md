# hadoku-actions

**Guide:** [overview](docs/guide/index.md) · [features](docs/guide/features.md) · [contributing](docs/guide/contributing.md) · [history](docs/guide/history.md) · [trivia](docs/guide/trivia.md)

Composite GitHub Actions shared across the hadoku fleet. Public **because it has
to be**: hadoku_site owns these contracts but is private, and a public repo
cannot `uses:` an action from a user-owned private repo.

Nothing here holds a secret. Actions receive credentials as inputs from the
calling repo. What each one does, its limits, and the incident that shaped
it is in [features.md](docs/guide/features.md); this page is the usage
reference.

## Actions

| Action | What it does |
| --- | --- |
| [`report-job`](report-job/action.yml) | POSTs a job's outcome to the fleet execution log, so a red run says so itself instead of waiting for the daily digest. |
| [`report-e2e`](report-e2e/action.yml) | Parses a Playwright, vitest or pytest report into per-test rows with each failure's error, location and steps, enforces the skip rule, prints and annotates every failure, uploads its traces, and records the run (environment, class, commits since the last green run) in the fleet e2e store. |
| [`report-tests`](report-tests/action.yml) | Reads every test report a job wrote (Playwright, vitest, jest, pytest, node:test, any JUnit XML) into one per-test document, prints counts, slowest tests and failures, and posts it to the fleet test store. Advisory: never fails the job. |
| [`setup-pnpm`](setup-pnpm/action.yml) | Node + the pinned pnpm via corepack, and refuses to continue without the registry credential. |
| [`setup-python-venv`](setup-python-venv/action.yml) | setup-python on the fleet's toolcache, then a throwaway venv under `RUNNER_TEMP` — so CI stops installing into an interpreter the whole box shares. |
| [`setup-nextest`](setup-nextest/action.yml) | A pinned, sha256-checked prebuilt cargo-nextest on `PATH`, so a Rust test step writes JUnit for `report-tests`. |
| [`repo-action`](repo-action/action.yml) | Asks mgmt-api, with this repo's own service key, to promote a `bot/*` branch onto the default branch or to notify hadoku_site. What every child repo used `HADOKU_SITE_TOKEN` for. |
| [`update-wolffm`](update-wolffm/action.yml) | Bumps `@wolffm/*` to latest (the lockfile; a published package's `^` floor stays where it was), pushes `bot/update-wolffm` with the job's own token, and promotes it through mgmt-api. Replaces twenty drifted `update-wolffm.yml` bodies and their `HADOKU_SITE_TOKEN`. |
| [`git-push`](git-push/action.yml) | `git push` one refspec, retried when the remote refuses it: four tries, 5, 15 and 30 s apart. GitHub refuses a push now and then for reasons of its own (issue #10). |
| [`repo-action-cli`](repo-action-cli/action.yml) | Exports `$REPO_ACTION`, the path of `repo-action`'s script, for a step that must promote from inside its own retry loop. Exit 2 means the default branch moved. |
| [`publish-npmjs`](publish-npmjs/action.yml) | Republishes an already-built `@wolffm/*` package to npmjs as `@hadoku/*`, in the same job as its GitHub Packages publish, behind a leak gate. Only the names in `public-packages.json`. |
| [`next-version`](next-version/action.yml) | Sets `package.json`'s version, in the CI workspace only, to one patch above the newest on the registry. Nothing is committed back. |
| [`publish-gate`](publish-gate/action.yml) | Skips a publish whose tarball is equivalent to the registry's newest (only the version, the commit SHA, chunk hashes and devDependencies moved), so a bot dependency bump that changes nothing shipped stops setting off the update, deploy and fan-out after it. `report` mode by default. |
| [`deploy-decide`](deploy-decide/action.yml) | Says whether a run should deploy and which commit: only the one CI passed (`workflow_run.head_sha`), and only when something servable changed since the last deploy. [`deploy-decide/record`](deploy-decide/record/action.yml) records each deploy for the next run to compare against. |
| [`publish-range`](publish-range/action.yml) | For a publish that runs on CI's verdict: the commit to publish (the checkout's HEAD) and the commit to diff it from, which is the registry newest's `gitHead`, the last commit that actually shipped. |
| [`wait-for-ci`](wait-for-ci/action.yml) | For a job that runs on its own push but must act only on CI's verdict: waits until every named CI workflow has answered for the commit, and says go only when all passed. |
| [`wait-for-live`](wait-for-live/action.yml) | Polls a URL until a field of its JSON answer equals the value this run published, so a deploy job goes green only once the deploy is being served. |
| [`prune-prereleases`](prune-prereleases/action.yml) | Deletes this repo's oldest prereleases under a tag prefix, and their tags, keeping the newest N. |
| [`keep-evidence`](keep-evidence/action.yml) | Keeps a run's evidence (traces, videos, logs) in the repo's own namespace of the fleet data store instead of an Actions artifact, deletes it after `keep-days`, and falls back to a short artifact wherever the store cannot take it. |

## Use

```yaml
- name: Mark the start, so the reported duration is real
  run: echo "JOB_STARTED_AT=$(date -u +%s)" >> "$GITHUB_ENV"

# ... the actual work ...

- name: Report the outcome so a silent failure can't hide
  if: always()
  uses: WolffM/hadoku-actions/report-job@v1
  with:
    job-name: myrepo:build          # "worker:job" — the colon is required
    service-key: ${{ secrets.KEY_SERVICE_MYREPO }}
    started-at: ${{ env.JOB_STARTED_AT }}
```

A job killed at its `timeout-minutes` is reported as a failure with nothing
more to pass. GitHub calls that kill `cancelled`, the same as a run superseded
by a newer push, so on a cancel the action reads the job's limit from the
workflow file that defines it and reports the cancel only when it landed at
that limit. It needs `started-at` to date the cancel, and a job token that can
read the repo's `contents`. A step whose `outcome` is `needs.<job>.result` is
held to that job's limit, not its own.

Pass `timeout-minutes` yourself only when the job's limit is an expression,
which the file cannot answer for:

```yaml
jobs:
  ingest:
    timeout-minutes: ${{ inputs.canary != '' && 20 || 490 }}
    steps:
      # ...
      - if: always()
        uses: WolffM/hadoku-actions/report-job@v1
        with:
          job-name: myrepo:ingest
          service-key: ${{ secrets.KEY_SERVICE_MYREPO }}
          started-at: ${{ env.JOB_STARTED_AT }}
          timeout-minutes: ${{ inputs.canary != '' && 20 || 490 }}
```

A job that does several named units of work in one go posts a row for each,
with its own duration, through `extra-jobs`:

```yaml
- if: always()
  uses: WolffM/hadoku-actions/report-job@v1
  with:
    job-name: myrepo:deploy
    service-key: ${{ secrets.KEY_SERVICE_MYREPO }}
    started-at: ${{ env.JOB_STARTED_AT }}
    # [{"name": "myrepo:deploy-a", "outcome": "success", "duration-ms": 12000},
    #  {"name": "myrepo:deploy-b", "outcome": "failure", "error": "migrations refused"}]
    extra-jobs: ${{ steps.deploy.outputs.report }}
```

Each entry carries the duration the caller MEASURED, never a start time: the
entries are all posted after the last unit finished, so a start time would
measure until the end of the job. A start time on an entry is refused. An
entry with no `outcome` is a unit the job never reached and is not reported.
A malformed one fails the step.

## `report-tests`

```yaml
- name: Test
  run: |
    pnpm vitest run --reporter=default --reporter=json --outputFile.json=vitest.json
    node --test --test-reporter=spec --test-reporter-destination=stdout \
      --test-reporter=junit --test-reporter-destination=node-test.xml

- name: Report the tests
  if: always()
  uses: WolffM/hadoku-actions/report-tests@v1
  with:
    suite: unit
    kind: unit                  # or e2e
    key: ${{ secrets.KEY_SERVICE_MYAPP }}   # unset: written and printed, not posted
    reports: |
      vitest vitest.json
      node-test node-test.xml
```

Runners: `playwright` (`--reporter=json`), `vitest` and `jest` (their JSON
reporters), `pytest` (`--junitxml`), `node-test` (`--test-reporter=junit`) and
`junit` (any other JUnit XML: cargo-nextest's `[profile.ci.junit]`). Keep the
runner's console reporter beside the file one, so the log still reads.
A path may be a glob (`vitest packages/*/reports/vitest.json`): every match
is read, and a pattern that matches nothing warns as a missing report.
`relay: 'true'` (with no `key`) uploads the document as the artifact
`report-tests-<suite>` for the hub to post, for a repo on GitHub-hosted
runners that cannot reach the store and must not hold a key.

`gate: 'true'` makes the step the job's verdict on its test steps, with
burn-in: a new or flaky test's failure on main does not fail the job once the
store clears the run (hadoku_site#720). The test steps continue on error and
are named with their reports:

```yaml
- name: Test
  id: unit
  continue-on-error: true
  run: pnpm vitest run --reporter=default --reporter=json --outputFile.json=vitest.json

- name: Report the tests
  if: always()
  uses: WolffM/hadoku-actions/report-tests@v1
  with:
    suite: unit
    key: ${{ secrets.KEY_SERVICE_MYAPP }}
    reports: vitest vitest.json
    gate: 'true'
    outcomes: ${{ steps.unit.outcome }} vitest.json
```

Gate only steps that run tests and nothing else: a failed step is cleared
only by failed tests in its own reports, and anything else (a missing report,
an error outside a test, no answer from the store) fails the job.

## `report-e2e`

```yaml
- name: Run the suite
  run: pnpm test:e2e --reporter=json --outputFile=e2e-report.json

- name: Report the results so a silent skip can't hide
  if: always()
  uses: WolffM/hadoku-actions/report-e2e@v1
  with:
    report: e2e-report.json
    runner: vitest              # or 'playwright'
    app: myapp
    key: ${{ secrets.KEY_SERVICE_MYAPP }}
    nightly-run-id: ${{ inputs.nightly_run_id }}
```

`pytest` reads a `--junitxml` report instead of JSON:

```yaml
- name: Run the suite
  run: python -m pytest --reruns 2 --junitxml=e2e-report.xml

- name: Report the results so a silent skip can't hide
  if: always()
  uses: WolffM/hadoku-actions/report-e2e@v1
  with:
    report: e2e-report.xml
    runner: pytest
    app: myapp
    key: ${{ secrets.KEY_SERVICE_MYAPP }}
    nightly-run-id: ${{ inputs.nightly_run_id }}
```

A workspace's `e2e.json` may declare `e2eSkipAllow`, an object map of
**`{"<test title>": "<one-line reason>"}`** — the only shape accepted; a
title with no entry, or an entry whose value is not a non-empty string,
fails the skip rule. See [features.md#report-e2e](docs/guide/features.md#report-e2e)
for why that's the only shape it takes.

Every run also leaves its evidence, with nothing to configure:

- **In the log**: an annotation on each failure's file and line, and a
  collapsed group per failed or flaky test with its whole error, its step
  timings and where its trace is. A suite whose reporter prints nothing (vitest
  with only `--reporter=json`) still shows why it failed.
- **As an artifact** (`e2e-evidence-<app>-<attempt>`, `retention-days`, default
  14) on any run that is not green: each failing test's output directory
  (trace, screenshot, video, error-context), the report, and the `artifacts`
  paths (default `e2e-logs/`). With `evidence-namespace` (and `data-url`) it
  goes to the fleet data store instead, through
  [`keep-evidence`](#keep-evidence), kept `retention-days` there; the
  artifact is then only the 3-day fallback.
- **In the store**: each row's `error`, `error_location`, `failure_class`
  (`infra | app`, [`classify.mjs`](report-e2e/classify.mjs)) and `steps`, and
  one run record (`POST …/e2e/runs`): the claw, the tool and Node versions, the
  report's status, the run's class (`green | flaky | app | infra | harness`),
  the artifact link, and the commits and package version changes since the
  app's last green run on the branch, read with `github-token` (default the
  job's own; `contents: read` is enough).

A run whose report is missing or unreadable, or whose suite failed outside any
test (a crashed `globalSetup`, a `beforeAll` that threw), is posted as a
`harness` run with the reason, not dropped. Playwright failures with no trace
attached are counted (`evidence_missing`) and warned on; the
`@wolffm/e2e-harness` Playwright preset keeps them.

`gh-run-id` and `repo` default to the calling run's own id and `owner/name`;
override them only for a caller that posts on behalf of another run.
`nightly-run-id` correlates this run with `nightly-e2e.yml`'s dispatch —
leave it unset for a standalone `workflow_dispatch` of your own `e2e.yml`.

## `setup-pnpm`

```yaml
- uses: actions/checkout@v6

- uses: WolffM/hadoku-actions/setup-pnpm@v1
  id: pnpm
  with:
    npm-token: ${{ secrets.HADOKU_NPM_READ_TOKEN }}
    vault-key: ${{ secrets.KEY_SERVICE_<REPO> }}

- name: Install
  env:
    NODE_AUTH_TOKEN: ${{ steps.pnpm.outputs.npm-token }}
  run: pnpm install --frozen-lockfile
```

`pnpm-version` (`11.5.0`), `registry-url` and `scope` default to the fleet's
values. `node-version`, when not passed, is the checkout's `.nvmrc`, and `24`
without one; a passed `node-version` always wins. Keep `pnpm-version` equal to the repo's
`package.json` `packageManager` — corepack is pinned by that field locally,
and a workflow disagreeing with it is drift nothing reports. The pnpm store
is pinned for the rest of the job at `store-dir` (default
`<tool cache>/pnpm-store`); pnpm 11 reads `pnpm_config_*`, not `npm_config_*`.

Do not add `cache: pnpm` to a caller: it makes `setup-node` shell out to
pnpm to find the store, and corepack has to run *after* `setup-node`, so the
two orderings are mutually exclusive.

## `setup-python-venv`

```yaml
- uses: actions/checkout@v6

- uses: WolffM/hadoku-actions/setup-python-venv@v1
  with:
    assert-imports: ruff mypy pytest my_package

- name: Ruff
  run: python -m ruff check .

- name: Tests
  run: python -m pytest -q
```

`python-version` (`3.11`), `cache` (off) and `install` (`.[dev]`) default to
the fleet's values. The action prepends the venv to `PATH`, so a later bare
`python` is the venv's; prefer the `python` output
(`${{ steps.<id>.outputs.python }}`) where you want it explicit.

## `setup-nextest`

```yaml
- uses: WolffM/hadoku-actions/setup-nextest@v1

- name: Test
  id: test
  run: cargo nextest run --workspace --profile ci

- name: Report the tests
  if: always() && steps.test.outcome != 'skipped'
  uses: WolffM/hadoku-actions/report-tests@v1
  with:
    suite: <stable name>
    reports: junit target/nextest/ci/junit.xml
    key: ${{ secrets.KEY_SERVICE_<REPO> }}
```

with `.config/nextest.toml` beside `Cargo.toml`:

```toml
[profile.ci]
fail-fast = false

[profile.ci.junit]
path = "junit.xml"
```

No inputs: the version and its sha256 per architecture are pinned in the
action, one place for the fleet. nextest runs no doctests; keep
`cargo test --doc` where a crate has them.

## `vault-fetch`

```yaml
- uses: WolffM/hadoku-actions/vault-fetch@v1
  with:
    keys: SOME_SECRET, OTHER_SECRET
  env:
    HADOKU_VAULT_KEY: ${{ secrets.KEY_SERVICE_<REPO> }}
    VAULT_FALLBACK_SOME_SECRET: ${{ secrets.SOME_SECRET }}   # optional
```

## `repo-action`

```yaml
permissions:
  contents: write   # GITHUB_TOKEN pushes bot/update-wolffm; it cannot touch protected main
steps:
  # ... commit the change, then:
  - uses: WolffM/hadoku-actions/git-push@v1
    with:
      refspec: HEAD:refs/heads/bot/update-wolffm
      force: 'true'
  - uses: WolffM/hadoku-actions/repo-action@v1
    with:
      verb: promote
      body: '{"branch":"bot/update-wolffm"}'
      service-key: ${{ secrets.KEY_SERVICE_<REPO> }}
```

## `git-push`

```yaml
- uses: WolffM/hadoku-actions/git-push@v1
  with:
    refspec: refs/tags/release/${{ steps.gate.outputs.version }}  # or HEAD:refs/heads/main
    force: 'false'            # 'true' force-pushes
    # remote: origin
    # working-directory: .
```

Only a push that is safe to repeat belongs here: a ref set to a known commit,
a force-push, a tag. A refusal no retry can change (a protected ref, a
non-fast-forward) fails the same way, about 50 s later. From inside a shell,
`bash <checkout of hadoku-actions>/git-push/push.sh <git push arguments>` is
the same retry; `update-wolffm` calls it that way.

## `publish-npmjs`

It takes two halves, because npmjs publishes through trusted publishing
(OIDC) and that refuses self-hosted runners:

```yaml
jobs:
  publish:                       # the existing job, on our runner
    steps:
      # ... build, publish to GitHub Packages, notify ...
      - uses: WolffM/hadoku-actions/publish-npmjs@v1
        with:
          package-dir: packages/rooms-protocol

  npmjs:
    needs: publish
    runs-on: ubuntu-latest       # trusted publishing needs a GitHub-hosted runner
    permissions:
      id-token: write
      actions: read
    outputs:
      started-at: ${{ steps.start.outputs.at }}
    steps:
      - id: start
        run: echo "at=$(date -u +%s)" >> "$GITHUB_OUTPUT"
      - uses: WolffM/hadoku-actions/publish-npmjs/publish@v1

  npmjs-report:                  # a hosted runner cannot reach hadoku.me; ours reports for it
    needs: npmjs
    if: always()
    runs-on: ${{ fromJSON(vars.CI_RUNNER) }}
    steps:
      - run: echo "JOB_STARTED_AT=${{ needs.npmjs.outputs.started-at }}" >> "$GITHUB_ENV"
      - if: always()
        uses: WolffM/hadoku-actions/report-job@v1
        with:
          job-name: <repo>:publish-npmjs
          outcome: ${{ needs.npmjs.result }}
          service-key: ${{ secrets.KEY_SERVICE_<APP> }}
          started-at: ${{ env.JOB_STARTED_AT }}
```

A pack the leak gate refuses fails the step. To make it advisory (a dry run
before a first publish), write `continue-on-error` from `vars`, `matrix` or
`env`, never `steps.*`. On a `uses:` step the runner reads `steps` as empty
there, so `${{ steps.x.outputs.live != 'true' }}` is always true and a refused
live publish goes green (issue #12):

```yaml
      - uses: WolffM/hadoku-actions/publish-npmjs@v1
        continue-on-error: ${{ vars.NPMJS_ROOMS_CLIENT != 'live' }}
        with:
          package-dir: packages/rooms-client
          dry-run: ${{ vars.NPMJS_ROOMS_CLIENT != 'live' }}
```

Each package must name that repo and workflow file as its trusted
publisher, once:
`npm trust github @hadoku/<name> --repo WolffM/<repo> --file <workflow>.yml --allow-publish`.

## `next-version`

```yaml
- uses: WolffM/hadoku-actions/next-version@v1
  id: version
  env:
    NODE_AUTH_TOKEN: ${{ env.HADOKU_NPM_READ_TOKEN }}   # read access is enough
- if: steps.version.outputs.published != 'true'
  run: npm publish --no-git-checks
  env:
    NODE_AUTH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
```

Needs `setup-node` with the package's `registry-url` and `scope` first.

## `publish-gate`

```yaml
- uses: WolffM/hadoku-actions/next-version@v1
  id: version
# ... the build ...
- uses: WolffM/hadoku-actions/publish-gate@v1
  id: gate
  with:
    mode: report          # enforce, once the shadow period is clean
  env:
    NODE_AUTH_TOKEN: ${{ env.HADOKU_NPM_READ_TOKEN }}   # read access is enough
- if: steps.version.outputs.published != 'true' && steps.gate.outputs.ships == 'true'
  run: pnpm publish --no-git-checks
  env:
    NODE_AUTH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
```

Gate the publish and the npmjs leg on `ships`, nothing else: after a skip
`package.json` holds the newest version, so the registry check and the
`packages_updated` dispatch run as they do on a re-run. A lockstep group is
one step with every member in `package-dirs`. `packer: npm` for a repo that
publishes with `npm publish`.

## `deploy-decide`

```yaml
on:
  workflow_run:
    workflows: [CI]
    types: [completed]
    branches: [main]
  workflow_dispatch:

# A red CI's run must not take the pending slot from a green one.
concurrency:
  group: ${{ (github.event_name == 'workflow_dispatch' || github.event.workflow_run.conclusion == 'success') && 'deploy-myservice' || format('deploy-myservice-skip-{0}', github.run_id) }}
  cancel-in-progress: false

jobs:
  dispatch-redeploy:
    if: github.event_name == 'workflow_dispatch' || github.event.workflow_run.conclusion == 'success'
    permissions:
      actions: read     # this workflow's own runs and artifacts
      contents: read    # the compare API
    steps:
      - id: decide
        uses: WolffM/hadoku-actions/deploy-decide@v1
        # with:
        #   ignore: |          # never served; the default is these four
        #     docs/**
        #     **/*.md
        #     .claude/**
        #     .github/**
        #   paths: |           # only these can deploy; default, every path
        #     server/**
      - if: steps.decide.outputs.deploy == 'true'
        uses: WolffM/hadoku-actions/repo-action@v1
        with:
          verb: notify
          body: '{"event_type":"redeploy_service","client_payload":{"service":"myservice","sha":"${{ steps.decide.outputs.sha }}"}}'
          service-key: ${{ secrets.KEY_SERVICE_MYREPO }}
      - if: steps.decide.outputs.deploy == 'true'
        uses: WolffM/hadoku-actions/deploy-decide/record@v1
        with:
          sha: ${{ steps.decide.outputs.sha }}
```

Send `outputs.sha`, never `github.sha`: under `workflow_run` that is the
branch head when the run was created, not the commit CI passed. Run `record`
only after the deploy request succeeded; it is what the next run compares
against. A `workflow_dispatch` deploys with no gate. The fleet standard this
implements is hadoku_site `docs/operations/CI_STANDARD.md`.

## `publish-range` and `wait-for-ci`

A publish runs on CI's verdict, as a deploy does: on `workflow_run` of CI.

```yaml
on:
  workflow_run:
    workflows: [CI]
    types: [completed]
    branches: [main]
  workflow_dispatch:

concurrency:
  group: ${{ (github.event_name == 'workflow_dispatch' || github.event.workflow_run.conclusion == 'success') && 'publish-myrepo' || format('publish-myrepo-skip-{0}', github.run_id) }}
  cancel-in-progress: false

jobs:
  publish:
    if: >-
      github.event_name == 'workflow_dispatch' ||
      (github.event.workflow_run.conclusion == 'success' &&
       github.event.workflow_run.event == 'push' &&
       github.event.workflow_run.head_repository.full_name == github.repository)
    steps:
      - uses: actions/checkout@v6
        with:
          ref: ${{ github.event.workflow_run.head_sha || github.sha }}
          fetch-depth: 0
      # ... setup-pnpm, install ...
      - id: range
        uses: WolffM/hadoku-actions/publish-range@v1
        with:
          package-dirs: |
            .
            worker
        env:
          NODE_AUTH_TOKEN: ${{ secrets.HADOKU_NPM_READ_TOKEN }}
      # change checks diff `steps.range.outputs.base`..HEAD, and let every
      # package through when `publish_all` is 'true'; then next-version,
      # publish-gate, the publish. Tell hadoku_site `steps.range.outputs.sha`.
```

A workflow that cannot be a `workflow_run` (its CI runs elsewhere, or it is
one of many path-filtered publishes in a busy repo) keeps its push trigger,
and its publish job `needs:` a job that waits:

```yaml
jobs:
  ci:
    permissions:
      actions: read
    outputs:
      go: ${{ steps.wait.outputs.go }}
    steps:
      - id: wait
        uses: WolffM/hadoku-actions/wait-for-ci@v1
        with:
          workflows: |
            test.yml
            typecheck.yml
          timeout-minutes: '30'
  publish:
    needs: ci
    if: needs.ci.outputs.go == 'true'
```

next-version and publish-gate take the commit from the checkout, so both read
the commit CI passed under either trigger.

## `wait-for-live` and `prune-prereleases`

For a repo that ships a build per `main` commit to a pre-production
environment and promotes by release: publish, ask for the deploy, then wait
until the deployed thing itself says it is the new build.

```yaml
- name: Ask hadoku_site to publish this build
  uses: WolffM/hadoku-actions/repo-action@v1
  with:
    verb: notify
    body: '{"event_type":"game_bundle_updated","client_payload":{"env":"ppe","tag":"${{ steps.tag.outputs.tag }}"}}'
    service-key: ${{ secrets.KEY_SERVICE_MYREPO }}

- name: Wait until it is being served
  uses: WolffM/hadoku-actions/wait-for-live@v1
  with:
    url: https://hadoku.me/games/myrepo-ppe/version.json
    expect: ${{ steps.tag.outputs.tag }}
    service-key: ${{ secrets.KEY_SERVICE_MYREPO }}

# ... smoke tests, now against the new build ...

- name: Keep the last ten PPE builds
  uses: WolffM/hadoku-actions/prune-prereleases@v1   # job needs contents: write
```

## `keep-evidence`

For anything a person or an agent reads after the run: test results,
traces, videos, logs. A file handed to a later job of the same run stays an
`actions/upload-artifact` with `retention-days: 1`.

```yaml
- name: Keep the evidence
  if: failure()
  uses: WolffM/hadoku-actions/keep-evidence@v1
  with:
    name: e2e-evidence-${{ github.run_attempt }}
    path: |
      e2e/test-results/**
      ${{ runner.temp }}/e2e-report.json
    key: ${{ secrets.KEY_SERVICE_MYAPP }}
    namespace: myapp                       # the namespace that key is bound to
    data-url: http://<data host>:9002      # HADOKU_DATA_URL; tailnet only
```

It lands at `ci/<UTC date>/<repo>/<run id>-<attempt>/<name>.tar.gz` in that
namespace, printed in the job summary with the `curl` that fetches it, and
as the `location` output (`dataplatform://<namespace>/<path>`). Each keep
then deletes the namespace's `ci/<date>/` days older than `keep-days`
(default 14). A missing key or URL, a runner off the tailnet, a key the
store refuses (a first call files its binding request in Command Station)
or the store being down keeps an artifact instead, for
`fallback-retention-days` (default 3); `kept` says which happened.
`report-e2e` does the same with `evidence-namespace` and `data-url`.

## Versioning

**`v1` is a release tag, moved deliberately through an automated release
gate — never a branch alias, never by hand.**

```sh
gh workflow run actions-release.yml --repo WolffM/hadoku_site -f sha=<full sha>
```

`-f move_tag=false` runs the gate's real-consumer canaries alone, without
moving `v1`. See [contributing.md#releasing](docs/guide/contributing.md#releasing)
for what the gate checks. Callers that cannot afford a fleet-wide break
should pin a commit SHA instead of `@v1`.
