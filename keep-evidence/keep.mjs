#!/usr/bin/env node
/**
 * keep-evidence's dataplatform half: PUT the staged tarball to the calling
 * repo's own namespace in the fleet data store, then delete that namespace's
 * evidence older than the keep window.
 *
 * Why not an Actions artifact: artifacts count against the account's Actions
 * storage, 2 GB included, and the fleet's e2e evidence alone held 3-5 GB in
 * 2026-12 (hadoku_site, the billing alert of 2026-12-03). The data store is
 * the fleet's own, on Garage.
 *
 * The record is `ci/<UTC date>/<repo>/<run id>-<attempt>/<name>.tar.gz`, so
 * the window is one prefix DELETE per day that has aged out, and a reader
 * lists one run with `?list` under its date.
 *
 * Never fails the step. Anything that stops the PUT (no key, a runner off the
 * tailnet, a key not yet bound to the namespace, the store down) leaves
 * `kept=false` and its reason, and the action falls back to a short-lived
 * artifact. A refused key's first PUT is also what files its binding request
 * in Command Station. The prune is best-effort: a failure warns.
 *
 * Env: KEEP_URL, KEEP_KEY, KEEP_NS, KEEP_NAME, KEEP_TARBALL, KEEP_DAYS,
 * GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, GITHUB_OUTPUT,
 * GITHUB_STEP_SUMMARY.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, createReadStream, statSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { pathToFileURL } from 'node:url';

const DAY_MS = 86_400_000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
/** The store's page ceiling (store.PAGE_MAX). */
const PAGE = 1000;

/** `ci/<date>/<repo>/<run>-<attempt>/<name>.tar.gz`; a `/` in the name would make a directory. */
export function recordPath({ date, repo, runId, attempt, name }) {
	const repoName = String(repo).split('/').pop();
	return `ci/${date}/${repoName}/${runId}-${attempt}/${String(name).replaceAll('/', '-')}.tar.gz`;
}

export function utcDate(ms) {
	return new Date(ms).toISOString().slice(0, 10);
}

function dataUrl(base, ns, path, query = '') {
	const segs = path.split('/').map((s) => (s === '' ? '' : encodeURIComponent(s)));
	return `${base.replace(/\/+$/, '')}/data/${encodeURIComponent(ns)}/${segs.join('/')}${query}`;
}

/**
 * One HTTP exchange. `file` streams a body from disk with its length, since
 * the store refuses a chunked body (411). Resolves `{status, headers, body}`, or
 * rejects on a network error or a stall past `idleMs`.
 */
export function request(url, { method = 'GET', headers = {}, file, idleMs = 60_000 } = {}) {
	return new Promise((resolve, reject) => {
		const u = new URL(url);
		const mod = u.protocol === 'https:' ? https : http;
		const req = mod.request(u, { method, headers }, (res) => {
			const chunks = [];
			res.on('data', (c) => chunks.push(c));
			res.on('end', () =>
				resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }),
			);
			res.on('error', reject);
		});
		req.setTimeout(idleMs, () => req.destroy(new Error(`no progress in ${idleMs / 1000}s`)));
		req.on('error', reject);
		if (file) {
			const s = createReadStream(file);
			s.on('error', (e) => req.destroy(e));
			s.pipe(req);
		} else req.end();
	});
}

function sha256File(file) {
	return new Promise((resolve, reject) => {
		const h = createHash('sha256');
		createReadStream(file)
			.on('data', (c) => h.update(c))
			.on('end', () => resolve(h.digest('hex')))
			.on('error', reject);
	});
}

/** A refusal's reason, as the store wrote it, kept short for a log line. */
function why(res) {
	let msg = res.body;
	try {
		const j = JSON.parse(res.body);
		msg = j.error ?? j.reason ?? res.body;
	} catch {
		// not JSON: the body as it came
	}
	return `HTTP ${res.status}: ${String(msg).slice(0, 200)}`;
}

/**
 * Create-only PUT, tried once more on a network error or a 5xx. A 412 is a
 * record already there: the same bytes (a step re-run) count as kept.
 * Resolves `{kept, reason}`.
 */
export async function put({ url, key, ns, path, file, retryDelayMs = 10_000 }) {
	const size = statSync(file).size;
	const sha = await sha256File(file);
	const target = dataUrl(url, ns, path);
	let last = '';
	for (let attempt = 1; attempt <= 2; attempt++) {
		if (attempt > 1) await new Promise((r) => setTimeout(r, retryDelayMs));
		let res;
		try {
			res = await request(target, {
				method: 'PUT',
				file,
				headers: {
					'X-User-Key': key,
					'If-None-Match': '*',
					'Content-Length': String(size),
					'Content-Type': 'application/gzip',
					'X-Content-Sha256': sha,
				},
			});
		} catch (e) {
			last = `unreachable: ${e.message}`;
			continue;
		}
		if (res.status === 201 || res.status === 200) return { kept: true, sha, size };
		if (res.status === 412) {
			const head = await request(target, { method: 'HEAD', headers: { 'X-User-Key': key } }).catch(() => null);
			return head && head.status === 200 && head.headers['x-content-sha256'] === sha
				? { kept: true, sha, size }
				: { kept: false, reason: `${path} already holds other bytes` };
		}
		last = why(res);
		if (res.status < 500) break;
	}
	return { kept: false, reason: last };
}

