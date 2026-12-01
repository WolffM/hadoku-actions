// Resolves, ONCE, the version every @wolffm/* dependency is bumped to, and
// waits until npmjs can actually serve each one that installs from there.
//
// Why once: `pnpm update --latest` re-read "latest" on every retry, so during a
// publish burst each retry chased a newer release whose tarball was not up yet
// either (cardtable, 2026-11-17: 0.45.106, then 0.45.107, then out of retries).
// The pinned specs this prints are what the update step installs, every attempt.
//
// Why the tarball: npmjs lists a version in its packument minutes before the
// .tgz serves. Measured 2026-11-17, from the registry's publish time to a 404
// still seen on the tarball: rooms-protocol 0.45.106 4m16s, service-kernel
// 0.1.61 3m59s, platform-wire 0.1.33 4m39s, rooms-client 0.45.108 4m49s. The
// 404s are not edge-cached (no cf-cache-status), so polling does no harm.
//
// Why each version has its own clock (#13): npmjs is slow at both ends, and a
// budget counted from this job's start cannot cover it inside a 10-minute job.
// A publisher notifies before its npmjs job runs; npm then lists a version
// 1-6 min after it accepts the publish, and GitHub Packages -> npmjs listing
// measured p50 114 s, p95 373 s, p99 607 s, max 902 s over 1585 versions
// (2026-11-17 to 12-01). So each pending version is judged against the
// registry's own timestamps: unlisted, NPMJS_LIST_S from its GitHub Packages
// publish; listed, NPMJS_SERVE_S from npmjs's listing. Past that, npmjs has
// failed and this fails. Still inside it when this job's WAIT_BUDGET_S runs out,
// the wait is handed to a fresh run (a `DISPATCH_EVENT` repository_dispatch to
// this repo) instead of failing red for a publish that is only slow. The
// windows are absolute times, so the chain of fresh runs ends by itself.
//
// Env: WAIT_BUDGET_S, POLL_S, RECURSIVE, NPMJS_LIST_S, NPMJS_SERVE_S, and for
// a hand-off DISPATCH_EVENT, GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_API_URL,
// GITHUB_RUN_ID. Writes `specs`, `deadline`, `resolved-at` (when "latest" was
// read; the assert forgives only releases published after it) and `deferred`
// to $GITHUB_OUTPUT.
import { execFile } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { promisify } from 'node:util'

const run = promisify(execFile)
const GH = 'https://npm.pkg.github.com'
const NPMJS = 'https://registry.npmjs.org'
const EXACT = /^\d+\.\d+\.\d+$/

const budget = Number(process.env.WAIT_BUDGET_S)
const poll = Number(process.env.POLL_S)
const listS = Number(process.env.NPMJS_LIST_S)
const serveS = Number(process.env.NPMJS_SERVE_S)
if (![budget, poll, listS, serveS].every(n => n > 0)) throw new Error('WAIT_BUDGET_S, POLL_S, NPMJS_LIST_S and NPMJS_SERVE_S must be positive numbers')
const started = Date.now()
const deadline = started + budget * 1000

async function view(spec, field, registry) {
  try {
    const { stdout } = await run('npm', ['view', spec, field, '--json', `--registry=${registry}`])
    return stdout.trim() ? JSON.parse(stdout) : null
  } catch {
    return null
  }
}

const iso = ms => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z')

// The window npmjs has to serve real@version, from the registries' own
// timestamps, or null when neither registry dates it. A publish is never
// re-dated, so GitHub Packages' time is read once per package.
const ghTimes = new Map()
async function window({ real, version }) {
  const listed = Date.parse((await view(real, 'time', NPMJS) || {})[version])
  if (!isNaN(listed)) return { until: listed + serveS * 1000, why: `npmjs listed it at ${iso(listed)} and has had ${serveS}s to serve its tarball` }
  const short = real.slice('@hadoku/'.length)
  if (!ghTimes.has(short)) ghTimes.set(short, view(`@wolffm/${short}`, 'time', GH))
  const published = Date.parse((await ghTimes.get(short) || {})[version])
  if (!isNaN(published)) return { until: published + listS * 1000, why: `GitHub Packages has had it since ${iso(published)}, and npmjs has had ${listS}s to list it` }
  return null
}

// A fresh run of this workflow, for a wait that would outlast this job.
async function handOff(pending) {
  const { GITHUB_TOKEN: token, GITHUB_REPOSITORY: repo, DISPATCH_EVENT: event } = process.env
  if (!token || !repo || !event) return 'no token, repository or event to dispatch with'
  const api = process.env.GITHUB_API_URL || 'https://api.github.com'
  const res = await fetch(`${api}/repos/${repo}/dispatches`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'content-type': 'application/json' },
    body: JSON.stringify({ event_type: event, client_payload: { npmjs_pending: pending, deferred_from_run: process.env.GITHUB_RUN_ID || null } }),
  }).catch(e => ({ ok: false, status: String(e) }))
  return res.ok ? null : `the dispatch answered ${res.status}`
}

// The manifests the update step will touch: every one under the working
// directory when recursive, else only its own.
const manifests = process.env.RECURSIVE === 'true'
  ? (await run('git', ['ls-files', '*package.json'])).stdout.split('\n').filter(m => m && !m.includes('node_modules'))
  : ['package.json']

