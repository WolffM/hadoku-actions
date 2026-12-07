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
 *
 * hostedKeyRefusal is the other half: a reporter on a GitHub-hosted runner
 * sends no key to hadoku.me at all. Such a runner has no id, so the edge
 * knows it only by its network, and it leaves from a new Azure /24 every job:
 * each keyed post read as the repo's key used from a new network and paged
 * the auth channel (hadoku-scraper#114, three SDK publishes). report-job and
 * report-e2e's shell post apply the same rule.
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

/**
 * Why a reporter must not send its key to `endpoint` from this runner, or
 * null when it may. Only hadoku.me and its subdomains: the self-tests post to
 * local stand-ins from hosted runners, and those page nobody.
 *
 * @param {string | undefined} endpoint
 * @param {Record<string, string | undefined>} [env]
 * @returns {string | null}
 */
export function hostedKeyRefusal(endpoint, env = process.env) {
	if (env.RUNNER_ENVIRONMENT !== 'github-hosted') return null;
	let host;
	try {
		host = new URL(String(endpoint)).hostname;
	} catch {
		return null;
	}
	if (host !== 'hadoku.me' && !host.endsWith('.hadoku.me')) return null;
	return 'a GitHub-hosted runner sends no key to hadoku.me: it leaves from a new network every job, and the edge pages the auth channel for a key used from one (WolffM/hadoku-scraper#114)';
}

/** Tests only: forget the id read so far. */
export function resetInstallHeaders() {
	cached = undefined;
}
