// Every way a deploy is decided, and every way one must not be skipped on a
// guess. The API is a table of answers: decide() only ever GETs.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { decide, globToRegExp, main, servable } from './decide.mjs';

const GREEN = 'a'.repeat(40);
const LAST = 'b'.repeat(40);
const HEAD = 'c'.repeat(40);

const RUN = {
	GITHUB_REPOSITORY: 'WolffM/demo',
	GITHUB_SHA: HEAD,
	DEPLOY_EVENT: 'workflow_run',
	DEPLOY_CI_SHA: GREEN,
	DEPLOY_CI_CONCLUSION: 'success',
	DEPLOY_CI_EVENT: 'push',
	DEPLOY_CI_REPO: 'WolffM/demo',
	DEPLOY_BRANCH: 'main',
	DEPLOY_WORKFLOW: 'redeploy.yml',
	DEPLOY_IGNORE: 'docs/**\n**/*.md\n.claude/**\n.github/**',
};

/** An api() over { 'path prefix': answer | Error }, recording what was asked. */
function fake(table) {
	const asked = [];
	const api = async (path) => {
		asked.push(path);
		const key = Object.keys(table).find((k) => path.startsWith(k));
		if (!key) throw new Error(`HTTP 404 on ${path}`);
		if (table[key] instanceof Error) throw table[key];
		return table[key];
	};
	return { api, asked };
}

const runsWith = (name) => ({
	'actions/workflows/redeploy.yml/runs': { workflow_runs: [{ id: 3 }, { id: 2 }, { id: 1 }] },
	// Run 3 was a red CI's run: it recorded nothing.
	'actions/runs/3/artifacts': { artifacts: [] },
	'actions/runs/2/artifacts': { artifacts: [{ name: 'unrelated-report' }, { name }] },
	'actions/runs/1/artifacts': { artifacts: [{ name: `dispatched-${'d'.repeat(40)}` }] },
});
const compare = (status, filenames) => ({
	[`compare/${LAST}...${GREEN}`]: { status, files: filenames.map((filename) => ({ filename })) },
});

test('a workflow_dispatch deploys github.sha with no gate and asks nothing', async () => {
	const { api, asked } = fake({});
	const r = await decide({ ...RUN, DEPLOY_EVENT: 'workflow_dispatch' }, api);
	assert.equal(r.deploy, true);
	assert.equal(r.sha, HEAD);
	assert.deepEqual(asked, []);
});

test('only a green CI on this repo, not for a pull request, can deploy', async () => {
	const { api, asked } = fake({});
	for (const over of [
		{ DEPLOY_CI_CONCLUSION: 'failure' },
		{ DEPLOY_CI_CONCLUSION: 'cancelled' },
		{ DEPLOY_CI_CONCLUSION: '' },
		{ DEPLOY_CI_EVENT: 'pull_request' },
		{ DEPLOY_CI_REPO: 'someone/fork' },
		{ DEPLOY_CI_SHA: '' },
	]) {
		const r = await decide({ ...RUN, ...over }, api);
		assert.equal(r.deploy, false, JSON.stringify(over));
	}
	assert.deepEqual(asked, []);
});

test('the commit is the CI run head_sha, never github.sha', async () => {
	const { api } = fake({ ...runsWith(`dispatched-${LAST}`), ...compare('ahead', ['src/server.ts']) });
	const r = await decide(RUN, api);
	assert.deepEqual({ deploy: r.deploy, sha: r.sha, last: r.last }, { deploy: true, sha: GREEN, last: LAST });
	assert.match(r.reason, /src\/server\.ts/);
});

test('the last deploy is the newest run that recorded one, and a run without a record is passed over', async () => {
	const { api, asked } = fake({ ...runsWith(`dispatched-${LAST}`), ...compare('ahead', ['README.md']) });
	const r = await decide(RUN, api);
	assert.equal(r.last, LAST);
	// It stopped at run 2 and never read run 1.
	assert.deepEqual(asked.filter((p) => p.includes('/artifacts')).map((p) => p.split('/')[2]), ['3', '2']);
});

