// The floors a bump keeps, the ones it must still move, and the lockfile
// reader everything now asks instead of the manifest.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { admits, floorOf, kept, restore, snapshot } from './keep-floors.mjs';
import { compare, importers, newest, packageVersions, resolvedVersion } from './lockfile.mjs';

test('a caret or tilde range is a floor; an exact pin and anything else is not', () => {
	assert.deepEqual(floorOf('^5.14.24'), { op: '^', version: [5, 14, 24] });
	assert.deepEqual(floorOf('~1.2.3'), { op: '~', version: [1, 2, 3] });
	assert.deepEqual(floorOf('npm:@hadoku/themes@^5.14.24'), { op: '^', version: [5, 14, 24] });
	for (const spec of ['5.14.24', 'npm:@hadoku/themes@5.14.24', '>=5.14.24', '*', 'workspace:*', '^5.14', 'latest']) {
		assert.equal(floorOf(spec), null, spec);
	}
});

test('admits follows caret and tilde semantics, zero majors included', () => {
	assert.equal(admits('^5.14.24', '5.14.25'), true);
	assert.equal(admits('^5.14.24', '5.20.0'), true);
	assert.equal(admits('^5.14.24', '5.14.23'), false);
	assert.equal(admits('^5.14.24', '6.0.0'), false);
	assert.equal(admits('^0.1.341', '0.1.343'), true);
	assert.equal(admits('^0.1.341', '0.2.0'), false);
	assert.equal(admits('^0.0.3', '0.0.3'), true);
	assert.equal(admits('^0.0.3', '0.0.4'), false);
	assert.equal(admits('~1.2.3', '1.2.9'), true);
	assert.equal(admits('~1.2.3', '1.3.0'), false);
	assert.equal(admits('npm:@hadoku/themes@^5.14.24', '5.14.26'), true);
	assert.equal(admits('5.14.24', '5.14.24'), false);
	assert.equal(admits('^5.14.24', '5.14.25-rc.1'), false);
});

const published = (deps, extra = {}) => ({ name: '@wolffm/demo', version: '1.0.0', dependencies: deps, ...extra });

test('a ratcheted floor in a published package goes back; nothing else does', () => {
	const before = published(
		{ '@wolffm/themes': '^5.14.24', '@wolffm/logger': '1.4.5', '@wolffm/kernel': '^1.9.0', react: '^19.0.0' },
		{ devDependencies: { '@wolffm/e2e': '^2.0.0' }, peerDependencies: { '@wolffm/prefs': '~1.2.5' } }
	);
	const after = published(
		// themes: only the floor moved. logger: an exact pin. kernel: a new major. react: not ours.
		{ '@wolffm/themes': '^5.14.25', '@wolffm/logger': '1.4.6', '@wolffm/kernel': '^2.0.0', react: '^19.1.0' },
		{ devDependencies: { '@wolffm/e2e': '^2.0.1' }, peerDependencies: { '@wolffm/prefs': '~1.2.6' } }
	);
	assert.deepEqual(kept(before, after), [
		{ field: 'dependencies', name: '@wolffm/themes', from: '^5.14.25', to: '^5.14.24' },
		{ field: 'peerDependencies', name: '@wolffm/prefs', from: '~1.2.6', to: '~1.2.5' },
	]);
});

test('a private manifest keeps what the update wrote', () => {
	const before = published({ '@wolffm/themes': '^5.14.24' }, { private: true });
	const after = published({ '@wolffm/themes': '^5.14.25' }, { private: true });
	assert.deepEqual(kept(before, after), []);
});

test('an aliased floor goes back, and a changed alias or operator does not', () => {
	const alias = (spec) => published({ '@wolffm/themes': spec });
	assert.equal(kept(alias('npm:@hadoku/themes@^5.14.24'), alias('npm:@hadoku/themes@^5.14.26')).length, 1);
	assert.equal(kept(alias('npm:@hadoku/themes@^5.14.24'), alias('^5.14.26')).length, 0);
	assert.equal(kept(alias('^5.14.24'), alias('~5.14.26')).length, 0);
	assert.equal(kept(alias('^5.14.24'), alias('5.14.26')).length, 0);
});

