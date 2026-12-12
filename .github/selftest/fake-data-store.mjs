#!/usr/bin/env node
/**
 * A stand-in for dataplatform's data listener (hadoku-dataplatform
 * server/dataplatform/data/server.py), the calls keep-evidence makes and the
 * refusals it must survive: one key bound to one namespace (403 for any
 * other), a create-only PUT with Content-Length and X-Content-Sha256 (411,
 * 428, 422, 412), HEAD with X-Content-Sha256, `?list` in key order with
 * `after`/`limit`/`next`, and a prefix DELETE that tombstones.
 *
 * Imported by keep-evidence/keep.test.mjs; run as a script by selftest.yml,
 * where it prints its URL to the file named by its first argument.
 */
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import http from 'node:http';
import { pathToFileURL } from 'node:url';

export function startFakeStore({ key = 'test-key', ns = 'selftest', failPuts = 0 } = {}) {
	/** path -> {body: Buffer, sha256, deleted} */
	const records = new Map();
	const log = [];
	let failing = failPuts;
	const server = http.createServer((req, res) => {
		const u = new URL(req.url, 'http://x');
		const send = (status, obj, headers = {}) => {
			const body = obj === undefined ? '' : JSON.stringify(obj);
			res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
			res.end(req.method === 'HEAD' ? undefined : body);
		};
		const m = /^\/data\/([^/]+)\/(.*)$/.exec(u.pathname);
		log.push(`${req.method} ${u.pathname}${u.search}`);
		if (!m) return send(404, { error: 'no route' });
		if (req.headers['x-user-key'] !== key) return send(401, { error: 'bad key' });
		const reqNs = decodeURIComponent(m[1]);
		const path = m[2].split('/').map(decodeURIComponent).join('/');
		if (reqNs !== ns) return send(403, { error: 'namespace not bound to this key' });
		if (req.method === 'GET' && u.searchParams.has('list')) {
			const limit = Math.min(Number(u.searchParams.get('limit') || 100), 1000);
			const after = u.searchParams.get('after') || '';
			const live = [...records.keys()]
				.filter((p) => !records.get(p).deleted && p.startsWith(path) && p > after)
				.sort();
			const items = live.slice(0, limit).map((p) => ({ path: p, size: records.get(p).body.length }));
			return send(200, { items, next: live.length > limit ? items.at(-1).path : null, head: records.size });
		}
		if (req.method === 'DELETE' && u.searchParams.has('prefix')) {
			let deleted = 0;
			for (const [p, r] of records) if (p.startsWith(path) && !r.deleted) (r.deleted = true), deleted++;
			return send(200, { prefix: path, deleted, version: records.size });
		}
		if (req.method === 'HEAD' || req.method === 'GET') {
			const r = records.get(path);
			if (!r || r.deleted) return send(404, { error: 'not found' });
			if (req.method === 'HEAD') return send(200, undefined, { 'X-Content-Sha256': r.sha256 });
			res.writeHead(200, { 'Content-Type': 'application/gzip', 'X-Content-Sha256': r.sha256 });
			return res.end(r.body);
		}
		if (req.method === 'PUT') {
			if (req.headers['content-length'] === undefined) return send(411, { error: 'Content-Length required' });
			if (req.headers['if-none-match'] !== '*') return send(428, { error: 'unconditional' });
			const chunks = [];
			req.on('data', (c) => chunks.push(c));
			req.on('end', () => {
				if (failing > 0) {
					failing--;
					return send(503, { error: 'store busy' });
				}
				const body = Buffer.concat(chunks);
				const sha256 = createHash('sha256').update(body).digest('hex');
				if (req.headers['x-content-sha256'] && req.headers['x-content-sha256'] !== sha256)
					return send(422, { error: 'sha256_mismatch' });
				const prior = records.get(path);
				if (prior && !prior.deleted) return send(412, { current_version: 1 });
				records.set(path, { body, sha256, deleted: false });
				send(201, { path, size: body.length, sha256 });
			});
			return;
		}
		send(405, { error: 'method' });
	});
	return new Promise((resolve) => {
		server.listen(0, '127.0.0.1', () => {
			const { port } = server.address();
			resolve({ url: `http://127.0.0.1:${port}`, records, log, close: () => new Promise((r) => server.close(r)) });
		});
	});
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
	const store = await startFakeStore({ key: process.env.FAKE_KEY || 'selftest-key', ns: process.env.FAKE_NS || 'selftest' });
	writeFileSync(process.argv[2], store.url);
	console.log(`fake data store at ${store.url}`);
}
