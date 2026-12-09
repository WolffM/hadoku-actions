import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { main, nextVersion, writeGitHead } from './next-version.mjs';

test('one patch above the registry newest, whatever package.json says', () => {
	assert.deepEqual(nextVersion('0.34.2', ['0.34.1', '0.34.302', '0.34.99']), {
		version: '0.34.303',
		newest: '0.34.302',
	});
	// Numeric, never lexical: 0.34.99 < 0.34.302.
	assert.equal(nextVersion('0.1.0', ['0.34.99', '0.34.302']).version, '0.34.303');
});

test('a committed version above the registry is published as it stands', () => {
	assert.equal(nextVersion('0.35.0', ['0.34.302']).version, '0.35.0');
	assert.equal(nextVersion('0.34.302', ['0.34.302']).version, '0.34.303');
});

test('never published: package.json as committed', () => {
	assert.deepEqual(nextVersion('1.0.0', null), { version: '1.0.0', newest: null });
});

test('prereleases and junk never seed the walk', () => {
	assert.equal(nextVersion('0.1.0', ['0.2.0', '9.0.0-beta.1', '[WARN] slow']).version, '0.2.1');
});

/** A package dir and a stand-in npm that answers from a script. */
function fixture(npmBody, version = '0.34.2') {
	const dir = mkdtempSync(join(tmpdir(), 'next-version-'));
	writeFileSync(
		join(dir, 'package.json'),
		`{\n  "name": "@wolffm/x",\n  "version": "${version}",\n  "private": false\n}\n`
	);
	const npm = join(dir, 'fake-npm');
	writeFileSync(npm, `#!/bin/sh\n${npmBody}\n`);
	chmodSync(npm, 0o755);
	const out = join(dir, 'out');
	writeFileSync(out, '');
	const env = { NEXT_VERSION_DIR: dir, NEXT_VERSION_NPM: npm, GITHUB_OUTPUT: out, GITHUB_SHA: 'c0ffee' };
	return { dir, env, out: () => readFileSync(out, 'utf8'), pkg: () => readFileSync(join(dir, 'package.json'), 'utf8') };
}

test('writes the version and the publishing commit into package.json, and nothing else', () => {
	const f = fixture(`case "$3" in versions) echo '["0.34.300","0.34.301"]';; *) echo deadbeef;; esac`);
	assert.equal(main(f.env), 0);
	assert.equal(
		f.pkg(),
		'{\n  "name": "@wolffm/x",\n  "version": "0.34.302",\n  "gitHead": "c0ffee",\n  "private": false\n}\n'
	);
	assert.match(f.out(), /^version=0\.34\.302$/m);
	assert.match(f.out(), /^published=false$/m);
});

test('one published version comes back as a bare string, not an array', () => {
	const f = fixture(`case "$3" in versions) echo '"1.2.3"';; *) echo deadbeef;; esac`, '1.0.0');
	main(f.env);
	assert.match(f.out(), /^version=1\.2\.4$/m);
});

test('a re-run of the commit that published the newest version publishes nothing new', () => {
	const f = fixture(`case "$3" in versions) echo '["0.34.300","0.34.301"]';; *) echo c0ffee;; esac`);
	main(f.env);
	assert.match(f.out(), /^version=0\.34\.301$/m);
	assert.match(f.out(), /^published=true$/m);
});

test('a 404 is "never published"; any other registry failure refuses to guess', () => {
	const fresh = fixture(`echo '{"error":{"code":"E404"}}'; exit 1`, '0.1.0');
	main(fresh.env);
	assert.match(fresh.out(), /^version=0\.1\.0$/m);

	const down = fixture(`echo '{"error":{"code":"E401"}}'; exit 1`);
	assert.throws(() => main(down.env), /E401.*refusing to guess/);
	assert.equal(down.out(), '');
	assert.match(down.pkg(), /"version": "0\.34\.2"/, 'package.json untouched');
});

test('pnpm publishes no gitHead of its own, so the next run of the same commit still reads as a re-run', () => {
	const f = fixture(`case "$3" in versions) echo '["0.34.300"]';; *) echo '';; esac`);
	main(f.env);
	assert.equal(JSON.parse(f.pkg()).gitHead, 'c0ffee');
});

test('a gitHead already in package.json is replaced, never duplicated', () => {
	const dir = mkdtempSync(join(tmpdir(), 'nv-'));
	const file = join(dir, 'package.json');
	writeFileSync(file, '{\n  "name": "@wolffm/x",\n  "version": "1.0.0",\n  "gitHead": "old"\n}\n');
	writeGitHead(file, 'new');
	assert.equal(readFileSync(file, 'utf8'), '{\n  "name": "@wolffm/x",\n  "version": "1.0.0",\n  "gitHead": "new"\n}\n');
});

test('version as the last field still yields valid JSON', () => {
	const dir = mkdtempSync(join(tmpdir(), 'nv-'));
	const file = join(dir, 'package.json');
	writeFileSync(file, '{\n  "name": "@wolffm/x",\n  "version": "1.0.0"\n}\n');
	writeGitHead(file, 'abc');
	assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { name: '@wolffm/x', version: '1.0.0', gitHead: 'abc' });
});

test('the commit is the checkout HEAD, not GITHUB_SHA (under workflow_run that is the branch head)', () => {
	const f = fixture(`case "$3" in versions) echo '["0.34.300"]';; *) echo '';; esac`);
	const git = (...a) => execFileSync('git', ['-C', f.dir, ...a], { encoding: 'utf8' }).trim();
	git('init', '-q');
	git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'built');
	const head = git('rev-parse', 'HEAD');
	main({ ...f.env, GITHUB_SHA: 'b0a7c0ffee' });
	assert.equal(JSON.parse(f.pkg()).gitHead, head);

	// A re-run is recognised by that commit too, whatever GITHUB_SHA says.
	const again = fixture(`case "$3" in versions) echo '["0.34.300"]';; *) echo ${head};; esac`);
	execFileSync('git', ['-C', again.dir, 'init', '-q']);
	execFileSync('git', ['-C', again.dir, 'fetch', '-q', f.dir, 'HEAD']);
	execFileSync('git', ['-C', again.dir, 'checkout', '-q', 'FETCH_HEAD']);
	main({ ...again.env, GITHUB_SHA: 'b0a7c0ffee' });
	assert.match(again.out(), /^published=true$/m);
});
