#!/usr/bin/env node
// A bump moves the lockfile, and a manifest only where it must.
//
// `pnpm update @wolffm/x@1.2.4` rewrites every `^1.2.3` it finds to `^1.2.4`.
// In a package that is itself PUBLISHED that is a change to what it ships: its
// next tarball's manifest differs from the registry's, publish-gate cannot
// call it equal, and it republishes with nothing else changed. Measured over
// the week to 2026-12-08 that was the largest single cause of the fleet's bump
// traffic: 54 of watchparty's 74 bumps, 42 of hadoku_site's 180, 17 of
// bomberman's 81 carried nothing but a moved floor (hadoku_site#623).
// A `^` or `~` range is a floor: it moves when code needs the newer API, and a
// person moves it.
//
// So, around the update: `snapshot` keeps every tracked manifest as it was,
// and `restore` puts back each runtime `^`/`~` range on an @wolffm/* package,
// in a manifest that is not `private`, that the update rewrote to a version
// the old range already admits. Exact pins, devDependencies, private
// manifests and a range the new version is outside of (a new major) keep what
// pnpm wrote. The caller then relocks (`pnpm install --lockfile-only`), which
// keeps the new resolution under the old specifier (measured on pnpm 11.5.0,
// a real watchparty bump: specifier ^0.1.341, version 0.1.343).
//
//   node keep-floors.mjs snapshot <file>
//   node keep-floors.mjs restore <file>     prints the number of ranges put back
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';

const RUNTIME = ['dependencies', 'peerDependencies', 'optionalDependencies'];

/** `^1.2.3`, `~1.2.3` or either behind an `npm:` alias -> { op, version }, else null. */
export function floorOf(spec) {
	const m = String(spec).match(/^(?:npm:@?[^@]+@)?([\^~])(\d+)\.(\d+)\.(\d+)$/);
	return m ? { op: m[1], version: [Number(m[2]), Number(m[3]), Number(m[4])] } : null;
}

/** Does the range `spec` (a `^` or `~` floor) admit the plain version `version`? */
export function admits(spec, version) {
	const floor = floorOf(spec);
	const v = (String(version).match(/^(\d+)\.(\d+)\.(\d+)$/) || []).slice(1).map(Number);
	if (!floor || v.length !== 3) return false;
	const [a, b, c] = floor.version;
	const atLeast = v[0] !== a ? v[0] > a : v[1] !== b ? v[1] > b : v[2] >= c;
	if (!atLeast) return false;
	if (floor.op === '~') return v[0] === a && v[1] === b;
	if (a > 0) return v[0] === a;
	if (b > 0) return v[0] === 0 && v[1] === b;
	return v[0] === 0 && v[1] === 0 && v[2] === c;
}

/**
 * The ranges to put back in one manifest: [{ field, name, from, to }], where
 * `from` is what the update wrote and `to` is the range it had.
 */
export function kept(before, after) {
	if (after.private === true) return [];
	const out = [];
	for (const field of RUNTIME) {
		for (const [name, was] of Object.entries(before[field] ?? {})) {
			const now = after[field]?.[name];
			if (!name.startsWith('@wolffm/') || now === undefined || now === was) continue;
			const target = (String(now).match(/(\d+\.\d+\.\d+)$/) || [])[1];
			// Same operator and alias on both sides, so only the floor moved.
			const shape = (s) => String(s).replace(/\d+\.\d+\.\d+$/, '');
			if (floorOf(was) && floorOf(now) && shape(was) === shape(now) && admits(was, target)) {
				out.push({ field, name, from: now, to: was });
			}
		}
	}
	return out;
}

const manifests = () =>
	execFileSync('git', ['ls-files', '*package.json'], { encoding: 'utf8' })
		.split('\n')
		.filter((m) => m && !m.includes('node_modules'));

export function snapshot(file) {
	const out = {};
	for (const m of manifests()) out[m] = readFileSync(m, 'utf8');
	writeFileSync(file, JSON.stringify(out));
}

export function restore(file, log = console.error) {
	const before = JSON.parse(readFileSync(file, 'utf8'));
	let count = 0;
	for (const [m, text] of Object.entries(before)) {
		let was, now, raw;
		try {
			was = JSON.parse(text);
			raw = readFileSync(m, 'utf8');
			now = JSON.parse(raw);
		} catch {
			continue;
		}
		const back = kept(was, now);
		if (!back.length) continue;
		for (const { field, name, from, to } of back) {
			log(`${m}: ${name} ${from} -> ${to} (a published package's floor stays; the lockfile carries the bump)`);
			now[field][name] = to;
		}
		count += back.length;
		// Nothing else moved in this manifest: its own bytes, so the commit
		// does not touch it. Otherwise pnpm's layout, as pnpm left it.
		const indent = (raw.match(/^([ \t]+)"/m) || [])[1] ?? '  ';
		writeFileSync(m, isDeepStrictEqual(was, now) ? text : `${JSON.stringify(now, null, indent)}\n`);
	}
	return count;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
	const [verb, file] = process.argv.slice(2);
	if (verb === 'snapshot' && file) snapshot(file);
	else if (verb === 'restore' && file) console.log(restore(file));
	else {
		console.error('usage: keep-floors.mjs snapshot|restore <file>');
		process.exit(2);
	}
}
