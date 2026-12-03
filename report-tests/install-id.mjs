/**
 * This machine's installation id as the `X-Hadoku-Install` header, sent beside
 * `X-User-Key` on every keyed request to hadoku.me.
 *
 * The edge pages the operator when a key is used from a network it has not
 * seen for that identity, unless the request carries an installation id it
 * knows, and hokon's NordVPN exit changes. dev-vault creates the id at
 * `$XDG_CONFIG_HOME/hadoku/install-id` (default `~/.config`); this only reads
 * it, once per process. No file, or one that is not 32 hex characters (a
 * hosted runner, a claw dev-vault never ran on), sends nothing.
 *
 * Shared by report-tests' post.mjs and report-e2e's evidence.mjs and
 * window.mjs. The shell callers (repo-action, vault-fetch, wait-for-live,
 * report-job, report-e2e) read the same file the same way.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const INSTALL_ID = /^[0-9a-f]{32}$/;

/** @type {Record<string, string> | undefined} */
let cached;

/** @returns {Record<string, string>} */
export function installHeaders() {
	if (cached) return cached;
	cached = {};
	const path = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'hadoku', 'install-id');
	let id;
	try {
		id = readFileSync(path, 'utf8').trim();
	} catch (err) {
		// No file is the normal case on a hosted runner. One that exists but
		// cannot be read is worth saying once.
		if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') console.log(`::warning::cannot read ${path}: ${err.code}`);
		return cached;
	}
	if (INSTALL_ID.test(id)) cached = { 'X-Hadoku-Install': id };
	return cached;
}

/** Tests only: forget the id read so far. */
export function resetInstallHeaders() {
	cached = undefined;
}
