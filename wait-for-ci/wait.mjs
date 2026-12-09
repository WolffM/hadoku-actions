#!/usr/bin/env node
// Has CI passed this commit? For a workflow that must run on its own push and
// still act only on CI's verdict.
//
// The fleet CI standard (hadoku_site docs/operations/CI_STANDARD.md) puts a
// publish behind CI: `workflow_run` of CI where it can, or a job that `needs:`
// the checks. Some publishes cannot be a workflow_run. hadoku_site has eleven,
// each on its own `paths`, and its CI runs about forty times a day on main: as
// workflow_runs, that is over four hundred runs a day to find the few that
// touch a package. hadoku-fleet-manager's CI runs on `ppe`, and main only ever
// receives a commit that CI already passed there. Both keep their push
// trigger, and their publish job `needs:` a job that calls this.
//
// It asks GitHub for each named workflow's push run on the commit until each
// has answered: every one a success is a go; any other conclusion is a no-go
// that ends the wait at once (that workflow reports its own red). A workflow
// that has not answered by the deadline FAILS the step, so a check that never
// started reads as red, never as a pass. `workflow_dispatch` is the operator's
// "publish now" and goes without waiting.
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const lines = (s) =>
	String(s ?? '')
		.split('\n')
		.map((l) => l.trim())
		.filter(Boolean);

/**
 * One look at every workflow.
 * @returns {Promise<{ state: 'go' | 'no-go' | 'wait', reason: string }>}
 */
export async function look({ workflows, sha }, api) {
	const waiting = [];
	for (const wf of workflows) {
		let runs;
		try {
			({ workflow_runs: runs = [] } = await api(
				`actions/workflows/${encodeURIComponent(wf)}/runs?head_sha=${sha}&event=push&per_page=20`
			));
		} catch (e) {
			waiting.push(`${wf}: unreadable (${e.message})`);
			continue;
		}
		// The newest run on the commit; a re-run keeps its id, and its
		// conclusion is the latest attempt's.
		const run = runs.reduce((a, b) => (!a || b.run_number > a.run_number ? b : a), null);
		if (!run) waiting.push(`${wf}: no run yet`);
		else if (run.status !== 'completed') waiting.push(`${wf}: ${run.status}`);
		else if (run.conclusion !== 'success') {
			return { state: 'no-go', reason: `${wf} on ${sha.slice(0, 7)} ended ${run.conclusion} (${run.html_url})` };
		}
	}
	if (waiting.length) return { state: 'wait', reason: waiting.join('; ') };
	return { state: 'go', reason: `${workflows.join(', ')} passed ${sha.slice(0, 7)}` };
}

/**
 * @returns {Promise<{ go: boolean, reason: string }>}  throws when the deadline passes
 */
export async function wait(env, api, { now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
	const sha = env.WAIT_SHA;
	if (env.WAIT_EVENT === 'workflow_dispatch') return { go: true, reason: `manual dispatch: ${sha.slice(0, 7)} goes without waiting` };
	if (!/^[0-9a-f]{40}$/.test(sha ?? '')) throw new Error(`sha '${sha}' is not a commit`);
	const workflows = lines(env.WAIT_WORKFLOWS);
	if (!workflows.length) throw new Error('no workflows to wait for');
	const minutes = Number(env.WAIT_TIMEOUT_MINUTES || 30);
	const deadline = now() + minutes * 60_000;
	const interval = Number(env.WAIT_INTERVAL_SECONDS ?? 15) * 1000;
	for (;;) {
		const r = await look({ workflows, sha }, api);
		if (r.state !== 'wait') return { go: r.state === 'go', reason: r.reason };
		if (now() >= deadline) throw new Error(`no verdict on ${sha.slice(0, 7)} in ${minutes} minutes: ${r.reason}`);
		process.stdout.write(`waiting: ${r.reason}\n`);
		await sleep(interval);
	}
}

export async function main(env = process.env, fetchImpl = fetch) {
	const root = `${env.WAIT_API || env.GITHUB_API_URL || 'https://api.github.com'}/repos/${env.GITHUB_REPOSITORY}`;
	const api = async (path) => {
		const res = await fetchImpl(`${root}/${path}`, {
			headers: { authorization: `Bearer ${env.WAIT_TOKEN}`, accept: 'application/vnd.github+json' },
		});
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		return res.json();
	};
	const r = await wait(env, api);
	process.stdout.write(r.go ? `go: ${r.reason}\n` : `::warning::not going ahead: ${r.reason}\n`);
	if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `go=${r.go}\nreason=${r.reason.replace(/\s+/g, ' ')}\n`);
	if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `**wait-for-ci: ${r.go ? 'go' : 'no go'}**: ${r.reason}\n`);
	return r;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
	main().catch((e) => {
		process.stdout.write(`::error::wait-for-ci: ${e.message}\n`);
		process.exitCode = 1;
	});
}
