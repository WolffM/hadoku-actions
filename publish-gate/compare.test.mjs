// Every rule that lets a difference through has a case here, and so does every
// way a real change could hide behind one. The false-equal cases matter most:
// an equal verdict skips a publish.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { canonical, collapseHash, compareTarballs, readTarball, stampPattern } from './compare.mjs';

const SHA_A = '38ddd15916cce904c43620666cdaf2180573f36c';
const SHA_B = 'fa5691c9d19f07c04e900110cdce8a407477bcb7';

const manifest = (version, gitHead, extra = {}) =>
	JSON.stringify({
		name: '@wolffm/demo',
		version,
		gitHead,
		main: './dist/index.js',
		dependencies: { '@wolffm/logger': '^1.4.5' },
		devDependencies: { '@wolffm/themes': '5.14.17' },
		scripts: { build: 'vite build' },
		...extra,
	});

/** Map<path, Buffer> straight from an object, as readTarball returns. */
const tree = (files) => new Map(Object.entries(files).map(([k, v]) => [`package/${k}`, Buffer.from(v)]));

const OPTS = { prevVersion: '1.9.92', nextVersion: '1.9.93', sha: SHA_B, prevGitHead: SHA_A };

const base = (version, gitHead) => ({
	'package.json': manifest(version, gitHead),
	'dist/index.js': 'export const x = 1;',
});

test('identical files with only version, gitHead and devDependencies moved are equal', () => {
	const prev = tree(base('1.9.92', SHA_A));
	const next = tree({
		...base('1.9.93', SHA_B),
		'package.json': manifest('1.9.93', SHA_B, { devDependencies: { '@wolffm/themes': '5.14.18' } }),
	});
	assert.deepEqual(compareTarballs(prev, next, OPTS), { equal: true, reason: 'equal' });
});

test('a code change is not equal', () => {
	const prev = tree(base('1.9.92', SHA_A));
	const next = tree({ ...base('1.9.93', SHA_B), 'dist/index.js': 'export const x = 2;' });
	assert.deepEqual(compareTarballs(prev, next, OPTS), { equal: false, reason: 'changed package/dist/index.js' });
});

test('a runtime dependency change is not equal', () => {
	const prev = tree(base('1.9.92', SHA_A));
	const next = tree({
		...base('1.9.93', SHA_B),
		'package.json': manifest('1.9.93', SHA_B, { dependencies: { '@wolffm/logger': '^1.4.6' } }),
	});
	assert.equal(compareTarballs(prev, next, OPTS).reason, 'manifest differs');
});

test('nested manifest fields are compared, not dropped', () => {
	// JSON.stringify with a key list filters nested keys too; that would make
	// every dependency map compare as {} and this case come out equal.
	const prev = tree(base('1.9.92', SHA_A));
	const next = tree({
		...base('1.9.93', SHA_B),
		'package.json': manifest('1.9.93', SHA_B, { exports: { '.': './dist/other.js' } }),
	});
	assert.equal(compareTarballs(prev, next, OPTS).equal, false);
	assert.equal(canonical({ b: { y: 1, x: 2 }, a: [3] }), '{"a":[3],"b":{"x":2,"y":1}}');
});

test('an added install hook is not equal; other scripts are ignored', () => {
	const prev = tree(base('1.9.92', SHA_A));
	const hook = tree({
		...base('1.9.93', SHA_B),
		'package.json': manifest('1.9.93', SHA_B, { scripts: { build: 'vite build', postinstall: 'node x.js' } }),
	});
	assert.equal(compareTarballs(prev, hook, OPTS).equal, false);
	const lint = tree({
		...base('1.9.93', SHA_B),
		'package.json': manifest('1.9.93', SHA_B, { scripts: { build: 'vite build', lint: 'eslint .' } }),
	});
	assert.equal(compareTarballs(prev, lint, OPTS).equal, true);
});

test('the own version stamped into a bundle is equal', () => {
	const prev = tree({ ...base('1.9.92', SHA_A), 'dist/index.js': 'const v="1.9.92";' });
	const next = tree({ ...base('1.9.93', SHA_B), 'dist/index.js': 'const v="1.9.93";' });
	assert.equal(compareTarballs(prev, next, OPTS).equal, true);
});

test('a bundled dependency whose version contains ours is not masked', () => {
	// 11.9.92 -> 11.9.93 and 1.9.92a: neither is the package's own version.
	const prev = tree({ ...base('1.9.92', SHA_A), 'dist/index.js': 'dep="11.9.92";' });
	const next = tree({ ...base('1.9.93', SHA_B), 'dist/index.js': 'dep="11.9.93";' });
	assert.equal(compareTarballs(prev, next, OPTS).equal, false);
	const p2 = tree({ ...base('1.9.92', SHA_A), 'dist/index.js': 'dep="1.9.92.1";' });
	const n2 = tree({ ...base('1.9.93', SHA_B), 'dist/index.js': 'dep="1.9.93.1";' });
	assert.equal(compareTarballs(p2, n2, OPTS).equal, false);
});

