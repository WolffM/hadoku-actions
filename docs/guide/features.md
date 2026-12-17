# Features

Every action below is referenced with `uses: WolffM/hadoku-actions/<path>@v1`
from any workflow in any repo — public or private, on this account or anyone
else's. None of them hold a secret; a caller always passes its own credential
in as an input or an env var.

The credential itself must exist as a repo secret before a workflow can
reference it: seed it with `POST /mgmt/api/keys/seed-github-secret {name}`
(mgmt-api), or let the daily `keys:github-secret-seed` cron pick it up once a
workflow on the default branch references it. An unset secret reads as an
empty string, not an error, so most actions here warn and skip rather than
fail the caller's build — check the run log the first time.

Every action that sends a key to hadoku.me (report-job, report-e2e,
report-tests, vault-fetch, setup-pnpm's vault path, repo-action,
wait-for-live) also sends the runner machine's installation id as
`X-Hadoku-Install`, read from `$XDG_CONFIG_HOME/hadoku/install-id` (default
`~/.config`), when that file holds one. The edge pages the operator when a key
is used from a network it has not seen for that identity unless the request
carries an id it knows, and hokon's VPN exit moves. dev-vault writes the file;
nothing here creates it, so a hosted runner sends none. The id is never printed.
`.github/selftest/install-id-cases.sh` runs every caller against a stand-in
that records the headers.

A hosted runner has no id, so the edge knows it only by its network, and it
leaves from a new Azure /24 every job. The three reporters (report-job,
report-tests, report-e2e) therefore send no key to hadoku.me from a
GitHub-hosted runner (`RUNNER_ENVIRONMENT=github-hosted`): one repo's SDK
publish ran its reporters there with the repo's key, and each publish read as
that key used from a new network and paged the auth channel. report-job and report-tests warn and post nothing;
report-e2e records it as a post failure, as it does an unset key. A hosted
job reports through `relay: 'true'` (report-tests) or from a self-hosted job
that `needs` it, with `outcome: ${{ needs.<job>.result }}` (report-job).

## report-job

[`report-job/action.yml`](../../report-job/action.yml) POSTs one job's outcome
(`succeeded` / `failed`) to the fleet's execution log, so a red run is visible
the moment it happens instead of waiting on a digest. It needs a `job-name`
shaped `worker:job` (the colon is required — it is how the log groups rows by
worker), a `service-key`, and, to measure a duration, a `started-at` epoch
timestamp stamped by the caller's own first step.

