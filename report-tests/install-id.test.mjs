import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hostedKeyRefusal, installHeaders, resetInstallHeaders } from './install-id.mjs';

const ID = '0123456789abcdef0123456789abcdef';

/** A fresh XDG_CONFIG_HOME, with `content` as its install-id when given. */
function config(content) {
	const dir = mkdtempSync(join(tmpdir(), 'install-id-'));
	if (content !== undefined) {
		mkdirSync(join(dir, 'hadoku'));
		writeFileSync(join(dir, 'hadoku', 'install-id'), content);
	}
	process.env.XDG_CONFIG_HOME = dir;
	return dir;
}

beforeEach(() => resetInstallHeaders());

test('a valid id is sent as X-Hadoku-Install, trimmed', () => {
	config(`${ID}\n`);
	assert.deepEqual(installHeaders(), { 'X-Hadoku-Install': ID });
});

test('no file sends nothing, and creates nothing', () => {
	const dir = config();
	assert.deepEqual(installHeaders(), {});
	assert.equal(existsSync(join(dir, 'hadoku')), false);
});

for (const [why, content] of [
	['upper case', ID.toUpperCase()],
	['too short', ID.slice(1)],
	['not hex', `${ID.slice(1)}g`],
	['empty', ''],
	['two lines', `${ID}\n${ID}\n`],
]) {
	test(`a malformed id (${why}) sends nothing`, () => {
		config(content);
		assert.deepEqual(installHeaders(), {});
	});
}

test('read once per process: a later change is not seen until reset', () => {
	config(ID);
	assert.deepEqual(installHeaders(), { 'X-Hadoku-Install': ID });
	config();
	assert.deepEqual(installHeaders(), { 'X-Hadoku-Install': ID });
	resetInstallHeaders();
	assert.deepEqual(installHeaders(), {});
});

test('a GitHub-hosted runner sends no key to hadoku.me or a subdomain', () => {
	const hosted = { RUNNER_ENVIRONMENT: 'github-hosted' };
	for (const url of ['https://hadoku.me/health/api/tests/runs', 'https://mgmt.hadoku.me/x', 'https://HADOKU.ME/']) {
		assert.match(hostedKeyRefusal(url, hosted), /GitHub-hosted runner sends no key/, url);
	}
});

test('a hosted runner may post anywhere else, and a self-hosted one anywhere', () => {
	const hosted = { RUNNER_ENVIRONMENT: 'github-hosted' };
	for (const url of ['http://127.0.0.1:5300/', 'https://nothadoku.me/', 'https://hadoku.me.example.com/', 'not a url', undefined]) {
		assert.equal(hostedKeyRefusal(url, hosted), null, String(url));
	}
	assert.equal(hostedKeyRefusal('https://hadoku.me/', { RUNNER_ENVIRONMENT: 'self-hosted' }), null);
	assert.equal(hostedKeyRefusal('https://hadoku.me/', {}), null);
});
