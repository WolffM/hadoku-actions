#!/usr/bin/env node
// Does <base> already carry the bump the bot just committed (HEAD)?
//
// A re-run of a run whose promote LANDED (2026-10-28: only its report-job step
// had failed) replays the bump from the dispatch's stale checkout and
// conflicts with its own commit, paging @here for nothing. Exit 0 when every
// @wolffm/* version the bot commit moved is at that version or newer on
// <base>:
//   - each versioned @wolffm/* range it changed in a manifest, against the
//     same manifest there;
//   - each @wolffm/* or @hadoku/* package whose newest version it moved in a
//     pnpm-lock.yaml, against the same lockfile there. A bump that leaves the
//     floors alone (keep-floors.mjs) commits nothing else.
// Nothing moved, or anything missing or older on <base>, is a real conflict
// (exit 1).
import { execFileSync } from 'node:child_process';

import { compare, newest, packageVersions } from './lockfile.mjs';

const base = process.argv[2];
if (!base) {
	console.error('usage: already-on.mjs <base-rev>');
	process.exit(2);
}
const show = (rev, file) => {
	try {
		return execFileSync('git', ['show', `${rev}:${file}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 256 * 1024 * 1024 });
	} catch {
		return null;
	}
};
const json = (text) => {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
};
const changed = execFileSync('git', ['diff', '--name-only', 'HEAD~1', 'HEAD'], { encoding: 'utf8' }).split('\n').filter(Boolean);
const ver = (r) => (String(r).match(/(\d+\.\d+\.\d+)/) || [])[1];

let checked = 0;
for (const f of changed.filter((p) => p.endsWith('package.json'))) {
	const mine = json(show('HEAD', f));
	const theirs = json(show(base, f));
	if (!mine || !theirs) process.exit(1);
	for (const field of ['dependencies', 'devDependencies']) {
		for (const [name, range] of Object.entries(mine[field] || {})) {
			if (!name.startsWith('@wolffm/')) continue;
			const want = ver(range);
			if (!want) continue;
			const have = ver((theirs[field] || {})[name] || '');
			if (!have || compare(have, want) < 0) process.exit(1);
			checked++;
		}
	}
}
for (const f of changed.filter((p) => p.endsWith('pnpm-lock.yaml'))) {
	const mine = show('HEAD', f);
	const theirs = show(base, f);
	if (mine === null || theirs === null) process.exit(1);
	const before = packageVersions(show('HEAD~1', f) ?? '');
	const there = packageVersions(theirs);
	for (const [name, versions] of packageVersions(mine)) {
		const want = newest(versions);
		const was = newest(before.get(name) ?? []);
		if (was !== null && compare(was, want) === 0) continue;
		const have = newest(there.get(name) ?? []);
		if (have === null || compare(have, want) < 0) process.exit(1);
		checked++;
	}
}
process.exit(checked ? 0 : 1);
