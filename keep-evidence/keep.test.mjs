import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { startFakeStore } from '../.github/selftest/fake-data-store.mjs';
import { main, prune, put, recordPath, utcDate } from './keep.mjs';

const DAY = 86_400_000;

function tarball(bytes = 'evidence bytes') {
	const dir = mkdtempSync(join(tmpdir(), 'keep-evidence-'));
	const file = join(dir, 'e.tar.gz');
	writeFileSync(file, bytes);
	return file;
}

/** A port that was just listening and is closed now: nothing answers it. */
async function closedPort() {
	const s = createServer();
	await new Promise((r) => s.listen(0, '127.0.0.1', r));
	const { port } = s.address();
	await new Promise((r) => s.close(r));
	return `http://127.0.0.1:${port}`;
}

test('the record path is ci/<date>/<repo>/<run>-<attempt>/<name>.tar.gz, a slash in the name flattened', () => {
	assert.equal(
		recordPath({ date: '2026-12-11', repo: 'WolffM/hadoku-cardtable', runId: 42, attempt: 2, name: 'forge/e2e' }),
		'ci/2026-12-11/hadoku-cardtable/42-2/forge-e2e.tar.gz',
	);
});

test('a PUT lands the bytes create-only, with their sha256', async () => {
	const store = await startFakeStore({ key: 'k', ns: 'cardtable' });
	try {
		const r = await put({ url: store.url, key: 'k', ns: 'cardtable', path: 'ci/2026-12-11/r/1-1/e.tar.gz', file: tarball() });
		assert.equal(r.kept, true);
		assert.equal(store.records.get('ci/2026-12-11/r/1-1/e.tar.gz').body.toString(), 'evidence bytes');
	} finally {
		await store.close();
	}
});

test('the same bytes already there (a step re-run) count as kept; other bytes do not', async () => {
	const store = await startFakeStore({ key: 'k', ns: 'n' });
	try {
		const path = 'ci/2026-12-11/r/1-1/e.tar.gz';
		assert.equal((await put({ url: store.url, key: 'k', ns: 'n', path, file: tarball('a') })).kept, true);
		assert.equal((await put({ url: store.url, key: 'k', ns: 'n', path, file: tarball('a') })).kept, true);
		const other = await put({ url: store.url, key: 'k', ns: 'n', path, file: tarball('b') });
		assert.equal(other.kept, false);
		assert.match(other.reason, /already holds other bytes/);
	} finally {
		await store.close();
	}
});

test('a key not bound to the namespace is refused, with the store\'s reason, and not retried', async () => {
	const store = await startFakeStore({ key: 'k', ns: 'mine' });
	try {
		const r = await put({ url: store.url, key: 'k', ns: 'theirs', path: 'ci/d/r/1-1/e.tar.gz', file: tarball(), retryDelayMs: 0 });
		assert.equal(r.kept, false);
		assert.match(r.reason, /HTTP 403: namespace not bound/);
		assert.equal(store.log.filter((l) => l.startsWith('PUT')).length, 1);
	} finally {
		await store.close();
	}
});

test('a 5xx is tried once more', async () => {
	const store = await startFakeStore({ key: 'k', ns: 'n', failPuts: 1 });
	try {
		const r = await put({ url: store.url, key: 'k', ns: 'n', path: 'ci/d/r/1-1/e.tar.gz', file: tarball(), retryDelayMs: 0 });
		assert.equal(r.kept, true);
		assert.equal(store.log.filter((l) => l.startsWith('PUT')).length, 2);
	} finally {
		await store.close();
	}
});

test('a store nobody answers is a reason, not a throw', async () => {
	const r = await put({ url: await closedPort(), key: 'k', ns: 'n', path: 'ci/d/r/1-1/e.tar.gz', file: tarball(), retryDelayMs: 0 });
	assert.equal(r.kept, false);
	assert.match(r.reason, /^unreachable: /);
});

test('prune deletes each day past the window, one prefix each, across pages, and nothing inside it', async () => {
	const store = await startFakeStore({ key: 'k', ns: 'n' });
	try {
		const now = Date.parse('2026-12-20T12:00:00Z');
		const days = ['2026-12-01', '2026-12-02', '2026-12-05', '2026-12-06', '2026-12-19'];
		// More records than one page, so the walk has to follow `next`.
		for (const d of days)
			for (let i = 0; i < 700; i++) store.records.set(`ci/${d}/r/${i}-1/e.tar.gz`, { body: Buffer.from('x'), sha256: '', deleted: false });
		store.records.set('ci/not-a-date/r/1-1/e.tar.gz', { body: Buffer.from('x'), sha256: '', deleted: false });
		const r = await prune({ url: store.url, key: 'k', ns: 'n', days: 14, now });
		assert.deepEqual(r, { deleted: ['2026-12-01', '2026-12-02', '2026-12-05'] });
		const live = new Set([...store.records].filter(([, v]) => !v.deleted).map(([p]) => p.split('/')[1]));
		assert.deepEqual([...live].sort(), ['2026-12-06', '2026-12-19', 'not-a-date']);
		assert.equal(store.log.filter((l) => l.startsWith('DELETE')).length, 3);
	} finally {
		await store.close();
	}
});

test('a prune the store refuses is an error to warn on, never a throw', async () => {
	const store = await startFakeStore({ key: 'k', ns: 'n' });
	try {
		const r = await prune({ url: store.url, key: 'wrong', ns: 'n', days: 14 });
		assert.deepEqual(r.deleted, []);
		assert.match(r.error, /listing ci\/: HTTP 401/);
	} finally {
		await store.close();
	}
});

test('main: no key keeps an artifact and says why', async () => {
	const out = join(mkdtempSync(join(tmpdir(), 'keep-out-')), 'out');
	writeFileSync(out, '');
	await main({ KEEP_URL: 'http://x', KEEP_NS: 'n', KEEP_KEY: '', KEEP_TARBALL: tarball(), GITHUB_OUTPUT: out });
	assert.match(readFileSync(out, 'utf8'), /^kept=false\nreason=no key\n$/);
});

test('main: kept, its location written out, and the old days pruned', async () => {
	const store = await startFakeStore({ key: 'k', ns: 'n' });
	const dir = mkdtempSync(join(tmpdir(), 'keep-out-'));
	const out = join(dir, 'out');
	const sum = join(dir, 'summary');
	writeFileSync(out, '');
	try {
		store.records.set(`ci/${utcDate(Date.now() - 30 * DAY)}/r/1-1/old.tar.gz`, { body: Buffer.from('x'), sha256: '', deleted: false });
		await main({
			KEEP_URL: store.url,
			KEEP_KEY: 'k',
			KEEP_NS: 'n',
			KEEP_NAME: 'forge-e2e-videos-1-1',
			KEEP_TARBALL: tarball(),
			KEEP_DAYS: '14',
			GITHUB_REPOSITORY: 'WolffM/hadoku-cardtable',
			GITHUB_RUN_ID: '99',
			GITHUB_RUN_ATTEMPT: '1',
			GITHUB_OUTPUT: out,
			GITHUB_STEP_SUMMARY: sum,
		});
		const path = `ci/${utcDate(Date.now())}/hadoku-cardtable/99-1/forge-e2e-videos-1-1.tar.gz`;
		assert.equal(readFileSync(out, 'utf8'), `kept=true\nlocation=dataplatform://n/${path}\npath=${path}\n`);
		assert.match(readFileSync(sum, 'utf8'), new RegExp(`/data/n/${path.replaceAll('.', '\\.')}`));
		assert.equal([...store.records.values()].filter((r) => !r.deleted).length, 1);
	} finally {
		await store.close();
	}
});
