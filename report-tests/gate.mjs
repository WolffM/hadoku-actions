#!/usr/bin/env node
/**
 * report-tests' gate (`gate: 'true'`): the job's verdict on its test steps,
 * with burn-in (hadoku_site#720, docs/planning/test-burn-in-2026-12-03.md).
 *
 * A gated job runs its test steps with `continue-on-error: true` and hands
 * their outcomes here. A failed test step fails the job, as it would have
 * without the gate, UNLESS the fleet test store said the run is cleared: every
 * failure in it is of a test still in burn-in (new, or flaky on main), every
 * report parsed, and no test went missing. Then the job passes, and the run
 * summary names each demoted test for its author; the store keeps them for
 * ci-autofix's weekly batch.
 *
 * It fails closed: no answer from the store, a reader that crashed, an error
 * outside any test, or a failure the store did not name as demoted all fail
 * the job.
 *
 * Env:
 *   OUTCOMES  one line per gated test step: `<steps.<id>.outcome> <report path or glob> …`,
 *             naming the reports that step writes. A failed step is cleared only
 *             when one of ITS reports holds a failed test, so a step that failed
 *             for any other reason (a crash with a clean report, a second
 *             command after the tests) is never cleared by another step's
 *             demoted failure.
 *   DOC       the document cli.mjs wrote
 *   RESPONSE  the store's answer post.mjs saved (absent: no answer)
 */
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const idOf = (t) => JSON.stringify([t.runner, t.spec, t.test_name]);

/** A report glob as cli.mjs expands it: `*` and `?` within a segment, `**` across. */
export function globRe(glob) {
	const src = glob
		.split('**')
		.map((part) =>
			part
				.replace(/[.+^${}()|[\]\\]/g, '\\$&')
				.replace(/\*/g, '[^/]*')
				.replace(/\?/g, '[^/]')
		)
		.join('.*');
	return new RegExp(`^${src}$`);
}

/** `OUTCOMES` lines as [{ outcome, paths }]. */
export function parseOutcomes(text) {
	return String(text ?? '')
		.split('\n')
		.map((l) => l.trim().split(/\s+/).filter(Boolean))
		.filter((w) => w.length)
		.map(([outcome, ...paths]) => ({ outcome, paths }));
}

/**
 * @param {{ steps: {outcome: string, paths: string[]}[], doc: object|null, response: object|null }} input
 * @returns {{ pass: boolean, cleared: boolean, reason: string, demoted: object[] }}
 */
export function decide({ steps, doc, response }) {
	const known = steps.map((s) => s.outcome);
	if (!known.length) return { pass: false, cleared: false, reason: 'no test step outcome was given to the gate', demoted: [] };
	if (!known.some((o) => o === 'failure')) {
		const odd = known.filter((o) => o !== 'success' && o !== 'skipped');
		if (odd.length) return { pass: false, cleared: false, reason: `a test step ended ${odd.join(', ')}`, demoted: [] };
		return { pass: true, cleared: false, reason: 'every test step passed', demoted: [] };
	}
	const fail = (reason) => ({ pass: false, cleared: false, reason, demoted: [] });
	if (!doc) return fail('a test step failed and the reader wrote no document');
	const bad = (doc.reports ?? []).filter((r) => r.report_status !== 'ok');
	if (bad.length) return fail(`a test step failed and ${bad.map((r) => `${r.path} is ${r.report_status}`).join(', ')}`);
	const outside = (doc.reports ?? []).flatMap((r) => r.suite_errors ?? []);
	if (outside.length) return fail(`a test step failed with an error outside any test: ${outside[0].split('\n')[0]}`);
	const failed = (doc.tests ?? []).filter((t) => t.outcome === 'failed');
	for (const step of steps.filter((s) => s.outcome === 'failure')) {
		if (!step.paths.length) return fail('a failed test step names no report, so the gate cannot tell why it failed');
		const res = step.paths.map(globRe);
		const mine = (doc.reports ?? []).filter((r) => res.some((re) => re.test(r.path)));
		if (!mine.some((r) => r.failed > 0)) {
			return fail(`a test step failed, but no test failed in its reports (${step.paths.join(' ')})`);
		}
	}
	const verdict = response?.burn_in;
	if (!verdict) {
		return fail(
			response?.burn_in_error
				? `the store could not work out the burn-in verdict (${response.burn_in_error})`
				: 'the store gave no burn-in verdict'
		);
	}
	const demoted = verdict.demoted ?? [];
	const named = new Set(demoted.map(idOf));
	const counted = failed.filter((t) => !named.has(idOf(t)));
	if (counted.length) {
		return {
			pass: false,
			cleared: false,
			reason: `${counted.length} failed test(s) count: ${counted
				.slice(0, 3)
				.map((t) => t.test_name)
				.join('; ')}`,
			demoted,
		};
	}
	if (!verdict.cleared) {
		const why =
			verdict.vanished > 0
				? `${verdict.vanished} test(s) that passed in the previous main run are missing from this one`
				: verdict.main === false
					? 'only failures on main can be demoted'
					: 'the store did not clear the run';
		return { pass: false, cleared: false, reason: why, demoted };
	}
	return {
		pass: true,
		cleared: true,
		reason: `every failure is of a test in burn-in (${demoted.length})`,
		demoted,
	};
}

/** The run summary's section, for the author of a demoted test. */
export function summarize(result) {
	if (!result.demoted.length && result.pass) return '';
	const lines = ['', `### Burn-in: ${result.cleared ? 'this job passes' : 'this job fails'}`, ''];
	lines.push(result.reason + '.');
	if (result.demoted.length) {
		lines.push('');
		lines.push(
			'These failures did not count. Each is a test that has not yet passed 5 runs in a row (`new`) or turned flaky on main (`flaky`). They are kept for ci-autofix\'s weekly batch; fix or stabilise the test before it graduates (hadoku_site#720).'
		);
		lines.push('');
		for (const d of result.demoted.slice(0, 50)) lines.push(`- ${d.reason}: \`${d.spec}\` ${d.test_name}`);
	}
	return lines.join('\n');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
	const env = process.env;
	const read = (p) => {
		if (!p) return null;
		try {
			return JSON.parse(readFileSync(p, 'utf8'));
		} catch (err) {
			if (err.code !== 'ENOENT') console.log(`::warning title=report-tests gate::${p} unreadable: ${err.message}`);
			return null;
		}
	};
	const result = decide({
		steps: parseOutcomes(env.OUTCOMES),
		doc: read(env.DOC),
		response: read(env.RESPONSE),
	});
	const text = summarize(result);
	if (text) {
		console.log(text);
		if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${text}\n`);
	}
	if (result.pass) {
		if (result.cleared) console.log(`::notice title=report-tests gate::${result.reason}`);
	} else {
		console.log(`::error title=report-tests gate::${result.reason}`);
		process.exitCode = 1;
	}
}
