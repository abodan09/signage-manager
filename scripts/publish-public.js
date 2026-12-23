/**
 * Publishes Signage Manager's public side: the downloads and the website.
 *
 * The source code lives in a PRIVATE repo (abodan09/signage-manager-src).
 * Everything that customers' machines read lives in the PUBLIC repo
 * abodan09/signage-manager, which holds only the website (docs/) and copies
 * of the releases. That address is built into every installed copy: the
 * desktop updater, the Android TV, Tizen and webOS apps, and the download
 * gateway at signage-api.frozenbit.eu. So the public repo must keep that
 * exact name, and every release must reach it.
 *
 * CI builds each tagged release and publishes it in the private repo. This
 * script copies it to the public one: same tag, title, notes, file names and
 * labels. Every file is checked against the sha256 GitHub recorded for the
 * original, and the release only goes public once all of its files match.
 *
 *   node scripts/publish-public.js release v1.9.2   copy one release
 *   node scripts/publish-public.js release --all    copy every published release, oldest first
 *   node scripts/publish-public.js docs             publish the committed docs/ as the website
 *
 * It is safe to run again after a failure: files that already match are skipped.
 * Needs `gh` logged in with access to both repos. Override the repos with
 * SRC_REPO and PUBLIC_REPO.
 */
const { execFileSync } = require('child_process')
const crypto = require('crypto')
const fs = require('fs')
const os = require('os')
const path = require('path')

const SRC = process.env.SRC_REPO || 'abodan09/signage-manager-src'
const DST = process.env.PUBLIC_REPO || 'abodan09/signage-manager'
const repoRoot = path.resolve(__dirname, '..')

function gh(args, opts = {}) {
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts })
}
const ghJson = args => JSON.parse(gh(args))

function semver(tag) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(tag)
  return m ? [+m[1], +m[2], +m[3]] : [0, 0, 0]
}
function cmpTag(a, b) {
  const x = semver(a), y = semver(b)
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i]
  return 0
}

// Includes drafts when the caller can see them (the owner can).
function listReleases(repo) {
  const pages = ghJson(['api', '--paginate', '--slurp', `repos/${repo}/releases?per_page=100`])
  return pages.flat()
}

function sha256File(file) {
  const h = crypto.createHash('sha256')
  const fd = fs.openSync(file, 'r')
  const buf = Buffer.alloc(4 * 1024 * 1024)
  let n
  while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n))
  fs.closeSync(fd)
  return 'sha256:' + h.digest('hex')
}

function downloadAsset(asset, file) {
  // By asset id, not by tag: a repo can hold a stale draft with the same tag.
  const fd = fs.openSync(file, 'w')
  try {
    execFileSync('gh', ['api', '-H', 'Accept: application/octet-stream',
      `repos/${SRC}/releases/assets/${asset.id}`], { stdio: ['ignore', fd, 'inherit'] })
  } finally {
    fs.closeSync(fd)
  }
}

function retry(what, fn, tries = 4) {
  for (let i = 1; ; i++) {
    try { return fn() } catch (err) {
      if (i >= tries) throw err
      console.log(`    ${what} failed (attempt ${i}/${tries}), retrying: ${String(err.message || err).split('\n')[0]}`)
      execFileSync(process.execPath, ['-e', `setTimeout(()=>{}, ${i * 5000})`])
    }
  }
}