// name -> real npmjs name when it is an @hadoku/* alias, else null.
const deps = new Map()
for (const m of manifests) {
  let pkg
  try { pkg = JSON.parse(readFileSync(m, 'utf8')) } catch { continue }
  for (const field of ['dependencies', 'devDependencies']) {
    for (const [name, range] of Object.entries(pkg[field] || {})) {
      if (!name.startsWith('@wolffm/')) continue
      const r = String(range)
      if (r.startsWith('workspace:')) continue
      const alias = (r.match(/^npm:(@hadoku\/[^@]+)@/) || [])[1] || null
      if (deps.has(name) && deps.get(name) !== alias) {
        // One pinned spec cannot keep both forms; no consumer does this today.
        console.log(`::error::${name} is declared both as ${deps.get(name) || 'itself'} and as ${alias || 'itself'}; pick one`)
        process.exit(1)
      }
      deps.set(name, alias)
    }
  }
}

// GitHub Packages is where a release lands first, so its latest is the target
// for both forms. An alias it cannot read falls back to npmjs's own latest.
const specs = []
const awaited = new Map() // "@hadoku/x@1.2.3" -> { real, version }
const pending = new Set() // keys of awaited that npmjs does not serve yet
await Promise.all([...deps].map(async ([name, alias]) => {
  let version = await view(name, 'version', GH)
  if (!version && alias) {
    version = await view(alias, 'version', NPMJS)
    if (version) console.log(`::notice::${name}: GitHub Packages unreadable; targeting npmjs's latest ${alias}@${version}`)
  }
  if (!version) {
    console.log(`::error::${name}: no registry would say what its latest version is`)
    process.exitCode = 1
    return
  }
  specs.push(alias ? `${name}@npm:${alias}@${version}` : `${name}@${version}`)
  if (alias) {
    awaited.set(`${alias}@${version}`, { real: alias, version })
    pending.add(`${alias}@${version}`)
  }
}))
if (process.exitCode) process.exit(process.exitCode)

// Waits until npmjs lists real@version and its tarball answers 200. Then the
// same for every @hadoku/* it pins to an exact version, which pnpm fetches in
// the same install (bomberman, 2026-11-17: platform-wire 0.1.28 under
// game-server 0.1.28, ERR_PNPM_NO_MATCHING_VERSION).
async function served({ real, version }) {
  const tarball = await view(`${real}@${version}`, 'dist.tarball', NPMJS)
  if (!tarball) return false
  const res = await fetch(tarball, { method: 'HEAD' }).catch(() => null)
  if (!res?.ok) return false
  const children = await view(`${real}@${version}`, 'dependencies', NPMJS) || {}
  for (const range of Object.values(children)) {
    const [, childReal, childVersion] = String(range).match(/^npm:(@hadoku\/[^@]+)@(.+)$/) || []
    const key = `${childReal}@${childVersion}`
    if (childReal && EXACT.test(childVersion) && !awaited.has(key)) {
      awaited.set(key, { real: childReal, version: childVersion })
      pending.add(key)
    }
  }
  return true
}

const output = o => appendFileSync(process.env.GITHUB_OUTPUT, Object.entries(o).map(([k, v]) => `${k}=${v}\n`).join(''))

while (pending.size) {
  const round = [...pending]
  const ok = await Promise.all(round.map(k => served(awaited.get(k))))
  round.forEach((k, i) => ok[i] && pending.delete(k))
  if (!pending.size) break
  const windows = await Promise.all([...pending].map(async k => [k, await window(awaited.get(k))]))
  const now = Date.now()
  // Only a version this round checked and found unserved can be overdue. An
  // exact dependency is discovered by the round that serves its parent, so it
  // is pending unchecked; judged then, an old long-served one read as overdue
  // and failed the run (bomberman 46741675349).
  const overdue = windows.filter(([k, w]) => round.includes(k) && w && w.until <= now)
  if (overdue.length) {
    for (const [k, w] of overdue) console.log(`::error::npmjs still does not serve ${k} (listed and its tarball): ${w.why}. Did its publish-npmjs run fail?`)
    process.exit(1)
  }
  if (now + poll * 1000 >= deadline) {
    const undated = windows.filter(([, w]) => !w).map(([k]) => k)
    const refused = undated.length ? null : await handOff([...pending])
    if (undated.length || refused) {
      for (const k of pending) console.log(`::error::npmjs still does not serve ${k} (listed and its tarball) after this job's ${budget}s, and ${undated.includes(k) ? 'no registry dates its publish' : `could not hand the wait to a fresh run: ${refused}`}. Did its publish-npmjs run fail?`)
      process.exit(1)
    }
    for (const [k, w] of windows) console.log(`::notice::npmjs does not serve ${k} yet, but is still inside its window (${w.why}; until ${iso(w.until)}). This job's ${budget}s are up, so a fresh run takes the wait over: dispatched ${process.env.DISPATCH_EVENT}.`)
    output({ specs: '', deadline: Math.floor(deadline / 1000), 'resolved-at': Math.floor(started / 1000), deferred: 'true' })
    process.exit(0)
  }
  console.log(`::notice::waiting for npmjs to serve ${[...pending].join(', ')} (${Math.round((Date.now() - started) / 1000)}s of ${budget}s)`)
  await new Promise(r => setTimeout(r, poll * 1000))
}

specs.sort()
console.log(`Pinned for every attempt: ${specs.join(' ') || '(no @wolffm dependencies)'}`)
output({ specs: specs.join(' '), deadline: Math.floor(deadline / 1000), 'resolved-at': Math.floor(started / 1000), deferred: 'false' })