test('nothing servable changed: no deploy', async () => {
	const files = ['docs/plan.md', 'README.md', 'packages/x/NOTES.md', '.claude/settings.json', '.github/workflows/ci.yml'];
	const { api } = fake({ ...runsWith(`dispatched-${LAST}`), ...compare('ahead', files) });
	const r = await decide(RUN, api);
	assert.equal(r.deploy, false);
	assert.match(r.reason, /nothing servable changed since bbbbbbb \(5 file/);
});

test('a lockfile is servable unless the caller ignores it', async () => {
	const table = { ...runsWith(`dispatched-${LAST}`), ...compare('ahead', ['pnpm-lock.yaml']) };
	assert.equal((await decide(RUN, fake(table).api)).deploy, true);
	assert.equal((await decide({ ...RUN, DEPLOY_IGNORE: `${RUN.DEPLOY_IGNORE}\npnpm-lock.yaml` }, fake(table).api)).deploy, false);
});

test('with paths, only a change under one of them deploys', async () => {
	const env = { ...RUN, DEPLOY_PATHS: 'server/**\npnpm-lock.yaml' };
	const table = (files) => ({ ...runsWith(`dispatched-${LAST}`), ...compare('ahead', files) });
	assert.equal((await decide(env, fake(table(['game/src/a.rs', 'web/index.html'])).api)).deploy, false);
	assert.equal((await decide(env, fake(table(['game/src/a.rs', 'server/index.ts'])).api)).deploy, true);
	// ignore still applies inside paths.
	assert.equal((await decide(env, fake(table(['server/README.md'])).api)).deploy, false);
});

test('a file renamed out of a servable path counts by its old name too', async () => {
	const { api } = fake({
		...runsWith(`dispatched-${LAST}`),
		[`compare/${LAST}...${GREEN}`]: { status: 'ahead', files: [{ filename: 'docs/old.md', previous_filename: 'src/old.ts' }] },
	});
	assert.equal((await decide(RUN, api)).deploy, true);
});

test('the green commit is what was last deployed, or older: no deploy', async () => {
	const same = fake(runsWith(`dispatched-${GREEN}`));
	const r = await decide(RUN, same.api);
	assert.equal(r.deploy, false);
	assert.equal(same.asked.some((p) => p.startsWith('compare/')), false);
	for (const status of ['identical', 'behind']) {
		const { api } = fake({ ...runsWith(`dispatched-${LAST}`), ...compare(status, []) });
		assert.equal((await decide(RUN, api)).deploy, false, status);
	}
});

test('when in doubt it deploys: no record, diverged, too many files, an unreadable API', async () => {
	const none = fake({ 'actions/workflows/redeploy.yml/runs': { workflow_runs: [{ id: 1 }] }, 'actions/runs/1/artifacts': { artifacts: [] } });
	assert.match((await decide(RUN, none.api)).reason, /no earlier dispatched-<sha> record/);
	const diverged = fake({ ...runsWith(`dispatched-${LAST}`), ...compare('diverged', ['README.md']) });
	assert.equal((await decide(RUN, diverged.api)).deploy, true);
	const many = fake({ ...runsWith(`dispatched-${LAST}`), ...compare('ahead', Array.from({ length: 300 }, (_, i) => `docs/${i}.md`)) });
	assert.equal((await decide(RUN, many.api)).deploy, true);
	const noRuns = fake({ 'actions/workflows/redeploy.yml/runs': new Error('HTTP 502 on actions/workflows') });
	assert.match((await decide(RUN, noRuns.api)).reason, /could not read this workflow's earlier runs \(HTTP 502/);
	const noCompare = fake({ ...runsWith(`dispatched-${LAST}`), [`compare/`]: new Error('HTTP 500 on compare') });
	const r = await decide(RUN, noCompare.api);
	assert.deepEqual({ deploy: r.deploy, last: r.last }, { deploy: true, last: LAST });
});

test('a record under another name, or one that is not a commit, is not this workflow\'s', async () => {
	const other = fake({ ...runsWith(`prod-${LAST}`), 'actions/runs/1/artifacts': { artifacts: [] } });
	assert.match((await decide(RUN, other.api)).reason, /no earlier dispatched-<sha> record/);
	const named = fake({ ...runsWith(`prod-${LAST}`), ...compare('ahead', ['README.md']) });
	assert.equal((await decide({ ...RUN, DEPLOY_RECORD: 'prod' }, named.api)).last, LAST);
	const junk = fake({ ...runsWith('dispatched-report'), 'actions/runs/1/artifacts': { artifacts: [] } });
	assert.match((await decide(RUN, junk.api)).reason, /no earlier/);
});

test('a push-triggered workflow is judged on github.sha by what changed', async () => {
	const { api } = fake({
		...runsWith(`dispatched-${LAST}`),
		[`compare/${LAST}...${HEAD}`]: { status: 'ahead', files: [{ filename: 'README.md' }] },
	});
	const r = await decide({ ...RUN, DEPLOY_EVENT: 'push' }, api);
	assert.deepEqual({ deploy: r.deploy, sha: r.sha }, { deploy: false, sha: HEAD });
});

test('globs: ** crosses directories, * does not, and a dot is a dot', () => {
	assert.equal(globToRegExp('**/*.md').test('README.md'), true);
	assert.equal(globToRegExp('**/*.md').test('a/b/c.md'), true);
	assert.equal(globToRegExp('**/*.md').test('a/b/cxmd'), false);
	assert.equal(globToRegExp('docs/**').test('docs/a/b.png'), true);
	assert.equal(globToRegExp('docs/**').test('mydocs/a'), false);
	assert.equal(globToRegExp('src/*.ts').test('src/a/b.ts'), false);
	assert.equal(globToRegExp('pnpm-lock.yaml').test('apps/pnpm-lock.yaml'), false);
	assert.deepEqual(servable(['a.md', 'src/a.ts'], { ignore: ['**/*.md'] }), ['src/a.ts']);
});

test('main writes the outputs and sends the token, and an unreadable repo deploys', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'deploy-decide-'));
	try {
		const out = join(dir, 'out');
		const calls = [];
		const fetchImpl = async (url, init) => {
			calls.push([url, init.headers.authorization]);
			return { ok: false, status: 403, json: async () => ({}) };
		};
		const r = await main({ ...RUN, DEPLOY_TOKEN: 't0k', DEPLOY_API: 'http://api.test', GITHUB_OUTPUT: out }, fetchImpl);
		assert.equal(r.deploy, true);
		assert.equal(calls[0][0], 'http://api.test/repos/WolffM/demo/actions/workflows/redeploy.yml/runs?branch=main&status=completed&per_page=50');
		assert.equal(calls[0][1], 'Bearer t0k');
		const written = readFileSync(out, 'utf8');
		assert.match(written, new RegExp(`^deploy=true\\nsha=${GREEN}\\nlast=\\nreason=could not read`));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
