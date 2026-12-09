#!/usr/bin/env node
// What has a publish to cover: the commit to publish, and the commit to diff
// it from.
//
// A publish used to run on its own push, beside CI, so a red commit shipped as
// fast as a green one. The fleet CI standard (hadoku_site
// docs/operations/CI_STANDARD.md, decided 2026-12-09) moves every publish
// behind CI: it runs on `workflow_run` of CI, as a deploy does. That takes
// away the two things a publish's change check was built on:
//
//   - `github.event.before`, the tip before the push. A workflow_run has no
//     push, and CI keeps one pending run per ref, so one green run can stand
//     for several pushes.
//   - "the last commit a publish succeeded on", read from this workflow's own
//     runs. A workflow_run run's head_sha is the branch head when the run was
//     created, not the commit it published (hadoku-cardtable, 2026-10-07:
//     the run that dispatched 5c401c8 carried b79e398).
//
// The registry already says what was last shipped: npm records the publishing
// commit as each version's gitHead (next-version writes it for pnpm). So the
// base is the newest version's gitHead. With several packages it is the oldest
// of theirs, so no package's change falls outside the range. A gate skip leaves
// the newest's gitHead where it was, so the next run diffs from there again:
// nothing a skipped run held back can strand.
//
// WHEN IN DOUBT, PUBLISH EVERYTHING. A gitHead that is missing, unreadable, or
// not in this branch's history (a rewrite, a shallow clone) sets publish_all,
// and the caller's change checks then let every package through to
// publish-gate, which ships only what differs from the registry. So does a
// package the registry has never seen. `workflow_dispatch` is the operator's
// "publish now" and always sets it.
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { checkoutHead, nextVersion, readGitHead, readPublished } from '../next-version/next-version.mjs';

const SHA = /^[0-9a-f]{40}$/;

function git(cwd, ...args) {
	return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

function gitOk(cwd, ...args) {
	try {
		git(cwd, ...args);
		return true;
	} catch {
		return false;
	}
}

/**
 * @param {{ dirs: string[], event: string, cwd: string,
 *           registry: (name: string, committed: string, dir: string) => { newest: string | null, gitHead: string } }} input
 * @returns {{ sha: string, base: string, publishAll: boolean, reason: string }}
 */
export function decide({ dirs, event, cwd, registry }) {
	const sha = checkoutHead(cwd);
	if (!SHA.test(sha)) throw new Error(`${cwd} is not a git checkout`);
	// The parent, for a caller that still diffs when everything is published.
	const parent = gitOk(cwd, 'cat-file', '-e', `${sha}~1^{commit}`) ? git(cwd, 'rev-parse', `${sha}~1`) : sha;
	const all = (reason) => ({ sha, base: parent, publishAll: true, reason });

	if (event === 'workflow_dispatch') return all('manual dispatch: every package goes to the gate');

	const bases = [];
	for (const dir of dirs) {
		const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
		const { newest, gitHead } = registry(pkg.name, pkg.version, dir);
		if (!newest) return all(`${pkg.name} has never been published`);
		if (!SHA.test(gitHead)) return all(`${pkg.name}@${newest} records no commit (gitHead '${gitHead}')`);
		if (!gitOk(cwd, 'cat-file', '-e', `${gitHead}^{commit}`) || !gitOk(cwd, 'merge-base', '--is-ancestor', gitHead, sha)) {
			return all(`${pkg.name}@${newest} was published from ${gitHead.slice(0, 7)}, which is not in this checkout's history`);
		}
		bases.push({ name: `${pkg.name}@${newest}`, gitHead });
	}
	if (!bases.length) return all('no package to read');

	// The oldest: one every other base descends from. On a merged history
	// there may be none, and their merge base covers them all.
	const oldest =
		bases.find((b) => bases.every((o) => gitOk(cwd, 'merge-base', '--is-ancestor', b.gitHead, o.gitHead))) ?? null;
	const base = oldest ? oldest.gitHead : git(cwd, 'merge-base', '--octopus', ...bases.map((b) => b.gitHead));
	const from = oldest ? `${oldest.name} (${base.slice(0, 7)})` : `the merge base of ${bases.map((b) => b.name).join(', ')}`;
	return { sha, base, publishAll: false, reason: `since ${from}` };
}

export function main(env = process.env) {
	const dirs = (env.PUBLISH_RANGE_DIRS || '.')
		.split('\n')
		.map((s) => s.trim())
		.filter(Boolean);
	const npm = env.PUBLISH_RANGE_NPM || 'npm';
	const registry = (name, committed, dir) => {
		// An unreadable registry throws here, as next-version does: never guess.
		const { newest } = nextVersion(committed, readPublished(name, npm, dir));
		return { newest, gitHead: newest ? readGitHead(name, newest, npm, dir) : '' };
	};
	const r = decide({ dirs, event: env.PUBLISH_RANGE_EVENT || env.GITHUB_EVENT_NAME, cwd: env.PUBLISH_RANGE_CWD || '.', registry });
	process.stdout.write(
		`${r.publishAll ? 'publish all' : `diff ${r.base.slice(0, 7)}..${r.sha.slice(0, 7)}`}: ${r.reason}\n`
	);
	if (env.GITHUB_OUTPUT) {
		appendFileSync(
			env.GITHUB_OUTPUT,
			`sha=${r.sha}\nbase=${r.base}\npublish_all=${r.publishAll}\nreason=${r.reason.replace(/\s+/g, ' ')}\n`
		);
	}
	if (!r.publishAll && env.GITHUB_STEP_SUMMARY) {
		appendFileSync(env.GITHUB_STEP_SUMMARY, `**publish-range**: \`${r.base.slice(0, 7)}..${r.sha.slice(0, 7)}\`, ${r.reason}\n`);
	}
	return r;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
	try {
		main();
	} catch (e) {
		process.stdout.write(`::error::publish-range: ${e.message}\n`);
		process.exitCode = 1;
	}
}
