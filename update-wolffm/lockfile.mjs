// What a pnpm-lock.yaml resolves, read without a YAML dependency: the action
// runs before anything is installed that could parse one.
//
// Since 2026-12-08 a bump leaves a published package's `^` floor alone
// (keep-floors.mjs), so the manifest no longer says which version a repo is
// on. The lockfile does, and everything that asked the manifest asks here.

/** '5.14.25(react@19.0.0)' or '@hadoku/themes@5.14.25' -> '5.14.25'; a link: or anything else -> null. */
export function resolvedVersion(value) {
	const v = String(value ?? '').replace(/^['"]|['"]$/g, '');
	const m = v.match(/^(?:@?[^@()]+@)?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)(?:\(|$)/);
	return m ? m[1] : null;
}

const unquote = (s) => s.replace(/^['"]|['"]$/g, '');

/**
 * The `importers:` block: Map<importer dir, Map<`${field}/${name}`, { specifier, version }>>.
 * `version` is the resolved version string (resolvedVersion), or null for a
 * workspace link. Reads lockfile v6-v9 (a `specifier:`/`version:` pair under
 * each name) and the older one-line `name: version` form.
 */
export function importers(text) {
	const out = new Map();
	let inside = false;
	let importer = null;
	let field = null;
	let entry = null;
	for (const line of String(text).split('\n')) {
		if (!line.trim() || line.trimStart().startsWith('#')) continue;
		const indent = line.length - line.trimStart().length;
		const body = line.trim();
		if (indent === 0) {
			inside = body === 'importers:';
			continue;
		}
		if (!inside) continue;
		if (indent === 2) {
			importer = new Map();
			out.set(unquote(body.replace(/:$/, '')), importer);
			field = null;
		} else if (indent === 4 && importer) {
			field = body.replace(/:$/, '');
		} else if (indent === 6 && importer && field) {
			const m = body.match(/^('[^']+'|"[^"]+"|[^:]+):\s*(.*)$/);
			if (!m) continue;
			entry = { specifier: null, version: m[2] ? resolvedVersion(m[2]) : null };
			importer.set(`${field}/${unquote(m[1])}`, entry);
		} else if (indent === 8 && entry) {
			const m = body.match(/^(specifier|version):\s*(.*)$/);
			if (!m) continue;
			if (m[1] === 'specifier') entry.specifier = unquote(m[2]);
			else entry.version = resolvedVersion(m[2]);
		}
	}
	return out;
}

/** Every version of each @wolffm/* and @hadoku/* package the lockfile holds: Map<name, string[]>. */
export function packageVersions(text) {
	const out = new Map();
	let inside = false;
	for (const line of String(text).split('\n')) {
		if (!line.trim()) continue;
		const indent = line.length - line.trimStart().length;
		if (indent === 0) {
			inside = line.trim() === 'packages:';
			continue;
		}
		if (!inside || indent !== 2) continue;
		const m = unquote(line.trim().replace(/:$/, '')).match(/^\/?(@(?:wolffm|hadoku)\/[^@]+)@(\d+\.\d+\.\d+)(?:\(|$)/);
		if (m) out.set(m[1], [...(out.get(m[1]) ?? []), m[2]]);
	}
	return out;
}

const parts = (v) => String(v).split('-')[0].split('.').map(Number);

/** a < b, a == b, a > b as -1, 0, 1, on major.minor.patch. */
export function compare(a, b) {
	const x = parts(a);
	const y = parts(b);
	for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i] ? 1 : -1;
	return 0;
}

/** The newest of a list of versions, or null for an empty one. */
export const newest = (versions) => versions.reduce((best, v) => (best === null || compare(v, best) > 0 ? v : best), null);