test('a commit SHA stamp, full or short, is equal', () => {
	const prev = tree({ ...base('1.9.92', SHA_A), 'dist/index.js': `b="${SHA_A.slice(0, 7)}";c="${SHA_A}";` });
	const next = tree({ ...base('1.9.93', SHA_B), 'dist/index.js': `b="${SHA_B.slice(0, 7)}";c="${SHA_B}";` });
	assert.equal(compareTarballs(prev, next, OPTS).equal, true);
});

test('other hex content is never treated as a stamp', () => {
	const prev = tree({ ...base('1.9.92', SHA_A), 'dist/a.css': '.x{color:#a1b2c3d4}' });
	const next = tree({ ...base('1.9.93', SHA_B), 'dist/a.css': '.x{color:#a1b2c3d5}' });
	assert.equal(compareTarballs(prev, next, OPTS).equal, false);
	// A SHA prefix inside a longer hex run is not a token.
	const p2 = tree({ ...base('1.9.92', SHA_A), 'dist/a.js': `h="${SHA_A.slice(0, 7)}ff"` });
	const n2 = tree({ ...base('1.9.93', SHA_B), 'dist/a.js': `h="${SHA_B.slice(0, 7)}ff"` });
	assert.equal(compareTarballs(p2, n2, OPTS).equal, false);
	// ...nor one preceded by more hex.
	const p3 = tree({ ...base('1.9.92', SHA_A), 'dist/a.js': `h="ff${SHA_A.slice(0, 7)}"` });
	const n3 = tree({ ...base('1.9.93', SHA_B), 'dist/a.js': `h="ff${SHA_B.slice(0, 7)}"` });
	assert.equal(compareTarballs(p3, n3, OPTS).equal, false);
});

test('a renamed content-hash chunk with identical code is equal, with its references', () => {
	const prev = tree({
		...base('1.9.92', SHA_A),
		'dist/index.js': 'import("./chunks/Room-Ep6GkVA3.js");',
		'dist/chunks/Room-Ep6GkVA3.js': 'export default 1;',
	});
	const next = tree({
		...base('1.9.93', SHA_B),
		'dist/index.js': 'import("./chunks/Room-Zz9GkVA4.js");',
		'dist/chunks/Room-Zz9GkVA4.js': 'export default 1;',
	});
	assert.equal(compareTarballs(prev, next, OPTS).equal, true);
});

test('a renamed chunk whose code changed is not equal', () => {
	const prev = tree({ ...base('1.9.92', SHA_A), 'dist/chunks/Room-Ep6GkVA3.js': 'export default 1;' });
	const next = tree({ ...base('1.9.93', SHA_B), 'dist/chunks/Room-Zz9GkVA4.js': 'export default 2;' });
	assert.equal(compareTarballs(prev, next, OPTS).equal, false);
});

// Several chunks under one name: tsup writes `chunk-<hash>.js` for every shared
// chunk, and Vite gives two builds of one module the same stem. Until
// 2026-12-08 any such tree was "not equal" outright, so cdn-client and
// resume-bot could never skip (hadoku_site#796).
const twoChunks = (h1, h2, { one = 'export const a = 1;', two = 'export const b = 2;', entry = h1 } = {}) => ({
	'dist/index.js': `import "./chunk-${entry}.js";`,
	[`dist/chunk-${h1}.js`]: one,
	[`dist/chunk-${h2}.js`]: two,
});

test('chunks that share a name are paired by their content', () => {
	const prev = tree({ ...base('1.9.92', SHA_A), ...twoChunks('67BH4DKM', 'XC7GPARQ') });
	// The hashes moved AND sort the other way round: the pairing is by content.
	const next = tree({ ...base('1.9.93', SHA_B), ...twoChunks('ZZ7GPARQ', 'AA7H4DKM') });
	assert.deepEqual(compareTarballs(prev, next, OPTS), { equal: true, reason: 'equal' });
});

test('a changed chunk among several that share a name is not equal', () => {
	const prev = tree({ ...base('1.9.92', SHA_A), ...twoChunks('67BH4DKM', 'XC7GPARQ') });
	const next = tree({ ...base('1.9.93', SHA_B), ...twoChunks('ZZ7GPARQ', 'AA7H4DKM', { two: 'export const b = 3;' }) });
	assert.equal(compareTarballs(prev, next, OPTS).equal, false);
});

