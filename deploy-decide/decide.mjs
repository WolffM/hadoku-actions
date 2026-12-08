#!/usr/bin/env node
// Should this run deploy, and which commit?
//
// Every fleet repo that restarts a service used to answer "yes, github.sha" on
// every push: in parallel with CI, so a red build went live as fast as a green
// one, and for every bot dependency bump, so watchparty restarted
// production 73 times and bomberman 79 times in the week to 2026-12-08
// for commits that changed nothing either serves (hadoku_site#623).
// hadoku-cardtable's redeploy.yml had the right answer since 2026-10-03, and
// this is that `decide` job as one action instead of a copy per repo:
//
//   1. Only the commit CI passed. Under `workflow_run`, github.sha is the
//      default branch's head when the run was created, not the commit CI
//      tested: the answer is workflow_run.head_sha, and nothing deploys for a
//      CI that did not succeed, ran for a pull request, or ran in a fork.
//   2. Only when something servable changed since the last deploy this
//      workflow asked for. Not since the parent commit: CI keeps one pending
//      run per ref, so a code push followed by a docs push can collapse into
//      one green run on the docs commit. The last deploy is the newest
//      `<record>-<sha>` artifact on this workflow's runs, which
//      deploy-decide/record uploads after the dispatch succeeded. Never a
//      run's head_sha: for a workflow_run that is the branch head at creation
//      (cardtable, 2026-10-07: the run that dispatched 5c401c8 carried
//      b79e398, so b79e398's own run read "nothing new" and every landing
//      after it sat undeployed).
//
// A `workflow_dispatch` is the operator's override and deploys github.sha with
// no gate. Any other event (a push-triggered workflow whose deploy job
// `needs:` its tests) is judged on github.sha by rule 2 alone.
//
// WHEN IN DOUBT, DEPLOY. No record found, a diverged history, more files than
// the compare API lists, or an API answer this cannot read: deploy. A spare
// restart costs a restart; a skipped one leaves the old build serving with
// every run green.
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** One glob as a RegExp over a whole path: `**` crosses directories, `*` and `?` do not. */
export function globToRegExp(glob) {
	let re = '';
	for (let i = 0; i < glob.length; i++) {
		const c = glob[i];
		if (c === '*' && glob[i + 1] === '*') {
			if (glob[i + 2] === '/') {
				re += '(?:.*/)?';
				i += 2;
			} else {
				re += '.*';
				i += 1;
			}
		} else if (c === '*') re += '[^/]*';
		else if (c === '?') re += '[^/]';
		else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
	}
	return new RegExp(`^${re}$`);
}

const lines = (s) =>
	String(s ?? '')
		.split('\n')
		.map((l) => l.trim())
		.filter(Boolean);

/** The changed paths that count: inside `paths` when any are given, and outside `ignore`. */
export function servable(files, { paths = [], ignore = [] }) {
	const within = paths.map(globToRegExp);
	const without = ignore.map(globToRegExp);
	return files.filter((f) => (!within.length || within.some((r) => r.test(f))) && !without.some((r) => r.test(f)));
}

/**
 * @param {object} env  the action's env (see action.yml)
 * @param {(path: string) => Promise<any>} api  GET a path under this repo's API root, parsed
 * @returns {Promise<{ deploy: boolean, sha: string, reason: string, last: string }>}
 */
