// publish-range against real git histories and a stand-in registry. The
// failure that matters is a range too narrow to see a change, so every way the
// base can be untrustworthy has a case, and each must widen to publish_all.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { decide } from './range.mjs';

/** A repo with packages `ui` (root) and `worker/`, and a commit helper. */
function repo() {
	const cwd = mkdtempSync(join(tmpdir(), 'publish-range-'));
	const git = (...a) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8' }).trim();
	git('init', '-q', '-b', 'main');
	mkdirSync(join(cwd, 'worker'));
	writeFileSync(join(cwd, 'package.json'), '{"name":"@wolffm/ui","version":"1.0.0"}');
	writeFileSync(join(cwd, 'worker', 'package.json'), '{"name":"@wolffm/ui-worker","version":"1.0.0"}');
	const commit = (msg) => {
		writeFileSync(join(cwd, 'log'), `${msg}\n`, { flag: 'a' });
		git('add', '-A');
		git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', msg);
		return git('rev-parse', 'HEAD');
	};
	return { cwd, git, commit };
}

/** registry: { name: gitHead | null (never published) } */
const fake = (heads) => (name) =>
	heads[name] === null ? { newest: null, gitHead: '' } : { newest: '1.0.7', gitHead: heads[name] ?? '' };

test('the base is the newest version\'s gitHead, not the parent: a green run that stands for several pushes covers them all', () => {
	const r = repo();
	const shipped = r.commit('shipped');
	r.commit('worker change, CI superseded');
	const head = r.commit('docs');
	const out = decide({ dirs: [r.cwd], event: 'workflow_run', cwd: r.cwd, registry: fake({ '@wolffm/ui': shipped }) });
	assert.deepEqual(out, { sha: head, base: shipped, publishAll: false, reason: `since @wolffm/ui@1.0.7 (${shipped.slice(0, 7)})` });
});

test('several packages: the oldest gitHead, so neither package\'s change falls outside', () => {
	const r = repo();
	const older = r.commit('worker shipped');
	const newer = r.commit('ui shipped');
	r.commit('head');
	const dirs = [r.cwd, join(r.cwd, 'worker')];
	for (const heads of [
		{ '@wolffm/ui': newer, '@wolffm/ui-worker': older },
		{ '@wolffm/ui': older, '@wolffm/ui-worker': newer },
	]) {
		assert.equal(decide({ dirs, event: 'workflow_run', cwd: r.cwd, registry: fake(heads) }).base, older);
	}
});

test('nothing new since the newest: the range is empty, and a caller publishes nothing', () => {
	const r = repo();
	const head = r.commit('shipped');
	const out = decide({ dirs: [r.cwd], event: 'workflow_run', cwd: r.cwd, registry: fake({ '@wolffm/ui': head }) });
	assert.equal(out.base, head);
	assert.equal(out.publishAll, false);
});

test('a dispatch publishes everything, whatever the registry says', () => {
	const r = repo();
	const parent = r.commit('a');
	r.commit('b');
	const out = decide({ dirs: [r.cwd], event: 'workflow_dispatch', cwd: r.cwd, registry: () => assert.fail('a dispatch reads no registry') });
	assert.equal(out.publishAll, true);
	assert.equal(out.base, parent);
});

test('every base that cannot be trusted widens to publish_all', () => {
	const r = repo();
	r.commit('a');
	const head = r.commit('b');
	const elsewhere = 'f'.repeat(40);
	const cases = {
		'never published': { '@wolffm/ui': null },
		'no gitHead recorded': { '@wolffm/ui': '' },
		'a gitHead that is not a sha': { '@wolffm/ui': 'main' },
		'a commit this clone does not have (a rewrite, a shallow clone)': { '@wolffm/ui': elsewhere },
	};
	for (const [why, heads] of Object.entries(cases)) {
		const out = decide({ dirs: [r.cwd], event: 'workflow_run', cwd: r.cwd, registry: fake(heads) });
		assert.equal(out.publishAll, true, why);
		assert.equal(out.sha, head, why);
	}
	// A commit that exists but is not an ancestor: published from another branch.
	r.git('checkout', '-q', '-b', 'side', `${head}~1`);
	const side = r.commit('side');
	r.git('checkout', '-q', 'main');
	const out = decide({ dirs: [r.cwd], event: 'workflow_run', cwd: r.cwd, registry: fake({ '@wolffm/ui': side }) });
	assert.equal(out.publishAll, true);
	assert.match(out.reason, /not in this checkout's history/);
});

test('one untrusted package of several is enough to publish all', () => {
	const r = repo();
	const ok = r.commit('a');
	r.commit('b');
	const out = decide({
		dirs: [r.cwd, join(r.cwd, 'worker')],
		event: 'workflow_run',
		cwd: r.cwd,
		registry: fake({ '@wolffm/ui': ok, '@wolffm/ui-worker': null }),
	});
	assert.equal(out.publishAll, true);
	assert.match(out.reason, /ui-worker has never been published/);
});

test('a root commit with nothing published: base is the commit itself, never a missing parent', () => {
	const r = repo();
	const head = r.commit('first');
	const out = decide({ dirs: [r.cwd], event: 'workflow_run', cwd: r.cwd, registry: fake({ '@wolffm/ui': null }) });
	assert.deepEqual([out.base, out.publishAll], [head, true]);
});

test('not a git checkout: refuses rather than guess', () => {
	const cwd = mkdtempSync(join(tmpdir(), 'publish-range-nogit-'));
	writeFileSync(join(cwd, 'package.json'), '{"name":"@wolffm/ui","version":"1.0.0"}');
	assert.throws(() => decide({ dirs: [cwd], event: 'workflow_run', cwd, registry: fake({}) }), /not a git checkout/);
});
