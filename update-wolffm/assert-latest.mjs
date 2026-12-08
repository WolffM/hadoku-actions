#!/usr/bin/env node
// Is every @wolffm/* dependency on the registry's newest version?
//
// "On" is what the LOCKFILE resolves, since a published package's `^` floor no
// longer moves with a bump (keep-floors.mjs): `^5.14.24` resolving 5.14.26 is
// at latest. A manifest no lockfile covers (not a workspace member) is judged
// by the version its range names, as before.
//
// A release published WHILE the job ran is not drift: its publish dispatched
// its own run, which bumps it. Failing on it paged @here three times for one
// burst on 2026-10-23 (#1). It is forgiven only when nothing newer than the
// resolved version existed before the update resolved, and the publish times
// come from the registry; anything missing is stale.
//
// Env: RESOLVED_AT, when "latest" was read (the mirror step, once, before any
// waiting), and NODE_AUTH_TOKEN for the registry.
import { execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

import { importers } from './lockfile.mjs';

// Registry metadata lags a publish by seconds, so a release that landed just
// before the update may not have been seen by it. It dispatched its own run
// all the same. No timestamp forgives nothing.
const forgiveAfter = /^\d+$/.test(process.env.RESOLVED_AT || '') ? Number(process.env.RESOLVED_AT) * 1000 - 120 * 1000 : NaN;
const semver = (v) => (String(v).match(/^(\d+)\.(\d+)\.(\d+)$/) || []).slice(1).map(Number);
const newer = (a, b) => {
	const x = semver(a);
	const y = semver(b);
	if (x.length !== 3 || y.length !== 3) return false;
	for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
	return false;
};

// The importers of the lockfile that covers a manifest: the nearest
// pnpm-lock.yaml at or above it.
const locks = new Map();
function resolvedBy(manifest, field, name) {
	for (let dir = dirname(manifest); ; dir = dirname(dir)) {
		const lock = join(dir, 'pnpm-lock.yaml');
		if (existsSync(lock)) {
			if (!locks.has(lock)) locks.set(lock, importers(readFileSync(lock, 'utf8')));
			const importer = relative(dir, dirname(manifest)) || '.';
			return locks.get(lock).get(importer)?.get(`${field}/${name}`)?.version ?? null;
		}
		if (dir === '.' || dir === '/' || dir === dirname(dir)) return null;
	}
}

const seen = new Set();
const stale = [];
const unchecked = [];
const midRun = [];
const manifests = execSync('git ls-files "*package.json"').toString().trim().split('\n');
for (const m of manifests) {
	if (!m || m.includes('node_modules')) continue;
	let pkg;
	try {
		pkg = JSON.parse(readFileSync(m, 'utf8'));
	} catch {
		continue;
	}
	for (const field of ['dependencies', 'devDependencies']) {
		for (const [name, range] of Object.entries(pkg[field] || {})) {
			if (!name.startsWith('@wolffm/')) continue;
			// workspace: and * are not version claims: nothing to compare.
			const r = String(range);
			if (r.startsWith('workspace:') || r === '*') continue;
			// Key by FIELD too, not just name+manifest: a package can sit in
			// BOTH dependencies and devDependencies of one file with DIFFERENT
			// ranges, and deduping by name alone checked whichever came first
			// and silently skipped the stale one.
			const key = `${name}@${m}#${field}`;
			if (seen.has(key)) continue;
			seen.add(key);
			// An @hadoku/* alias resolves from npmjs, which lags GitHub
			// Packages by minutes: judged against GitHub Packages it read as
			// stale while npmjs did not have the newer release yet
			// (cardtable, 2026-11-03 and 11-05). Read where it resolves.
			const alias = r.match(/^npm:(@hadoku\/[^@]+)@/);
			const [spec, registry] = alias ? [alias[1], 'https://registry.npmjs.org'] : [name, 'https://npm.pkg.github.com'];
			let latest;
			let times;
			try {
				const info = JSON.parse(
					execSync(`npm view ${spec} version time --json --registry=${registry}`, { stdio: ['ignore', 'pipe', 'ignore'] }).toString()
				);
				latest = info.version;
				times = info.time || {};
			} catch {
				// NOT `continue` alone. An unreachable registry is
				// indistinguishable from "at latest" if it is skipped, so a 401
				// here used to make the whole step report success while
				// checking nothing, which is exactly what it did wherever the
				// .npmrc was not in this step's working directory.
				unchecked.push(`${name} in ${m}: could not read the registry`);
				continue;
			}
			const have = resolvedBy(m, field, name) ?? (r.match(/(\d+\.\d+\.\d+)/) || [])[1];
			if (have && latest && have !== latest) {
				const publishedMidRun = Date.parse(times[latest]) >= forgiveAfter;
				const missedBefore = Object.keys(times).filter((v) => newer(v, have) && !(Date.parse(times[v]) >= forgiveAfter));
				if (publishedMidRun && !missedBefore.length) {
					midRun.push(`${name} in ${m}: on ${have} (declares ${r}), ${latest} was published at ${times[latest]}, after this run resolved; its own dispatch bumps it`);
				} else {
					stale.push(`${name} in ${m}: on ${have} (declares ${r}), latest is ${latest}`);
				}
			}
		}
	}
}
for (const s of midRun) console.log(`::notice::${s}`);
if (unchecked.length) {
	for (const u of unchecked) console.log(`::error::${u}`);
	console.error(`\n${unchecked.length} @wolffm package(s) could not be checked at all.`);
	console.error('Usually the .npmrc is not in this step working directory.');
	process.exit(1);
}
if (stale.length) {
	for (const s of stale) console.log(`::error::${s}`);
	console.error(`\n${stale.length} @wolffm dependency/ies are not at latest.`);
	console.error('Every @wolffm package must track the newest version, majors included.');
	console.error('If a major needs code changes, make them: do not pin back.');
	process.exit(1);
}
console.log('All @wolffm dependencies are at latest.');