/**
 * Delete every `ci/<date>/` older than `days`: list `ci/` in key order (dates
 * sort as strings) until the first date inside the window, then one prefix
 * DELETE per old date. Resolves `{deleted: [dates], error?}`.
 */
export async function prune({ url, key, ns, days, now = Date.now() }) {
	const cutoff = utcDate(now - days * DAY_MS);
	const old = new Set();
	let after = '';
	try {
		for (;;) {
			const q = `?list&limit=${PAGE}${after ? `&after=${encodeURIComponent(after)}` : ''}`;
			const res = await request(dataUrl(url, ns, 'ci/', q), { headers: { 'X-User-Key': key } });
			if (res.status !== 200) return { deleted: [], error: `listing ci/: ${why(res)}` };
			const { items, next } = JSON.parse(res.body);
			let inside = false;
			for (const { path } of items) {
				const date = path.split('/')[1] ?? '';
				if (!DATE_RE.test(date)) continue;
				if (date >= cutoff) {
					inside = true;
					break;
				}
				old.add(date);
			}
			if (inside || !next) break;
			after = next;
		}
		const deleted = [];
		for (const date of old) {
			const res = await request(dataUrl(url, ns, `ci/${date}/`, '?prefix'), {
				method: 'DELETE',
				headers: { 'X-User-Key': key },
			});
			if (res.status !== 200) return { deleted, error: `deleting ci/${date}/: ${why(res)}` };
			deleted.push(date);
		}
		return { deleted };
	} catch (e) {
		return { deleted: [], error: `pruning: ${e.message}` };
	}
}

function output(env, pairs) {
	const file = env.GITHUB_OUTPUT;
	const text = Object.entries(pairs)
		.map(([k, v]) => `${k}=${v}`)
		.join('\n');
	if (file) appendFileSync(file, `${text}\n`);
	else console.log(text);
}

function summary(env, md) {
	if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${md}\n`);
}

export async function main(env = process.env) {
	const { KEEP_URL: url = '', KEEP_KEY: key = '', KEEP_NS: ns = '', KEEP_TARBALL: file = '' } = env;
	const name = env.KEEP_NAME || 'evidence';
	const missing = [!key && 'key', !ns && 'namespace', !url && 'data-url'].filter(Boolean);
	if (missing.length) {
		console.log(`keep-evidence: no ${missing.join(', ')}: keeping '${name}' as an artifact`);
		output(env, { kept: 'false', reason: `no ${missing.join(', ')}` });
		return;
	}
	const days = Number(env.KEEP_DAYS || 14);
	const path = recordPath({
		date: utcDate(Date.now()),
		repo: env.GITHUB_REPOSITORY,
		runId: env.GITHUB_RUN_ID,
		attempt: env.GITHUB_RUN_ATTEMPT || 1,
		name,
	});
	const res = await put({ url, key, ns, path, file });
	if (!res.kept) {
		console.log(`::warning::keep-evidence: '${name}' not kept in dataplatform (${res.reason}); keeping it as an artifact`);
		output(env, { kept: 'false', reason: res.reason.replaceAll('\n', ' ') });
		return;
	}
	const location = `dataplatform://${ns}/${path}`;
	console.log(`keep-evidence: kept '${name}' (${res.size} bytes, sha256 ${res.sha}) at ${location}`);
	output(env, { kept: 'true', location, path });
	summary(
		env,
		[
			`**Evidence \`${name}\`** kept in dataplatform for ${days} days: \`${ns}/${path}\` (${(res.size / 1e6).toFixed(1)} MB).`,
			'',
			'```sh',
			`curl -sf -H "X-User-Key: $KEY" "$HADOKU_DATA_URL/data/${ns}/${path}" | tar -xz`,
			'```',
		].join('\n'),
	);
	if (Number.isFinite(days) && days >= 1) {
		const p = await prune({ url, key, ns, days });
		if (p.deleted.length) console.log(`keep-evidence: deleted evidence older than ${days} days: ${p.deleted.join(', ')}`);
		if (p.error) console.log(`::warning::keep-evidence: prune stopped (${p.error})`);
	}
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
	await main();
}
