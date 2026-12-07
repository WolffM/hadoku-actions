import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { resetInstallHeaders } from './install-id.mjs';
import { postDocument, run, UA } from './post.mjs';

// Never this machine's own id: every case reads a config dir of its own.
process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), 'post-test-'));

/** A real HTTP server that answers each request with the next status. */
async function store(statuses) {
	const seen = [];
	const server = createServer((req, res) => {
		const chunks = [];
		req.on('data', (c) => chunks.push(c));
		req.on('end', () => {
			seen.push({ headers: req.headers, body: Buffer.concat(chunks) });
			const status = statuses[Math.min(seen.length - 1, statuses.length - 1)];
			res.writeHead(status, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify({ status }));
		});
	});
	await new Promise((r) => server.listen(0, '127.0.0.1', r));
	const url = `http://127.0.0.1:${server.address().port}/health/api/tests/runs`;
	return { url, seen, close: () => new Promise((r) => server.close(r)) };
}

const DOC = { schema: 1, repo: 'WolffM/x', suite: 's', tests: [{ test_name: 't' }] };

test('posts the document gzipped, with the key and a real User-Agent', async () => {
	const s = await store([200]);
	const r = await postDocument({ doc: DOC, key: 'k1', endpoint: s.url, retryDelayMs: 0 });
	await s.close();
	assert.equal(r.ok, true);
	assert.equal(s.seen.length, 1);
	const { headers, body } = s.seen[0];
	assert.equal(headers['content-encoding'], 'gzip');
	assert.equal(headers['x-user-key'], 'k1');
	assert.equal(headers['user-agent'], UA);
	assert.deepEqual(JSON.parse(gunzipSync(body).toString()), DOC);
});

test('the machine\'s installation id rides beside the key, and only when there is one', async () => {
	const id = 'fedcba9876543210fedcba9876543210';
	const dir = mkdtempSync(join(tmpdir(), 'post-test-'));
	mkdirSync(join(dir, 'hadoku'));
	writeFileSync(join(dir, 'hadoku', 'install-id'), `${id}\n`);
	const s = await store([200]);
	try {
		resetInstallHeaders();
		await postDocument({ doc: DOC, key: 'k1', endpoint: s.url, retryDelayMs: 0 });
		process.env.XDG_CONFIG_HOME = dir;
		resetInstallHeaders();
		await postDocument({ doc: DOC, key: 'k1', endpoint: s.url, retryDelayMs: 0 });
	} finally {
		resetInstallHeaders();
		await s.close();
	}
	assert.equal(s.seen.length, 2);
	assert.equal(s.seen[0].headers['x-hadoku-install'], undefined);
	assert.equal(s.seen[1].headers['x-user-key'], 'k1');
	assert.equal(s.seen[1].headers['x-hadoku-install'], id);
});

test('a 5xx is retried once, then succeeds', async () => {
	const s = await store([503, 200]);
	const r = await postDocument({ doc: DOC, key: 'k', endpoint: s.url, retryDelayMs: 0 });
	await s.close();
	assert.equal(r.ok, true);
	assert.equal(s.seen.length, 2);
});

test('a 4xx is not retried, and is reported with the store’s reason', async () => {
	const s = await store([400]);
	const r = await postDocument({ doc: DOC, key: 'k', endpoint: s.url, retryDelayMs: 0 });
	await s.close();
	assert.equal(r.ok, false);
	assert.equal(s.seen.length, 1);
	assert.match(r.message, /HTTP 400/);
});

test('no key posts nothing', async () => {
	const s = await store([200]);
	const r = await postDocument({ doc: DOC, key: '', endpoint: s.url });
	await s.close();
	assert.equal(r.ok, false);
	assert.equal(s.seen.length, 0);
	assert.match(r.message, /no service key/);
});

test('an unreachable store is a message, not a throw', async () => {
	const s = await store([200]);
	await s.close();
	const r = await postDocument({ doc: DOC, key: 'k', endpoint: s.url, retryDelayMs: 0 });
	assert.equal(r.ok, false);
	assert.match(r.message, /could not be reached/);
});

test('the step on a GitHub-hosted runner sends nothing to hadoku.me, and says why', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'post-hosted-'));
	const docPath = join(dir, 'doc.json');
	writeFileSync(docPath, JSON.stringify(DOC));
	const calls = [];
	const fetchImpl = async (...args) => {
		calls.push(args);
		return new Response('{}', { status: 200 });
	};
	const logged = [];
	const log = console.log;
	console.log = (m) => logged.push(String(m));
	try {
		await run(
			{ DOC: docPath, SERVICE_KEY: 'k', ENDPOINT: 'https://hadoku.me/health/api/tests/runs', RUNNER_ENVIRONMENT: 'github-hosted' },
			fetchImpl
		);
		assert.equal(calls.length, 0);
		assert.match(logged.join('\n'), /not posted: a GitHub-hosted runner sends no key.*relay: 'true'/);

		await run({ DOC: docPath, SERVICE_KEY: 'k', ENDPOINT: 'https://hadoku.me/health/api/tests/runs', RUNNER_ENVIRONMENT: 'self-hosted' }, fetchImpl);
		assert.equal(calls.length, 1, 'a self-hosted runner posts');
	} finally {
		console.log = log;
	}
});