function mirrorRelease(src, makeLatest, dstReleases) {
  const tag = src.tag_name
  console.log(`\n${tag}  (${src.assets.length} files${makeLatest ? ', will be marked latest' : ''})`)

  let dst = dstReleases.find(r => r.tag_name === tag)
  if (!dst) {
    const tmp = path.join(os.tmpdir(), `sm-release-${process.pid}.json`)
    fs.writeFileSync(tmp, JSON.stringify({
      tag_name: tag, target_commitish: 'main', name: src.name || tag,
      body: src.body || '', draft: true, prerelease: !!src.prerelease,
    }))
    dst = ghJson(['api', '-X', 'POST', `repos/${DST}/releases`, '--input', tmp])
    fs.unlinkSync(tmp)
    console.log('  created as a draft')
  } else if ((dst.name || '') !== (src.name || '') || (dst.body || '') !== (src.body || '')) {
    const tmp = path.join(os.tmpdir(), `sm-release-${process.pid}.json`)
    fs.writeFileSync(tmp, JSON.stringify({ name: src.name || tag, body: src.body || '' }))
    dst = ghJson(['api', '-X', 'PATCH', `repos/${DST}/releases/${dst.id}`, '--input', tmp])
    fs.unlinkSync(tmp)
    console.log('  title/notes updated to match')
  }

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-mirror-'))
  try {
    for (const a of src.assets) {
      const have = dst.assets.find(x => x.name === a.name)
      if (have && have.digest === a.digest && (have.label || '') === (a.label || '')) {
        console.log(`  = ${a.name}`)
        continue
      }
      if (have) {
        gh(['api', '-X', 'DELETE', `repos/${DST}/releases/assets/${have.id}`])
        console.log(`  - ${a.name} (did not match, replacing)`)
      }
      const file = path.join(work, a.name)
      retry(`download ${a.name}`, () => {
        downloadAsset(a, file)
        const got = sha256File(file)
        if (got !== a.digest) throw new Error(`downloaded ${a.name} has ${got}, expected ${a.digest}`)
      })
      const spec = a.label ? `${file}#${a.label}` : file
      retry(`upload ${a.name}`, () => gh(['release', 'upload', tag, spec, '-R', DST, '--clobber']))
      fs.unlinkSync(file)
      console.log(`  + ${a.name}  ${(a.size / 1048576).toFixed(1)} MB`)
    }
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }

  // Check every file against the original's sha256 before it goes public.
  // GitHub fills in a fresh upload's digest shortly after, so allow a moment.
  let check
  for (let i = 0; i < 6; i++) {
    check = ghJson(['api', `repos/${DST}/releases/${dst.id}`])
    if (check.assets.every(x => x.digest)) break
    execFileSync(process.execPath, ['-e', 'setTimeout(()=>{}, 3000)'])
  }
  const problems = []
  for (const a of src.assets) {
    const d = check.assets.find(x => x.name === a.name)
    if (!d) problems.push(`${a.name} missing`)
    else if (d.digest !== a.digest) problems.push(`${a.name} digest ${d.digest} != ${a.digest}`)
    else if (d.size !== a.size) problems.push(`${a.name} size ${d.size} != ${a.size}`)
  }
  const extra = check.assets.filter(d => !src.assets.some(a => a.name === d.name))
  for (const d of extra) problems.push(`${d.name} is not in the original`)
  if (problems.length) throw new Error(`${tag} does not match the original:\n  ${problems.join('\n  ')}`)

  if (check.draft || makeLatest) {
    const args = ['api', '-X', 'PATCH', `repos/${DST}/releases/${dst.id}`,
      '-F', 'draft=false', '-f', `make_latest=${makeLatest ? 'true' : 'false'}`]
    gh(args)
    console.log(`  published${makeLatest ? ' as latest' : ''}; all ${src.assets.length} files verified`)
  } else {
    console.log(`  already public; all ${src.assets.length} files verified`)
  }
}

function releases(which) {
  const src = listReleases(SRC).filter(r => !r.draft)
  const dstReleases = listReleases(DST)
  const publicLatest = dstReleases.filter(r => !r.draft && !r.prerelease)
    .map(r => r.tag_name).sort(cmpTag).pop()

  let todo
  if (which === '--all') {
    todo = src.slice().sort((a, b) => cmpTag(a.tag_name, b.tag_name))
  } else {
    const one = src.find(r => r.tag_name === which)
    if (!one) throw new Error(`${SRC} has no published release ${which}. Has CI finished, and is it out of draft?`)
    todo = [one]
  }
  const newest = src.filter(r => !r.prerelease).map(r => r.tag_name).sort(cmpTag).pop()

  for (const r of todo) {
    const makeLatest = !r.prerelease && r.tag_name === newest &&
      (!publicLatest || cmpTag(r.tag_name, publicLatest) >= 0)
    mirrorRelease(r, makeLatest, dstReleases)
  }

  const latest = ghJson(['api', `repos/${DST}/releases/latest`])
  console.log(`\nDone. ${DST} latest release is now ${latest.tag_name}.`)
}

function docs() {
  // Only what is committed goes out, never half-finished edits in the working tree.
  const dirty = execFileSync('git', ['status', '--porcelain', '--', 'docs'], { cwd: repoRoot, encoding: 'utf8' })
  if (dirty.trim()) console.log(`Note: docs/ has uncommitted changes; publishing the committed version only:\n${dirty}`)

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-docs-'))
  try {
    const clone = path.join(work, 'public')
    gh(['repo', 'clone', DST, clone, '--', '--depth', '1', '-q'])
    fs.rmSync(path.join(clone, 'docs'), { recursive: true, force: true })
    const tar = execFileSync('git', ['archive', '--format=tar', 'HEAD', 'docs'], { cwd: repoRoot, maxBuffer: 256 * 1024 * 1024 })
    execFileSync('tar', ['-x', '-f', '-'], { cwd: clone, input: tar })
    // Commit as the GitHub account's private noreply address, so the public
    // repo never shows a real email.
    const me = ghJson(['api', 'user'])
    const ident = ['-c', `user.name=${me.login}`, '-c', `user.email=${me.id}+${me.login}@users.noreply.github.com`]
    const git = args => execFileSync('git', [...ident, ...args], { cwd: clone, encoding: 'utf8' })
    git(['add', '-A', 'docs'])
    if (!git(['status', '--porcelain']).trim()) {
      console.log('The website is already up to date.')
      return
    }
    console.log(git(['status', '--short']))
    git(['commit', '-q', '-m', 'Update website'])
    git(['push', '-q', 'origin', 'HEAD'])
    console.log(`Pushed. GitHub Pages rebuilds https://signage.frozenbit.eu within a minute or two.`)
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
}

const [cmd, arg] = process.argv.slice(2)
try {
  if (cmd === 'release' && arg) releases(arg)
  else if (cmd === 'docs') docs()
  else {
    console.log('Usage:\n  node scripts/publish-public.js release vX.Y.Z\n  node scripts/publish-public.js release --all\n  node scripts/publish-public.js docs')
    process.exit(2)
  }
} catch (err) {
  console.error(`\nFAILED: ${err.message || err}`)
  process.exit(1)
}