test('a reference that moved to the other same-named chunk is not equal', () => {
	const prev = tree({ ...base('1.9.92', SHA_A), ...twoChunks('67BH4DKM', 'XC7GPARQ') });
	const next = tree({ ...base('1.9.93', SHA_B), ...twoChunks('ZZ7GPARQ', 'AA7H4DKM', { entry: 'AA7H4DKM' }) });
	assert.equal(compareTarballs(prev, next, OPTS).equal, false);
});

// Two chunks whose own text is the same once hashes are gone, told apart only
// by WHICH sibling each imports. One round of labels cannot see that.
const chained = ([a1, a2, b1, b2], entry) => ({
	'dist/index.js': `import "./a-${entry}.js";`,
	[`dist/a-${a1}.js`]: `import "./b-${b1}.js";`,
	[`dist/a-${a2}.js`]: `import "./b-${b2}.js";`,
	[`dist/b-${b1}.js`]: 'export const v = "p";',
	[`dist/b-${b2}.js`]: 'export const v = "q";',
});

test('same-named chunks that differ only in what they import are still paired', () => {
	const prev = tree({ ...base('1.9.92', SHA_A), ...chained(['AAAA1111', 'BBBB2222', 'CCCC3333', 'DDDD4444'], 'AAAA1111') });
	const same = tree({ ...base('1.9.93', SHA_B), ...chained(['ZZZZ9999', 'EEEE5555', 'YYYY8888', 'FFFF6666'], 'ZZZZ9999') });
	assert.deepEqual(compareTarballs(prev, same, OPTS), { equal: true, reason: 'equal' });
	// The entry now reaches "q" where it reached "p".
	const moved = tree({ ...base('1.9.93', SHA_B), ...chained(['ZZZZ9999', 'EEEE5555', 'YYYY8888', 'FFFF6666'], 'EEEE5555') });
	assert.equal(compareTarballs(prev, moved, OPTS).equal, false);
});

test('a different number of same-named chunks is not equal', () => {
	const prev = tree({ ...base('1.9.92', SHA_A), ...twoChunks('67BH4DKM', 'XC7GPARQ') });
	const next = tree({
		...base('1.9.93', SHA_B),
		...twoChunks('67BH4DKM', 'XC7GPARQ'),
		'dist/chunk-QQ11QQ11.js': 'export const c = 3;',
	});
	assert.equal(compareTarballs(prev, next, OPTS).equal, false);
	assert.equal(compareTarballs(next, prev, OPTS).equal, false);
});

test('same-named chunks nothing tells apart fail toward publishing', () => {
	const files = { 'dist/a-AAAA1111.js': 'export {};', 'dist/a-BBBB2222.js': 'export {};' };
	const prev = tree({ ...base('1.9.92', SHA_A), ...files });
	const next = tree({ ...base('1.9.93', SHA_B), ...files });
	assert.deepEqual(compareTarballs(prev, next, OPTS), {
		equal: false,
		reason: 'newest: two files normalise to a-HASH.js and nothing tells them apart',
	});
});

// `-capacity.js` and `-settings.js` are eight characters after a dash and are
// file names, not hashes. Read as hashes, fleet-manager's four
// fleet-report-types-*.js and platform-wire's room-requests.js/room-settings.js
// collided on every verdict of the shadow week (40 of 40, 51 of 51).
test('eight lowercase letters after a dash are a file name, not a content hash', () => {
	assert.equal(collapseHash('chunk-67BH4DKM.js'), 'chunk-HASH.js');
	assert.equal(collapseHash('index-4ebwdxt6.js'), 'index-HASH.js');
	assert.equal(collapseHash('Room-Ep6GkVA3.css'), 'Room-HASH.css');
	assert.equal(collapseHash('room-settings.js'), null);
	assert.equal(collapseHash('fleet-report-types-capacity.js'), null);
	assert.equal(collapseHash('ci-runner-fallback.js'), null);
	assert.equal(collapseHash('index.js'), null);

	const files = { 'dist/room-requests.js': 'export const r = 1;', 'dist/room-settings.js': 'export const s = 2;' };
	const prev = tree({ ...base('1.9.92', SHA_A), ...files });
	assert.deepEqual(compareTarballs(prev, tree({ ...base('1.9.93', SHA_B), ...files }), OPTS), {
		equal: true,
		reason: 'equal',
	});
	// A file renamed from one word to another is a change a deep import sees.
	const renamed = tree({
		...base('1.9.93', SHA_B),
		'dist/room-requests.js': 'export const r = 1;',
		'dist/room-timeouts.js': 'export const s = 2;',
	});
	assert.equal(compareTarballs(prev, renamed, OPTS).reason, 'removed package/dist/room-settings.js');
});

