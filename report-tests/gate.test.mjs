/**
 * The burn-in gate (hadoku_site#720): it may pass a failed test step only on
 * the store's `cleared`, and only for the failures it named. Most cases here
 * are what it must refuse.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decide, globRe, parseOutcomes } from './gate.mjs';

const report = (path, failed, extra = {}) => ({
	runner: 'vitest',
	path,
	report_status: 'ok',
	tests: 2,
	passed: 2 - failed,
	failed,
	flaky: 0,
	skipped: 0,
	suite_errors: [],
	...extra,
});
const row = (name, outcome) => ({ runner: 'vitest', spec: 'src/a.test.ts', test_name: name, outcome });
const fresh = { runner: 'vitest', spec: 'src/a.test.ts', test_name: 'fresh', reason: 'new' };
const doc = (reports, tests) => ({ reports, tests });
const cleared = { burn_in: { main: true, failed: 1, counted: 0, demoted: [fresh], vanished: 0, cleared: true } };
const step = (outcome, ...paths) => ({ outcome, paths });

test('parseOutcomes and globRe read the workflow lines', () => {
	assert.deepEqual(parseOutcomes('success workers/*/reports/vitest.json\n\nfailure reports/node-test.xml extra.xml\n'), [
		step('success', 'workers/*/reports/vitest.json'),
		step('failure', 'reports/node-test.xml', 'extra.xml'),
	]);
	assert.ok(globRe('workers/*/reports/vitest.json').test('workers/edge-router/reports/vitest.json'));
	assert.ok(!globRe('workers/*/reports/vitest.json').test('workers/a/b/reports/vitest.json'));
	assert.ok(globRe('a/**/x.json').test('a/b/c/x.json'));
	assert.ok(!globRe('reports/node-test.xml').test('reports/node-testXxml'));
});

test('every step green passes, with or without a store answer', () => {
	const r = decide({ steps: [step('success', 'r.json'), step('skipped', 'x')], doc: null, response: null });
	assert.equal(r.pass, true);
	assert.equal(r.cleared, false);
});

test('a cancelled step or no step at all fails', () => {
	assert.equal(decide({ steps: [step('cancelled', 'r.json')], doc: null, response: null }).pass, false);
	assert.equal(decide({ steps: [], doc: null, response: null }).pass, false);
});

test('a failure of a demoted test, cleared by the store, passes and names it', () => {
	const r = decide({
		steps: [step('failure', 'r.json')],
		doc: doc([report('r.json', 1)], [row('old', 'passed'), row('fresh', 'failed')]),
		response: cleared,
	});
	assert.deepEqual([r.pass, r.cleared, r.demoted], [true, true, [fresh]]);
});

test('fails closed: no answer, no verdict, or a verdict error', () => {
	const d = doc([report('r.json', 1)], [row('fresh', 'failed')]);
	const s = [step('failure', 'r.json')];
	assert.equal(decide({ steps: s, doc: d, response: null }).pass, false);
	assert.equal(decide({ steps: s, doc: d, response: { burn_in: null, burn_in_error: 'D1 overloaded' } }).reason.includes('D1 overloaded'), true);
	assert.equal(decide({ steps: s, doc: null, response: cleared }).pass, false);
});

test('a failure the store did not name counts, whatever `cleared` says', () => {
	const r = decide({
		steps: [step('failure', 'r.json')],
		doc: doc([report('r.json', 2)], [row('fresh', 'failed'), row('old', 'failed')]),
		response: cleared,
	});
	assert.equal(r.pass, false);
	assert.match(r.reason, /1 failed test\(s\) count: old/);
});

test('a report that did not parse, or an error outside any test, fails', () => {
	const tests = [row('fresh', 'failed')];
	const s = [step('failure', 'r.json')];
	assert.equal(decide({ steps: s, doc: doc([report('r.json', 1, { report_status: 'missing' })], tests), response: cleared }).pass, false);
	const outside = decide({
		steps: s,
		doc: doc([report('r.json', 1, { suite_errors: ['src/b.test.ts: Cannot find module'] })], tests),
		response: cleared,
	});
	assert.equal(outside.pass, false);
	assert.match(outside.reason, /outside any test/);
});

test("a failed step is cleared only by failures in its own reports", () => {
	// Step 2 failed with a clean report (a crash after the tests, a lint run):
	// step 1's demoted failure must not clear it.
	const r = decide({
		steps: [step('failure', 'a.json'), step('failure', 'b.json')],
		doc: doc([report('a.json', 1), report('b.json', 0)], [row('fresh', 'failed')]),
		response: cleared,
	});
	assert.equal(r.pass, false);
	assert.match(r.reason, /b\.json/);
	assert.equal(decide({ steps: [step('failure')], doc: doc([report('a.json', 1)], [row('fresh', 'failed')]), response: cleared }).pass, false);
});

test('a verdict the store did not clear fails, and says why', () => {
	const d = doc([report('r.json', 1)], [row('fresh', 'failed')]);
	const s = [step('failure', 'r.json')];
	const vanished = decide({ steps: s, doc: d, response: { burn_in: { ...cleared.burn_in, vanished: 3, cleared: false } } });
	assert.equal(vanished.pass, false);
	assert.match(vanished.reason, /3 test\(s\) that passed in the previous main run are missing/);
	const off = decide({ steps: s, doc: d, response: { burn_in: { ...cleared.burn_in, main: false, cleared: false } } });
	assert.match(off.reason, /only failures on main/);
});

test('the CLI exits 1 on a refusal and 0 on a clearing, and writes the summary', () => {
	const dir = mkdtempSync(join(tmpdir(), 'gate-test-'));
	const docPath = join(dir, 'doc.json');
	const respPath = join(dir, 'resp.json');
	const summary = join(dir, 'summary.md');
	writeFileSync(docPath, JSON.stringify(doc([report('r.json', 1)], [row('fresh', 'failed')])));
	writeFileSync(summary, '');
	const run = (env) => {
		try {
			execFileSync(process.execPath, [join(import.meta.dirname, 'gate.mjs')], {
				env: { PATH: process.env.PATH, DOC: docPath, RESPONSE: respPath, GITHUB_STEP_SUMMARY: summary, ...env },
				stdio: 'pipe',
			});
			return 0;
		} catch (err) {
			return err.status;
		}
	};
	assert.equal(run({ OUTCOMES: 'failure r.json' }), 1, 'no store answer on disk');
	writeFileSync(respPath, JSON.stringify(cleared));
	assert.equal(run({ OUTCOMES: 'failure r.json' }), 0);
	assert.match(readFileSync(summary, 'utf8'), /new: `src\/a\.test\.ts` fresh/);
});