export async function decide(env, api) {
	const event = env.DEPLOY_EVENT;
	if (event === 'workflow_dispatch') {
		return { deploy: true, sha: env.GITHUB_SHA, last: '', reason: 'manual dispatch: deploying with no gate' };
	}
	let sha = env.GITHUB_SHA;
	if (event === 'workflow_run') {
		sha = env.DEPLOY_CI_SHA;
		const no = (reason) => ({ deploy: false, sha: sha ?? '', last: '', reason });
		if (env.DEPLOY_CI_CONCLUSION !== 'success') return no(`CI concluded ${env.DEPLOY_CI_CONCLUSION || 'nothing'}: only a green CI deploys`);
		if (env.DEPLOY_CI_EVENT === 'pull_request') return no('CI ran for a pull request');
		if (env.DEPLOY_CI_REPO !== env.GITHUB_REPOSITORY) return no(`CI ran in ${env.DEPLOY_CI_REPO || 'another repository'}`);
		if (!/^[0-9a-f]{40}$/.test(sha ?? '')) return no('the CI run names no commit');
	}
	const record = env.DEPLOY_RECORD || 'dispatched';
	const yes = (reason, last = '') => ({ deploy: true, sha, last, reason });

	// The newest run of this workflow that recorded a dispatch.
	let last = '';
	try {
		const runs = await api(
			`actions/workflows/${encodeURIComponent(env.DEPLOY_WORKFLOW)}/runs?branch=${encodeURIComponent(env.DEPLOY_BRANCH)}&status=completed&per_page=50`
		);
		for (const run of runs.workflow_runs ?? []) {
			const { artifacts = [] } = await api(`actions/runs/${run.id}/artifacts?per_page=100`);
			const hit = artifacts.map((a) => a.name).find((n) => n.startsWith(`${record}-`) && /^[0-9a-f]{40}$/.test(n.slice(record.length + 1)));
			if (hit) {
				last = hit.slice(record.length + 1);
				break;
			}
		}
	} catch (e) {
		return yes(`could not read this workflow's earlier runs (${e.message}): deploying`);
	}
	if (!last) return yes(`no earlier ${record}-<sha> record in this workflow's last 50 runs: deploying`);
	if (last === sha) return { deploy: false, sha, last, reason: `${sha.slice(0, 7)} is what was last deployed` };

	let cmp;
	try {
		cmp = await api(`compare/${last}...${sha}`);
	} catch (e) {
		return yes(`could not compare ${last.slice(0, 7)}...${sha.slice(0, 7)} (${e.message}): deploying`, last);
	}
	if (cmp.status === 'identical' || cmp.status === 'behind') {
		return { deploy: false, sha, last, reason: `nothing new since ${last.slice(0, 7)} was deployed (${cmp.status})` };
	}
	const files = cmp.files ?? [];
	// Diverged history, or more files than the compare API lists: deploy rather than guess.
	if (cmp.status !== 'ahead') return yes(`history ${cmp.status ?? 'unreadable'} since ${last.slice(0, 7)}: deploying`, last);
	if (files.length >= 300) return yes(`${files.length}+ files changed since ${last.slice(0, 7)}, more than the compare lists: deploying`, last);
	const names = files.flatMap((f) => [f.filename, f.previous_filename].filter(Boolean));
	const hits = servable(names, { paths: lines(env.DEPLOY_PATHS), ignore: lines(env.DEPLOY_IGNORE) });
	if (hits.length) {
		const shown = hits.slice(0, 5).join(', ') + (hits.length > 5 ? `, and ${hits.length - 5} more` : '');
		return yes(`changed since ${last.slice(0, 7)}: ${shown}`, last);
	}
	return { deploy: false, sha, last, reason: `nothing servable changed since ${last.slice(0, 7)} (${files.length} file(s), none of them served)` };
}

export async function main(env = process.env, fetchImpl = fetch) {
	const root = `${env.DEPLOY_API || env.GITHUB_API_URL || 'https://api.github.com'}/repos/${env.GITHUB_REPOSITORY}`;
	const api = async (path) => {
		const res = await fetchImpl(`${root}/${path}`, {
			headers: { authorization: `Bearer ${env.DEPLOY_TOKEN}`, accept: 'application/vnd.github+json' },
		});
		if (!res.ok) throw new Error(`HTTP ${res.status} on ${path.split('?')[0]}`);
		return res.json();
	};
	const result = await decide(env, api);
	console.log(`${result.deploy ? 'deploy' : 'no deploy'}: ${result.reason}`);
	if (env.GITHUB_OUTPUT) {
		appendFileSync(
			env.GITHUB_OUTPUT,
			`deploy=${result.deploy}\nsha=${result.sha}\nlast=${result.last}\nreason=${result.reason.replace(/\s+/g, ' ')}\n`
		);
	}
	if (env.GITHUB_STEP_SUMMARY) {
		appendFileSync(env.GITHUB_STEP_SUMMARY, `**deploy-decide: ${result.deploy ? 'deploy' : 'no deploy'}** of \`${result.sha.slice(0, 7)}\`: ${result.reason}\n`);
	}
	return result;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
	main().catch((e) => {
		// An API this cannot read already answered "deploy" above. This is a
		// fault in the step itself: fail it, so the run is red and reported,
		// rather than skip a deploy without saying so.
		console.log(`::error::deploy-decide: ${e.message}`);
		process.exitCode = 1;
	});
}