test('snapshot and restore on a real tree: the kept manifest is byte-identical', () => {
	const dir = mkdtempSync(join(tmpdir(), 'keep-floors-'));
	const cwd = process.cwd();
	try {
		process.chdir(dir);
		execFileSync('git', ['init', '-q', '.']);
		// Tabs, and a trailing blank line: a rewrite would not reproduce either.
		const lib = '{\n\t"name": "@wolffm/lib",\n\t"version": "1.0.0",\n\t"dependencies": {\n\t\t"@wolffm/themes": "^5.14.24"\n\t}\n}\n\n';
		const app = `${JSON.stringify(published({ '@wolffm/themes': '^5.14.24' }, { private: true }), null, 2)}\n`;
		const mixed = `${JSON.stringify(published({ '@wolffm/themes': '^5.14.24', '@wolffm/logger': '1.4.5' }), null, 4)}\n`;
		execFileSync('mkdir', ['-p', 'packages/lib', 'apps/app', 'packages/mixed']);
		writeFileSync('packages/lib/package.json', lib);
		writeFileSync('apps/app/package.json', app);
		writeFileSync('packages/mixed/package.json', mixed);
		execFileSync('git', ['add', '-A']);
		snapshot(join(dir, 'snap.json'));
		// The update: every floor and pin moves.
		for (const f of ['packages/lib/package.json', 'apps/app/package.json', 'packages/mixed/package.json']) {
			writeFileSync(f, readFileSync(f, 'utf8').replace('^5.14.24', '^5.14.25').replace('1.4.5', '1.4.6'));
		}
		const lines = [];
		assert.equal(restore(join(dir, 'snap.json'), (l) => lines.push(l)), 2);
		assert.equal(readFileSync('packages/lib/package.json', 'utf8'), lib);
		assert.equal(readFileSync('apps/app/package.json', 'utf8'), app.replace('^5.14.24', '^5.14.25'));
		// The pin moved, so the file changes, in the indent it had.
		assert.equal(readFileSync('packages/mixed/package.json', 'utf8'), mixed.replace('1.4.5', '1.4.6'));
		assert.match(lines[0], /packages\/lib\/package\.json: @wolffm\/themes \^5\.14\.25 -> \^5\.14\.24/);
	} finally {
		process.chdir(cwd);
		rmSync(dir, { recursive: true, force: true });
	}
});

const LOCK = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true

importers:

  .:
    devDependencies:
      '@wolffm/themes':
        specifier: ^5.14.24
        version: 5.14.26(react@19.2.0)
      typescript:
        specifier: ^5.9.0
        version: 5.9.3

  apps/ui:
    dependencies:
      '@wolffm/rooms-protocol':
        specifier: workspace:*
        version: link:../../packages/rooms-protocol
      '@wolffm/themes':
        specifier: npm:@hadoku/themes@^5.14.24
        version: '@hadoku/themes@5.14.26(react@19.2.0)'

packages:

  '@hadoku/themes@5.14.26':
    resolution: {integrity: sha512-a}

  '@wolffm/themes@5.14.25':
    resolution: {integrity: sha512-b}

  '@wolffm/themes@5.14.26(react@19.2.0)':
    resolution: {integrity: sha512-c}

  typescript@5.9.3:
    resolution: {integrity: sha512-d}

snapshots:

  '@wolffm/themes@9.9.9': {}
`;

test('the lockfile reader: importers, aliases, links and package versions', () => {
	assert.equal(resolvedVersion('5.14.26(react@19.2.0)'), '5.14.26');
	assert.equal(resolvedVersion("'@hadoku/themes@5.14.26(react@19.2.0)'"), '5.14.26');
	assert.equal(resolvedVersion('link:../../packages/x'), null);
	const imp = importers(LOCK);
	assert.deepEqual([...imp.keys()], ['.', 'apps/ui']);
	assert.deepEqual(imp.get('.').get('devDependencies/@wolffm/themes'), { specifier: '^5.14.24', version: '5.14.26' });
	assert.deepEqual(imp.get('apps/ui').get('dependencies/@wolffm/themes'), {
		specifier: 'npm:@hadoku/themes@^5.14.24',
		version: '5.14.26',
	});
	assert.equal(imp.get('apps/ui').get('dependencies/@wolffm/rooms-protocol').version, null);
	// `snapshots:` repeats the names and is not read.
	assert.deepEqual([...packageVersions(LOCK)], [
		['@hadoku/themes', ['5.14.26']],
		['@wolffm/themes', ['5.14.25', '5.14.26']],
	]);
	assert.equal(newest(['5.14.25', '5.14.26', '5.9.99']), '5.14.26');
	assert.equal(newest([]), null);
	assert.equal(compare('5.14.26', '5.14.3'), 1);
});
