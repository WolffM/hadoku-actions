// wait-for-ci against a table of API answers. The failure that matters is a
// go without a pass, so every not-a-pass has a case.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { wait } from './wait.mjs';

const SHA = 'a'.repeat(40);
const env = { WAIT_SHA: SHA, WAIT_WORKFLOWS: 'test.yml\ntypecheck.yml', WAIT_EVENT: 'push', WAIT_INTERVAL_SECONDS: '0', WAIT_TIMEOUT_MINUTES: '1' };
const run = (n, status, conclusion = null) => ({ run_number: n, status, conclusion, html_url: `u${n}` });

/** answers: { file: [answer per look...] }; the last answer repeats. */
function api(answers) {
	const seen = {};
	const calls = [];
	const fn = async (path) => {
		calls.push(path);
		const wf = decodeURIComponent(path.split('/')[2]);
		const list = answers[wf];
		const i = Math.min((seen[wf] = (seen[wf] ?? -1) + 1), list.length - 1);
		const a = list[i];
		if (a instanceof Error) throw a;
		return { workflow_runs: a };
	};
	fn.calls = calls;
	return fn;
}
const clock = () => {
	let t = 0;
	return { now: () => t, sleep: async () => void (t += 15_000) };
};

test('every workflow passed: go', async () => {
	const r = await wait(env, api({ 'test.yml': [[run(1, 'completed', 'success')]], 'typecheck.yml': [[run(2, 'completed', 'success')]] }), clock());
	assert.equal(r.go, true);
});

test('it waits through no run, queued and in progress, then goes', async () => {
	const a = api({
		'test.yml': [[], [run(1, 'queued')], [run(1, 'in_progress')], [run(1, 'completed', 'success')]],
		'typecheck.yml': [[run(2, 'completed', 'success')]],
	});
	const r = await wait(env, a, clock());
	assert.equal(r.go, true);
	assert.equal(a.calls.filter((c) => c.includes('test.yml')).length, 4);
});

test('the request asks for push runs of exactly this commit', async () => {
	const a = api({ 'test.yml': [[run(1, 'completed', 'success')]], 'typecheck.yml': [[run(2, 'completed', 'success')]] });
	await wait(env, a, clock());
	assert.match(a.calls[0], new RegExp(`^actions/workflows/test\\.yml/runs\\?head_sha=${SHA}&event=push&`));
});

test('any conclusion but success is a no-go, at once', async () => {
	for (const c of ['failure', 'cancelled', 'skipped', 'timed_out', 'action_required', 'neutral']) {
		const a = api({ 'test.yml': [[run(1, 'completed', c)]], 'typecheck.yml': [[run(2, 'in_progress')]] });
		const r = await wait(env, a, clock());
		assert.equal(r.go, false, c);
		assert.match(r.reason, new RegExp(`test\\.yml on aaaaaaa ended ${c}`));
	}
});

test('the newest run on the commit decides: a later green run beats an older red one', async () => {
	const both = [run(1, 'completed', 'failure'), run(3, 'completed', 'success')];
	assert.equal((await wait(env, api({ 'test.yml': [both], 'typecheck.yml': [[run(2, 'completed', 'success')]] }), clock())).go, true);
	const reversed = [run(3, 'completed', 'failure'), run(1, 'completed', 'success')];
	assert.equal((await wait(env, api({ 'test.yml': [reversed], 'typecheck.yml': [[run(2, 'completed', 'success')]] }), clock())).go, false);
});

test('no answer by the deadline fails, never passes: a check that never started is red', async () => {
	await assert.rejects(wait(env, api({ 'test.yml': [[]], 'typecheck.yml': [[run(2, 'completed', 'success')]] }), clock()), /no verdict on aaaaaaa in 1 minutes: test\.yml: no run yet/);
	await assert.rejects(wait(env, api({ 'test.yml': [new Error('HTTP 502')], 'typecheck.yml': [[run(2, 'completed', 'success')]] }), clock()), /unreadable \(HTTP 502\)/);
});

test('a dispatch goes without asking', async () => {
	const r = await wait({ ...env, WAIT_EVENT: 'workflow_dispatch' }, async () => assert.fail('no API call on a dispatch'), clock());
	assert.equal(r.go, true);
});

test('a sha that is not a commit, or no workflows, refuses', async () => {
	await assert.rejects(wait({ ...env, WAIT_SHA: 'main' }, api({}), clock()), /not a commit/);
	await assert.rejects(wait({ ...env, WAIT_WORKFLOWS: ' \n' }, api({}), clock()), /no workflows/);
});