test('an added or removed file is not equal', () => {
	const prev = tree(base('1.9.92', SHA_A));
	const next = tree({ ...base('1.9.93', SHA_B), 'dist/extra.js': '' });
	assert.equal(compareTarballs(prev, next, OPTS).reason, 'added package/dist/extra.js');
	assert.equal(compareTarballs(next, prev, OPTS).reason, 'removed package/dist/extra.js');
});

test('.map files are ignored', () => {
	const prev = tree({ ...base('1.9.92', SHA_A), 'dist/index.js.map': '{"sources":["a@1"]}' });
	const next = tree({ ...base('1.9.93', SHA_B), 'dist/index.js.map': '{"sources":["a@2"]}' });
	assert.equal(compareTarballs(prev, next, OPTS).equal, true);
});

test('binary files compare as bytes', () => {
	const prev = new Map([...tree(base('1.9.92', SHA_A)), ['package/a.png', Buffer.from([0, 1, 2])]]);
	const next = new Map([...tree(base('1.9.93', SHA_B)), ['package/a.png', Buffer.from([0, 1, 3])]]);
	assert.equal(compareTarballs(prev, next, OPTS).equal, false);
});

test('a sibling pinned at the group version is equal; any other pin is not', () => {
	const opts = { ...OPTS, siblings: ['@wolffm/rooms-protocol'] };
	const pin = (v, spec) =>
		manifest(v, v === '1.9.92' ? SHA_A : SHA_B, { dependencies: { '@wolffm/rooms-protocol': spec } });
	const prev = tree({ ...base('1.9.92', SHA_A), 'package.json': pin('1.9.92', '1.9.92') });
	const next = tree({ ...base('1.9.93', SHA_B), 'package.json': pin('1.9.93', '1.9.93') });
	assert.equal(compareTarballs(prev, next, opts).equal, true);
	const alias = (v) => `npm:@hadoku/rooms-protocol@${v}`;
	const pa = tree({ ...base('1.9.92', SHA_A), 'package.json': pin('1.9.92', alias('1.9.92')) });
	const na = tree({ ...base('1.9.93', SHA_B), 'package.json': pin('1.9.93', alias('1.9.93')) });
	assert.equal(compareTarballs(pa, na, opts).equal, true);
	// Not a sibling: the same move is a real dependency change.
	assert.equal(compareTarballs(prev, next, OPTS).equal, false);
	// A sibling moved to some other version is a real change.
	const odd = tree({ ...base('1.9.93', SHA_B), 'package.json': pin('1.9.93', '1.9.90') });
	assert.equal(compareTarballs(prev, odd, opts).equal, false);
});

test('a tarball without package/package.json is not equal', () => {
	const prev = new Map([['other/package.json', Buffer.from('{}')]]);
	assert.equal(compareTarballs(prev, prev, OPTS).equal, false);
});

test('stampPattern anchors versions on digit and dot boundaries', () => {
	const re = stampPattern({ versions: ['1.2.3'], shas: [] });
	assert.equal('v1.2.3 x1.2.3- 11.2.3 1.2.34 1.2.3.4 1.2.3'.replace(re, 'S'), 'vS xS- 11.2.3 1.2.34 1.2.3.4 S');
});

test('readTarball reads a real .tgz', () => {
	const dir = mkdtempSync(join(tmpdir(), 'pg-test-'));
	try {
		const src = join(dir, 'package');
		for (const [p, c] of Object.entries(base('1.9.92', SHA_A))) {
			mkdirSync(dirname(join(src, p)), { recursive: true });
			writeFileSync(join(src, p), c);
		}
		execFileSync('tar', ['-czf', join(dir, 'a.tgz'), '-C', dir, 'package']);
		const files = readTarball(join(dir, 'a.tgz'));
		assert.deepEqual([...files.keys()].sort(), ['package/dist/index.js', 'package/package.json']);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("each manifest's own gitHead counts as a SHA stamp without being passed", () => {
	const prev = tree({ ...base('1.9.92', SHA_A), 'dist/index.js': `c="${SHA_A}";` });
	const next = tree({ ...base('1.9.93', SHA_B), 'dist/index.js': `c="${SHA_B}";` });
	assert.equal(compareTarballs(prev, next, { prevVersion: '1.9.92', nextVersion: '1.9.93' }).equal, true);
	// A gitHead that is not a full SHA is never a stamp.
	const p2 = tree({ 'package.json': manifest('1.9.92', 'abc1234'), 'dist/index.js': 'c="abc1234";' });
	const n2 = tree({ 'package.json': manifest('1.9.93', 'def5678'), 'dist/index.js': 'c="def5678";' });
	assert.equal(compareTarballs(p2, n2, { prevVersion: '1.9.92', nextVersion: '1.9.93' }).equal, false);
});