It never fails the job it is reporting on: a missing `service-key` only
warns, and the POST itself is bounded (`--max-time 30`) so a hung store
cannot hold a caller's job hostage. It did exactly that for 38 minutes
before the bound was added (`065ad77`, issue #4). A `cancelled` outcome is
treated as normal (concurrency superseding a run) and is not reported,
unless it landed at the job's `timeout-minutes`: GitHub reports a timeout
kill as `cancelled` too, and that *is* a real failure, reported as `failed`
(issue #2). `if: always()` at the
call site is required: without it, a recovery after a red run is never
reported and the alert state stays stuck broken.

The limit is the job's own, and the action finds it. It began as an input the
caller had to repeat, and two months later 59 of the fleet's 239 call sites
still passed none, so each of them dropped every timeout (issue #14). Now a
cancel with no `timeout-minutes` input makes the action read the workflow
file that defines the job: `job.workflow_ref`, at the commit the run is on,
with the job's own token. It takes the `timeout-minutes` of the job it
reports, which is its own, or the needed job's when its `outcome` is
`needs.<job>.result`. [`job-cap.awk`](../../report-job/job-cap.awk) does the
reading by indentation, since the action runs before any setup step and can
assume no YAML parser. It refuses flow style, a limit written as an
expression, and a job with no report-job step. The cancel then stays
unreported with the reason in the log, because a wrong limit would turn a
superseded run into a failure that pages. Only a cancel asks: a green or red
run makes no request, and a caller that passes the input is not looked up.
What the action concluded is on its `status` and `timed-out` outputs, which
is how the self-test reads a verdict from a runner that posts nothing.

A job that does several *named* units of work in one go reports them all in
one call, through `extra-jobs`: a JSON array of
`{name, outcome, duration-ms, error}` objects, each posted as its own row.
An entry carries the duration the caller measured, never a start time — the
entries are all posted after the last unit finished, so a start time would
measure until the end of the job rather than the unit, which is how the first
caller's seventeen rows came out counting down from 188s to 18s over ~12s of
work each. A start time on an entry is now refused. The names matter because monitoring-api hangs the alert
streak and the recovery notice on the job name, so collapsing six worker
deploys into one row would make a persistently broken worker look like a
flaky sibling. A `uses:` step cannot be looped over a list the job computed,
so the names arrive as data instead.

The first caller is a Cloudflare-worker deploy that ran one GitHub job per
changed worker purely to get one row per worker, and paid a queue wait, a
checkout and an install for each — a p90 of eleven minutes end to end. A
malformed entry is refused rather than skipped; an entry with no `outcome` is
a unit the job never reached and stays unreported, as does every entry when
the job itself was superseded or has no key.

**Limits**: `report-job` is one row per CI job — or per `extra-jobs` entry —
never per test; see `report-e2e` for that. A timeout is told from a supersede
only with a `started-at`, and only when the job's token can read the repo's
`contents`; a limit written as an expression has to be passed as
`timeout-minutes`. It only ever warns on a reporting
failure; it deliberately never fails a caller's build over the execution log
being unavailable.

## report-e2e

[`report-e2e/action.yml`](../../report-e2e/action.yml) turns a Playwright,
vitest or pytest report into one row per test — `{spec, test_name, outcome,
attempts, duration_ms}`, `outcome` one of `passed | failed | flaky | skipped`
— and POSTs the rows, chunked at 2,000 per request, to the nightly e2e store.
`runner` must be `playwright`, `vitest` or `pytest`; anything else fails
loudly. Playwright and vitest read a JSON reporter file; pytest reads a plain
`--junitxml` file through a small hand-written tokenizer
([`report-tests/parsers.mjs`](../../report-tests/parsers.mjs), shared with
report-tests), because this is a composite action with no `package.json` to
install an XML library into.

A retried pytest test (`pytest-rerunfailures`) has no dedicated "rerun" tag in
JUnit XML — a retried attempt lands as an *empty* `<testcase>` under the same
name as the one that follows it. The parser groups consecutive same-named
`<testcase>` elements and reads the outcome off the last one: group size 1 is
a normal result, a group ending in failure is still `failed`, and a group
ending clean after more than one entry is `flaky`. That mapping was checked
empirically against a real `pytest --reruns 2 --junitxml=...` run, not read
out of pytest-rerunfailures' own docs — the fixture it produced is committed
at [`report-e2e/fixtures/pytest-report.xml`](../../report-e2e/fixtures/pytest-report.xml).

The skip rule: a workspace's `e2e.json` may declare `e2eSkipAllow`; its one
accepted shape is in [`README.md`](../../README.md#report-e2e). An older
convention used a bare array of titles instead, and a map read against that
old code silently became an empty allow-list. That would have failed every
one of a real 80-entry allow-list with no indication why (`9771b81`). Today a
present `e2eSkipAllow` of any other shape fails loudly instead, naming the
bad key.

**Every run leaves its evidence** (2026-11-23). Reading a month of red
nightlies took 140 MB of downloaded logs, because a red run stored a count
and nothing else, and one of them (a vitest suite with only the JSON reporter)
left no error text anywhere. Now each failure's error, `file:line`, class
(`infra` or `app`, [`report-e2e/classify.mjs`](../../report-e2e/classify.mjs),
deliberately narrow: a loopback connection refused is the app's own server)
and step timings go to the store; each is annotated and printed in the log;
its trace, screenshot and the suite's logs are uploaded as an artifact; and a
run record names the claw, the tool versions, the class of the whole run and
the commits since the app's last green run ([`report-e2e/window.mjs`](../../report-e2e/window.mjs)),
with the `@wolffm/*` version bumps among them. A run that crashed before
writing its report used to exit before posting and read as a night it did not
run; it is now a `harness` run with the reason.

**Both POSTs are gzipped** (2026-11-26, #11). The run record carries the
commit subjects, and this fleet's subjects quote commands in backticks.
Cloudflare's WAF on hadoku.me answered a plain JSON body holding
``check:test-reporting reads `python -m unittest` as a test run`` with a 403
HTML page, before the worker saw it. Last-green only moves when that POST
succeeds, so the same subject sat in every later window and the canary stayed
red every night. Escaping the characters as JSON `\u00XX` did not help,
because the WAF decodes them. A gzipped body is not inspected, so the run
record and the `/results` chunks (a test's error text can trip the same rules)
both go out as `Content-Encoding: gzip`.

vitest 4.1's JSON report keeps no message for a `beforeAll` that throws: the
file is `failed`, its `message` is empty and every test reads `skipped`
(measured, `fixtures/vitest-hook-sidecar-report.json`). The parser reads that
shape as a harness failure on its own, and takes the message from a
`<report>.errors.json` sidecar that `@wolffm/e2e-harness`'s vitest reporter
writes.

**Fails the job on five things**, not just a failing test: zero tests ran,
an unallowed skip, a failed test, an error outside any test, or the report
failing to reach the store at all (an unset key, a non-2xx response, or a
network error). Unlike
`report-job`, this action deliberately *does* gate CI on the store's own
availability, because a report that silently never arrived reads as a
quiet night rather than a red one.

**Limits**: `post: 'false'` runs every check but sends nothing, for a
per-push/PR gate that is not the nightly run of record (and may have no key at
all, e.g. a fork PR). `nightly-run-id` only makes sense for a run dispatched by
the fleet's own nightly workflow.

### report-tests

[`report-tests/action.yml`](../../report-tests/action.yml) is the one reader
for every test suite in the fleet, unit and e2e alike, so tests on six
runners land in one shape and can be compared across repos. Until it, a
test that had never failed, or one that cost a runner-hour a day, could only
be found by downloading job logs: on 2026-11-23 only 7 of 87 repos stored any
per-test result, all of it e2e.

One job can write several reports (the platform repo's tests run vitest
and node:test in the same step), so `reports` takes one `<runner> <path>` per
line. A path with a glob character (`*`, `?`, `[`, `{`) names every report it
matches, so a monorepo writes `vitest workers/*/reports/vitest.json` once;
a pattern that matches nothing is a missing report, the same warning as a
named file that is not there. A cancelled job's document is printed and
not posted: a suite it cut off would otherwise read as a crash. They become one document with a row per test: its runner, spec, name,
outcome, attempts and duration, and for a red one its error, `file:line` and
class. The parsers are [`report-tests/parsers.mjs`](../../report-tests/parsers.mjs),
which report-e2e calls too:

- **jest** writes the same JSON shape vitest copies; it says `pending` where
  vitest says `skipped`.
- **node:test**'s JUnit reporter nests a `<testsuite>` per `describe`, so a
  test's name is its describe chain, and its spec is the `file` attribute.
  Node before 23 writes no `file` (and `classname="test"` on every case), so
  such a report's spec is `unknown` and it warns, naming Node 23 as the fix.
  node:test never retries, so its cases are never grouped as reruns. It
  escapes `<` but not `>` inside an attribute, so tags are matched
  quote-aware. A failing `before` hook says only "failed running before
  hook"; the real error is the `cause:` in its text, which the parser appends.
- **cargo** reports through cargo-nextest's JUnit output (`junit`): libtest's
  own JSON and JUnit formats are nightly-only.

The fixtures are real runner output (node:test 24, jest 30), with only the
checkout path rewritten.

It writes the document, prints counts, the ten slowest tests and every
failure, then [`report-tests/post.mjs`](../../report-tests/post.mjs) posts it,
gzipped, to the fleet test store with the repo's service key (`key`). The
store upserts on repo, suite, run and attempt, so the poster's one retry after
a network error or a 5xx cannot count a run twice. Every problem, an unset key
and a refused post included, is a warning and the job is never failed by it:
the test step's own exit code already does that, and a new check starts quiet.

A repo whose CI runs on GitHub-hosted runners, so that collaborators' code
never runs on the fleet, can neither reach the store (Cloudflare challenges
those runners) nor safely hold a key (a collaborator's branch could read it),
and a hosted job sends no key to hadoku.me anyway (see the top of this page).
With `relay: 'true'` the document is uploaded as the artifact
`report-tests-<suite>` instead, and the hub, which already reads that repo's
runs to deploy it, posts it with the run's identity taken from GitHub's own
record of the run, never from the document.
Run over real
reports from three repos on 2026-11-24 (vitest, node:test and pytest; 779,
101 and 4,832 tests), every test parsed, no id repeated within a run, and the
largest document was 1.4 MB, 78 KB gzipped.

**Burn-in gate** (`gate: 'true'`). A new test, or one that has
turned flaky on main, cannot fail main until it has passed 5 runs in a row.
The store answers each post with the run's burn-in verdict, and with `gate`
this step becomes the job's verdict on its test steps: those run with
`continue-on-error: true`, and `outcomes` names each one with the reports it
writes. A failed step still fails the job unless the store cleared the run:
every failure in it is of a test in burn-in, the failed step's own reports hold
a failed test, every report parsed, nothing failed outside a test, and no test
went missing. The run summary names each demoted test for its author. With no
answer from the store, it fails the job (`gate.mjs`).

## setup-pnpm and vault-fetch

[`setup-pnpm/action.yml`](../../setup-pnpm/action.yml) installs Node,
activates the pinned pnpm through corepack (never `pnpm/action-setup`, whose
self-installer races concurrent jobs on one host), and refuses to continue
unless a registry credential is present. An unset secret reads as an empty
string, not an error, and a job with a warm pnpm store can install
everything from cache and go green having authenticated with nothing. Pass
`vault-key` and the registry token is read from the vault broker at job
time instead of a GitHub Secret, so a credential rotation is one write
every later job sees rather than a sweep across every repo's secrets one at
a time. A 403/404 from the broker still fails outright, so a missing grant
is never silently masked by a stale fallback value. The key needs a grant
first: declare the token's name in the repo's `.devvault.json` and run the
account's `sync-service-acl.mjs --confirm` admin script. Without
`vault-key`, the `npm-token` output is just the input unchanged, so a caller
can adopt this action against the plain secret before that grant exists.

It also pins the pnpm store for the rest of the job
(`pnpm_config_store_dir`), because pnpm 11 re-checks dependencies before
every `pnpm run`. Left on the default store, a later build step re-links
everything under *its own* env, which — unlike the install step — never got
the real registry token and so carries only `setup-node`'s placeholder.
Anything missing from the default store then 401s, which in practice was
always the package just published (issue #5).

[`vault-fetch/action.yml`](../../vault-fetch/action.yml) is the same vault-read
logic ([`vault-fetch/fetch.sh`](../../vault-fetch/fetch.sh), shared with
`setup-pnpm`'s own vault path) exposed as a standalone action for any secret,
not only the registry token: `keys: SOME_SECRET, OTHER_SECRET` exports each
one into `GITHUB_ENV`, masked. A `VAULT_FALLBACK_<NAME>` env var is used only
when the broker could not be reached or declared itself not ready — never on a
403/404, which means "no" and must stay loud.

The install step itself needs `NODE_AUTH_TOKEN` set from this action's
`npm-token` output — not the action — because `setup-node` already writes a
*tokenless* npmrc whose `${NODE_AUTH_TOKEN}` pnpm expands at install time.
This action only asserts the token is non-empty: an unset secret reads as
empty, and on a self-hosted runner with a warm pnpm store that is invisible,
since the install resolves from cache and CI goes green having authenticated
with nothing — a real fleet repo hit exactly this on 2026-08-24, finding out
only at publish, on another machine, as a bare 401. Never hand-write an
`.npmrc` containing a token instead — a repo whose `.npmrc` is not gitignored
then hands that credential to any commit-back workflow it later gains.

**Limits**: `setup-pnpm` does not install dependencies; a caller still runs
`pnpm install` itself, with the token from this action's output on that one
step's env, never exported ambiently. Do not add `cache: pnpm` to a caller —
it makes `actions/setup-node` shell out to pnpm before corepack has activated
it, which this action's own ordering is built to avoid. Pass
`assert-token: 'false'` only for a job that installs nothing from the private
registry, to skip the credential check.

## setup-python-venv

[`setup-python-venv/action.yml`](../../setup-python-venv/action.yml) runs
`actions/setup-python` first (so a machine missing the Python toolcache
still fails loudly, which is by design), then builds a throwaway venv under
`RUNNER_TEMP`, installs the project into it (`pip install -e`, target
configurable via `install`). It then asserts that every name passed in
`assert-imports` actually resolved from inside the venv or the checkout —
not from a shared, persistent interpreter that other jobs on the same
self-hosted machine also write into. Installing into that shared interpreter
is not hermetic: pip answers *already satisfied* against whatever the box
already holds, so `pyproject.toml`'s constraints go unenforced. A skipped
install also writes no entry point, and `~/.local/bin` is not on `PATH` —
that is exactly the `ruff: command not found`, exit 127, that reddened a
fleet repo's build on 2026-09-24 with ruff installed the whole time.

`cache` is off by default: the runner's own pip cache
already persists, and `setup-python`'s own cache option archives and restores
that *entire* shared directory rather than just this project's wheels.

`python-version: system` skips `setup-python` and builds the venv from the
runner's own `/usr/bin/python3`, the interpreter every Python deploy on the
fleet builds its `.venv` from. It is for a repo whose tests must run on what
production runs: one fleet repo tested the toolcache's 3.11 for months while
production ran Debian 13's 3.13 with other numpy and pandas releases.

**Limits**: `assert-imports` only accepts third-party package names; the
standard library resolves from the base interpreter by design, so naming a
stdlib module there always fails. `install: ''` creates the venv and installs
nothing, for a job that pins its own tool versions another way.

## setup-nextest

[`setup-nextest/action.yml`](../../setup-nextest/action.yml) puts a pinned
cargo-nextest on `PATH` for the rest of the job, so a Rust test step writes
a JUnit report that `report-tests` can post. cargo's own test runner has no
stable report format: its JSON and JUnit output are nightly-only. The action
downloads the static musl release for the runner's architecture (x86_64 or
aarch64), checks it against a sha256 pinned in the action, unpacks it into
`RUNNER_TEMP` and checks that the binary reports the pinned version. It never
writes to `~/.cargo/bin`, which on a self-hosted runner is the machine's own
rustup install. A bump changes the version and both hashes together.

The caller adds `.config/nextest.toml` with `[profile.ci.junit] path =
"junit.xml"`, runs `cargo nextest run --profile ci`, and hands
`junit target/nextest/ci/junit.xml` to `report-tests`.

**Limits**: Linux only. nextest runs no doctests, so a crate with doctests
keeps a `cargo test --doc` step. nextest runs each test in its own process,
so a suite that shares state between tests in one process needs checking
under it before it switches.

## repo-action and repo-action-cli

[`repo-action/action.yml`](../../repo-action/action.yml) sends one request to
the account's management API, authenticated with the calling repo's own
service key (which the API resolves back to exactly that repo — a key can
never act on another repo). `verb: promote` fast-forwards this repo's default
branch onto the head of a `bot/*` branch the caller already pushed; GitHub
itself refuses anything that is not a fast-forward. `verb: notify` sends a
`redeploy_service`, `packages_updated` or `game_bundle_updated` event. A refusal (4xx) fails immediately with its reason. A transport failure or
5xx is retried with a backoff (4, 8, 15, 30, 30, 30 seconds, about two
minutes total), long enough to outlast an API redeploy — measured at 6-11
seconds over 25 redeploys on 2026-10-25 (`9b3a70c`). The old
three-tries-4s-apart retry gave up inside that window and lost at least two
publishes that way.

[`repo-action-cli/action.yml`](../../repo-action-cli/action.yml) exposes the
same script ([`repo-action/call.sh`](../../repo-action/call.sh)) as
`$REPO_ACTION`, for a step that must retry its own promote from inside a loop
(for example, re-reading state and rebasing after the default branch moved)
rather than calling it once through `uses:`. Exit code 2 from that script
means specifically "the default branch moved since the branch was cut" —
every other failure is exit 1.

**Limits**: `notify`'s `redeploy_service` only works when the named service
actually deploys from this repo; there is no verification here that it does.

## update-wolffm

[`update-wolffm/action.yml`](../../update-wolffm/action.yml) resolves
the version each `@wolffm/*` dependency should move to once, from GitHub
Packages' latest, and runs `pnpm update -r` with those pinned versions (via
`setup-pnpm`). It then restores any in-repo
workspace package the update rewrote away from `workspace:*`, and asserts
every `@wolffm/*` dependency across the workspace is now at the registry's
latest (majors included — "pin back" is not an option it offers). "At" is
what the lockfile resolves, because a bump moves the lockfile and a manifest
only where it must (2026-12-08). `pnpm update` rewrites every `^5.14.24` to
`^5.14.25`; in a package that is itself published, that moved floor changed
the package's own manifest, so its next publish could never be called equal
to the registry's and it republished with nothing else changed, bumping every
consumer in turn. That was the largest single cause of the fleet's bump
traffic in the week to 2026-12-08: 54 of one consumer's 74 bumps.
`keep-floors.mjs` puts such a range back: a `^` or `~` range on `@wolffm/*`,
in `dependencies`, `peerDependencies` or `optionalDependencies` of a manifest
that is not `private`, that the update only ratcheted to a version the old
range already admits. A relock then keeps the new resolution under the old
specifier. Exact pins, `devDependencies`, private manifests and a new major
keep what pnpm wrote. It then
commits the result to a `bot/*` branch with the job's own `GITHUB_TOKEN`,
and promotes that branch through `repo-action`. A caller can inject its own `post-update` and `verify`
shell before anything is pushed, for a repo that needs to do more than bump a
version number.

It also waits, within a time budget, for npmjs to catch up before
installing. A consumer on the `@hadoku/*` npmjs aliases that updates while
GitHub Packages is ahead of npmjs's own mirror by a couple of minutes would
otherwise 404 on a tarball, or resolve a dependency before its own
dependency (issue #6). npmjs also lists a version 4-5 minutes before its
tarball serves, so the wait is on the tarball itself, and on every
`@hadoku/*` version a target pins exactly (issue #7). Because the targets are
pinned, a retry never chases a release published mid-run. The npmjs lag itself
outgrew any budget a 10-minute job can hold (issue #13): it listed a version
up to 902 s after GitHub Packages had it, then served the tarball up to 362 s
after that. So each pending version gets its own window, counted from the
registries' timestamps: 1200 s from its GitHub Packages publish to be listed,
600 s from its npmjs listing to serve. A version past its window fails the
run, even before the budget is spent. One still inside it when the job's own
budget runs out goes to a fresh run instead: the job dispatches
`wolffm_published` to its own repo, skips everything after the wait, and sets
the `deferred` output. The windows are absolute times, so that chain of runs
ends on its own. A release
published *while* this job is running is
forgiven rather than flagged as drift, as long as nothing older was missed
(issue #1). A re-run of a promote that already landed is recognised and
ends cleanly rather than conflicting with its own prior commit (issue #3),
from the manifests it changed and from the `@wolffm/*` versions its lockfile
moved, since a bump that kept its floors commits the lockfile alone.
The bot-branch push goes through `git-push`'s retry (below), because GitHub
refused it twice in 777 runs for reasons of its own (issue #10).

**Limits**: the wait and the install's retries share `wait-budget-s` (390 s
by default) in one job, and the rest of a run takes about two minutes plus
`verify`, so the caller's `timeout-minutes` must be at least 10. Each refused
push the retry rides out adds up to 50 s. The hand-off
relies on the caller listening for `wolffm_published`. With the fleet's
`cancel-in-progress` concurrency, the new run may cancel the one that sent
it: that is the hand-off, not a failure. The caller must check out
with the default `GITHUB_TOKEN` (no `token:` override) and grant `contents:
write` — that token can push the bot
branch but, deliberately, not the protected default branch directly. A
kept floor means a consumer may resolve an older version than the publisher
built against, anywhere inside the range; a floor moves when code needs the
newer API, and a person moves it.

## git-push

[`git-push/push.sh`](../../git-push/push.sh) is `git push` with its
arguments passed through, retried when the remote refuses: four tries, 5, 15
and 30 s apart, about 50 s in all.
[`git-push/action.yml`](../../git-push/action.yml) is the `uses:` form, for
one refspec. GitHub refuses a push now and then for reasons of its own. In
777 `update-wolffm` runs from 11-24 to 12-01 it answered `! [remote
rejected]` twice: `Internal Server Error` once, and `fatal error in
commit_refs_rules` once, in a repo with no ruleset at all (issue #10). Both
times the next run passed with nothing changed. The retry started inside
`update-wolffm` and moved here so the account's other CI pushes could share
it: the release that moves this repo's own `v1`, a game's release tag and a
daily commit job.

**Limits**: it retries every refusal, because GitHub's reasons are not a
fixed list. A refusal no retry can change, such as a protected ref or a
non-fast-forward, fails the same way about 50 s later. Only a push that is
safe to repeat belongs here: a ref set to a known commit, a force-push, a
tag.

## publish-npmjs

[`publish-npmjs/action.yml`](../../publish-npmjs/action.yml) packs an
already-built `@wolffm/*` workspace package, rewrites its name and its
`@wolffm/*` dependencies to `@hadoku/*` (peer dependencies are left alone —
the consumer's own alias satisfies them), runs a leak gate over every file,
and uploads the result as a build artifact. It refuses to do any of this unless the package's short name is listed in
[`publish-npmjs/public-packages.json`](../../publish-npmjs/public-packages.json),
and every one of its own `@wolffm/*` dependencies is listed too. Otherwise
the mirrored package would 401 for anyone outside the fleet the moment it
tried to resolve a private dependency. The leak gate
([`publish-npmjs/prepare.mjs`](../../publish-npmjs/prepare.mjs)) refuses a
`.env`/`.npmrc`/key file, or any file containing something that looks like a
token, a private key, a JWT, a webhook URL, a home-directory path, or a
private IPv4 address.

[`publish-npmjs/publish/action.yml`](../../publish-npmjs/publish/action.yml)
is the second half: a separate job, on a GitHub-hosted runner (never
self-hosted — npm's trusted publishing over OIDC refuses those), that
downloads whatever this run staged and runs `npm publish` with no token at
all. Because that hosted job cannot report its own outcome (every request from
a GitHub-hosted runner's IP range is challenged before it reaches the account's
infrastructure), a third, self-hosted job reports on its behalf using
`report-job`.

A publish that fails is reported under npm's own error code
([`publish-npmjs/publish/publish.sh`](../../publish-npmjs/publish/publish.sh)).
Only `E404` and `ENEEDAUTH` point at the package's trusted publisher; any
other code is named as it is. One code is retried in the job, up to three
tries: `TLOG_CREATE_ENTRY_ERROR`, a failure to write the provenance to
Sigstore's transparency log. npm writes that entry before it uploads, so
nothing has reached npmjs when it fails. It was added after hadoku-cardtable
run 44447837922 (issue #8), where two packages in one job each got a 409
"an equivalent entry already exists": the log's own timestamps put each entry
inside the `npm publish` that then failed on it, 40 seconds later. The action
called both a trusted-publisher problem, and neither version ever reached
npmjs.

**Limits**: a publish to npmjs is permanent — an unpublish is only honored for
72 hours and a version number can never be reused — so `dry-run: 'true'` on
either half is the only way to preview the result before it ships. A refused
pack fails the calling step. A caller that softens that with
`continue-on-error` must not compute it from `steps.*`: on a `uses:` step the
runner reads `steps` as empty there, so the condition is always true. That is
how hadoku-cardtable's live game-server publish was refused for a day and
still went green and reported success (issue #12, measured in selftest probes
on runner 2.338.2). Each
`@hadoku/*` package must separately register this repo and the calling
workflow file as its trusted publisher on npmjs before its first real
publish.

## next-version

[`next-version/action.yml`](../../next-version/action.yml) reads every
published version of the workspace's package at once and writes one patch
above the newest into `package.json`, in the CI workspace only — nothing is
committed back to the repo. A version already committed above the registry's newest is left as it
stands, so a deliberate minor or major bump in a commit still works. A 404
(never published) falls back to the committed version unmodified, but any
other registry failure fails the step rather than guess. It also writes a
`gitHead` field recording the publishing commit, because `pnpm publish`
(unlike `npm publish`) does not record one itself. Without it, a re-run
after a later step failed could not tell it had already published, and
would ship the same build again as a fresh patch. The `published: 'true'`
output tells the caller to skip the publish and resume from there.
The publishing commit is the checkout's HEAD, not `GITHUB_SHA`: under
`workflow_run` that is the branch head when the run was created, so a
publish behind CI would record the wrong commit and never recognise its own
re-run. `publish-gate` takes its stamp commit the same way.

**Limits**: needs `actions/setup-node` already configured with the package's
`registry-url` and `scope`, and a `NODE_AUTH_TOKEN` with at least read access,
before it runs.

## publish-gate

[`publish-gate/action.yml`](../../publish-gate/action.yml) packs the package
the way its publish would, fetches the registry's newest tarball, and skips
the publish when the two are equivalent. A bot dependency bump republished
packages whose shipped files had not changed: 280 of 641 fleet publishes in
the week to 2026-11-25, each one setting off the site's package update, a
deploy and a fan-out to every consumer. Re-measured through this comparator over 324
of them, 206 were equivalent; an independent raw diff of all 206 found none
that changed anything a consumer installs.

Equivalent means the same files, and the same manifest apart from `version`,
`gitHead`, `devDependencies` and the non-install `scripts`. Inside the files
only the package's own version and the commit SHA (full or a 7+ character
prefix, each matched as a whole token), a bundler content hash in a file name
and the references to it may differ; `.map` files are left out. A content
hash is eight characters after a dash with a digit or a capital among them:
eight lowercase letters are a word (`room-settings.js`), and reading them as
a hash left hadoku-fleet-manager and platform-wire uncomparable for the whole
shadow week of 2026-12-01. Several chunks that share a name once their hashes
are gone (`chunk-67BH4DKM.js`, `chunk-XC7GPARQ.js`) are paired by what they
hold, each labelled from its own content and the labels of the chunks it
refers to. In a lockstep
group a member's exact pin on a sibling at the group version is allowed to
move too, and the group skips only together.

It ships whenever it cannot prove equality. That covers a first publish, a
committed minor or major bump, a re-run, and an unreadable registry or
tarball. It covers same-named chunks nothing tells apart, and an npmjs mirror
(`publish-npmjs/public-packages.json`) that does not serve the newest yet.
Every `workflow_dispatch`, the operator's "publish now", ships too. A mode it does not know fails the step, so a typo
never reads as report or enforce.

`report`, the default, never changes a run: it writes the would-be verdict
as a `publish-gate report` notice (one JSON line, so a shadow period reads
every verdict from the check-run annotations) and a step-summary table.
`enforce` sets `ships` to `false` on a skip and every `package.json` back to
the newest version, so what follows the publish acts on a version that
exists.

**Limits**: a republish whose only change is a runtime dependency floor
(31% of the measured ones) still ships, by design; `update-wolffm` no longer
moves one by itself. It costs one more
packument read and one tarball download per gated package on every publish,
billed like any install when the token is a PAT on a self-hosted runner.

## deploy-decide

[`deploy-decide/action.yml`](../../deploy-decide/action.yml) answers, for a
workflow that restarts a service, whether this run should deploy and which
commit. Every fleet repo used to answer "yes, `github.sha`" on every push. That
ran in parallel with CI, so a red build went live as fast as a green one, and
it ran for every bot dependency bump: one service restarted production 73
times and another 79 times in the week to 2026-12-08 for commits that changed
nothing either serves. hadoku-cardtable's `redeploy.yml` had
carried the right answer in a `decide` job since 2026-10-03; this is that job
as one action.

```yaml
on:
  workflow_run:
    workflows: [CI]
    types: [completed]
    branches: [main]
  workflow_dispatch:

concurrency:
  group: ${{ (github.event_name == 'workflow_dispatch' || github.event.workflow_run.conclusion == 'success') && 'deploy-myservice' || format('deploy-myservice-skip-{0}', github.run_id) }}
  cancel-in-progress: false

jobs:
  dispatch-redeploy:
    if: github.event_name == 'workflow_dispatch' || github.event.workflow_run.conclusion == 'success'
    permissions:
      actions: read
      contents: read
    steps:
      - id: decide
        uses: WolffM/hadoku-actions/deploy-decide@v1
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

Under `workflow_run`, `github.sha` is the default branch's head when the run
was created, not the commit CI tested, so `sha` is the CI run's `head_sha`,
and nothing deploys for a CI that did not succeed, ran for a pull request or
ran in a fork. It then deploys only when something servable changed since the
last deploy this workflow asked for. Not since the parent commit: CI keeps one
pending run per ref, so a code push followed by a docs push can collapse into
one green run on the docs commit. The last deploy is the newest
`dispatched-<sha>` artifact on this workflow's runs, which
[`deploy-decide/record`](../../deploy-decide/record/action.yml) uploads after
the request succeeded. `ignore` lists the paths that are never served
(`docs/**`, `**/*.md`, `.claude/**` and `.github/**` by default), and `paths`
narrows what can deploy to some directories of a repo that serves only those.
A `workflow_dispatch` deploys `github.sha` with no gate.

When it cannot tell, it deploys: no record in the last 50 runs, a diverged
history, 300 or more changed files (more than the compare API lists), or an
API answer it cannot read.

**Limits**: the record expires after 30 days, so a service that has not
deployed for that long redeploys once on its next green CI. It reads GitHub
once per run it has to pass over to find a record, so a long streak of red CI
runs costs that many reads. The CI workflow must be named in `workflows:` by
its `name:`, and a docs-only push that starts no CI run deploys nothing.

## publish-range

[`publish-range/action.yml`](../../publish-range/action.yml) answers, for a
publish that runs on `workflow_run` of CI, which commit to publish and what to
diff it from. A publish used to run on its own push, beside CI, so a red commit
shipped as fast as a green one (the fleet CI standard moved every publish
behind CI on 2026-12-09). A push-triggered publish found its range from
`github.event.before`, widened to the last commit a publish of it succeeded on.
Neither survives the move: a `workflow_run` has no push, CI keeps one pending
run per ref so one green run can stand for several pushes, and a
`workflow_run` run's `head_sha` is the branch head when it was created, not
the commit it published.

The registry already says what last shipped: each version's `gitHead` is the
commit it was published from (next-version writes it, since `pnpm publish`
does not). So `sha` is the checkout's HEAD (the caller checks out
`workflow_run.head_sha`), and `base` is the newest version's `gitHead`, the
oldest of them across several packages. A gate skip leaves the newest where it
was, so the next run diffs from there again: nothing a skipped or failed run
held back can strand.

When it cannot trust the base it sets `publish_all`: a package never
published, a version with no `gitHead`, or one published from a commit outside
this checkout's history (a rewrite, a shallow clone). The caller's change
checks then let every package through to `publish-gate`, which ships only what
differs from the registry. A `workflow_dispatch` always sets it.

**Limits**: the checkout needs `fetch-depth: 0`, or every base reads as
outside its history and everything goes to the gate. It reads the registry
once more per package than next-version already does.

## wait-for-ci

[`wait-for-ci/action.yml`](../../wait-for-ci/action.yml) is for a publish that
cannot be a `workflow_run` of CI. The platform repo has eleven publishes, each
on its own `paths`. Its CI runs about forty times a day on main, so as
`workflow_run`s they would be over four hundred runs a day to find the few that
touch a package. hadoku-fleet-manager's CI runs on `ppe`, and its main only
receives commits CI passed there. Each keeps its push trigger, and the publish
job `needs:` a job that calls this.

It asks GitHub for each named workflow's push run on the commit until each
has answered. Every one a success is a go. Any other conclusion ends the wait
at once with no go, and the step stays green: that workflow reports its own
red. A workflow with no answer by `timeout-minutes` fails the step, so a check
that never started reads as red, never as a pass. A `workflow_dispatch` goes
without waiting.

**Limits**: the wait holds a runner for as long as CI takes, which is why a
`workflow_run` is preferred wherever one fits. A workflow the push did not
start (a `paths` filter that misses the commit) has no run to find, so the
caller must name only workflows its own `paths` always start.

## keep-evidence

[`keep-evidence/action.yml`](../../keep-evidence/action.yml) keeps what a
run leaves for someone to read later (traces, videos, logs, reports) in the
calling repo's own namespace of the fleet data store. Each keep is one
tarball at `ci/<UTC date>/<repo>/<run id>-<attempt>/<name>.tar.gz`. After
it, the namespace's days older than `keep-days` (default 14) are deleted,
one prefix DELETE per day.

**Why** (2026-12-11). Actions artifacts count against the account's Actions
storage, 2 GB a month included, and the account went past it on 2026-12-03.
About 30 GB was held on 12-01, most of it one game's 207 MB bundles, and
3-5 GB of e2e evidence (cardtable's forge videos and traces
above all) stayed after those aged out. A file one job hands to the next in
the same run is not evidence and stays an artifact, kept one day.

The namespace is the one the repo's service key is bound to, because a key
owns at most one. A key not bound yet is refused, and that first refusal is
what files its binding request in Command Station. Until the operator binds
it, and on any runner the store cannot be reached from (a fork PR on
GitHub-hosted, no key, the store down), the evidence goes to an artifact
kept `fallback-retention-days` (default 3), so it is never lost to the move.
A record already holding the same bytes (a re-run step) counts as kept.

`report-e2e` runs the same two scripts in place when given
`evidence-namespace`, and its run record's `artifact_url` is then
`dataplatform://<namespace>/<path>`.

**Limits**: a tarball, so one video cannot be fetched alone. No `!`
exclusions. The store keeps deleted bytes for its own deferred-deletion
window, so the space comes back that many days after the prune.

## wait-for-live and prune-prereleases

[`wait-for-live/action.yml`](../../wait-for-live/action.yml) polls a `url`
until a `jq` filter (default `.version`) of its JSON answer equals `expect`,
as strings. That is for a repo that publishes a build per `main` commit to
a pre-production environment and needs to know the new build is actually
being served before the next step smoke-tests it. A notify or dispatch
succeeding only means the request was accepted; the real publish or
restart happens afterwards in another repo's workflow, so a smoke test
started immediately would run against the previous build and pass. Every
outcome but a match — the old value, a 401/404, a 5xx, a non-JSON edge
page — keeps it polling until `timeout-seconds` (default 600). Giving up
names what it last saw, so a deploy that never started reads differently
from a wrong key or a wrong field. `service-key` is sent as `X-User-Key` for a route behind the
edge's tier gate; it refuses an empty `expect` outright, because an unset
step output reads as `''`.

[`prune-prereleases/action.yml`](../../prune-prereleases/action.yml) deletes
a repo's oldest prereleases whose tag starts with `prefix` (default `ppe-`),
and their tags, keeping the newest `keep` (default 10, at least 1, so the
build currently being served is never a candidate). A full release is never
touched, whatever its tag. It reads every page of the listing and deletes
nothing if any page fails to read, rather than treat a short page as "these
are all there are." `dry-run: 'true'` lists what would go without deleting
anything.

**Limits**: `wait-for-live` only knows the deploy happened once the URL it is
told to poll actually changes; it cannot tell a deploy that never started
from one that is simply slow, short of its own timeout. `prune-prereleases`
needs `contents: write` on its caller's token and only ever considers
PRERELEASES — a renamed or promoted full release is safe from it by design.

## Trivia

`next-version` and two other actions, `promote` and `sync-main-to-ppe`, were
all added in one commit on 2026-11-01 that added 2,090 lines across 19
files (`37e983e`) — and the other two left again, the same day, for a
different repo (`bc516f5`). `next-version` is the one piece of that commit
that was never meant to move.
