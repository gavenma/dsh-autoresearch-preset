import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createLibraries, withNativePublishLock } from '../src/research-orchestrator.mjs'

function spawnLock(argv) {
  const child = spawn(argv[0], argv.slice(1), { stdio: ['pipe', 'pipe', 'inherit'] })
  const done = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (exitCode) => resolve({ exitCode }))
  })
  return { stdin: child.stdin, stdout: child.stdout, done }
}

const base = await fs.mkdtemp(path.join(os.tmpdir(), 'autoresearch-publish-takeover-'))
const { publishProjectDeliverables, hashFile } = createLibraries.helpers
const { digestOf } = createLibraries.core
const projectId = 'takeover-project'
const outputDir = path.join(base, 'outputs', projectId)
const staging = path.join(base, 'outputs', '.publish-tmp-' + digestOf(projectId))
const manifestPath = path.join(outputDir, 'MANIFEST.json')
const destination = path.join(outputDir, 'final.md')
const source = path.join(base, 'candidate.md')
const stat = async (p) => {
  try { return await fs.lstat(p) } catch (error) { if (error.code !== 'ENOENT') throw error }
}
const ensureDir = (p) => fs.mkdir(p, { recursive: true })
const writeJson = (p, value) => fs.writeFile(p, JSON.stringify(value))
const readJson = async (p) => (await stat(p)) ? JSON.parse(await fs.readFile(p, 'utf8')) : undefined
let wipeCommittedMarker = false
const fops = {
  withPublishLock: (lockPath, task) => withNativePublishLock(lockPath, spawnLock, task),
  lstat: async (p) => {
    const info = await stat(p)
    if (info) return { type: info.isSymbolicLink() ? 'symlink' : info.isDirectory() ? 'directory' : 'file' }
  },
  stat, readJson, ensureDir,
  resolveTarget: (p) => p,
  exists: async (p) => Boolean(await stat(p)),
  readBytes: async (p) => fs.readFile(p),
  writeJson: (p, value) => {
    if (wipeCommittedMarker && p === path.join(staging, 'marker.json') && value.state === 'committed') throw new Error('simulated crash before marking staging committed')
    return writeJson(p, value)
  },
  listDir: async (p) => (await fs.readdir(p, { withFileTypes: true })).map((item) => ({ name: item.name, dir: item.isDirectory() })),
  copy: fs.copyFile,
  remove: (p) => fs.rm(p, { force: true }),
  removeTree: (p) => fs.rm(p, { force: true, recursive: true }),
}
await fs.writeFile(source, 'committed bytes\n')
const computed = {
  ok: true, warnings: [], entries: [{ sourceAbs: source, sourcePath: 'candidate.md', destinationPath: 'final.md', rule: 'declared-deliverable', requiredBy: [], hash: await hashFile(fops, source) }],
}
let release
const hold = new Promise((resolve) => { release = resolve })
let entered
const enteredCommit = new Promise((resolve) => { entered = resolve })
let journalDigest = null
const first = publishProjectDeliverables(fops, base, 'outputs', projectId, computed, {
  runId: 'first-run',
  readCommittedManifestDigest: async () => journalDigest,
  beforeCommit: async (manifest) => {
    journalDigest = await hashFile(fops, manifest)
    entered()
    await hold
  },
})

try {
  await Promise.race([enteredCommit, first.then((result) => assert.fail(JSON.stringify(result)))])
  const contender = await publishProjectDeliverables(fops, base, 'outputs', projectId, computed, { runId: 'second-run' })
  assert.equal(contender.ok, false)
  assert.match(contender.errors.join(' '), /another publisher is active/)
  assert.equal((await readJson(path.join(staging, 'marker.json'))).runId, 'first-run')

  wipeCommittedMarker = true
  release()
  const committed = await first
  assert.equal(committed.ok, true, JSON.stringify(committed))
  assert.match(committed.cleanupErrors.join(' '), /simulated crash/)
  assert.equal((await readJson(path.join(staging, 'marker.json'))).state, 'installing')

  // The successor must keep committed files even if its own contender input
  // cannot publish. A rollback would erase this first release before failing.
  wipeCommittedMarker = false
  await fs.writeFile(source, 'source changed after preparation\n')
  let reads = 0
  const successor = await publishProjectDeliverables(fops, base, 'outputs', projectId, computed, {
    runId: 'second-run',
    readCommittedManifestDigest: async () => { reads++; return journalDigest },
  })
  assert.equal(successor.ok, false)
  assert.equal(reads, 1)
  assert.match(successor.errors.join(' '), /source changed between preflight and computation/)
  assert.equal(await fs.readFile(destination, 'utf8'), 'committed bytes\n')
  assert.equal(await hashFile(fops, manifestPath), journalDigest)
  assert.equal(await stat(staging), undefined)

  // Hold the same inode from a separate Node process. Killing the coordinator
  // closes the lock holder's input and lets another live publisher acquire it.
  const lockPath = path.join(base, 'outputs', '.publish-lock-' + digestOf(projectId))
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { spawn } from 'node:child_process'
    import { withNativePublishLock } from ${JSON.stringify(pathToFileURL(path.resolve('src/research-orchestrator.mjs')).href)}
    await withNativePublishLock(process.argv[1], (argv) => {
      const proc = spawn(argv[0], argv.slice(1), { stdio: ['pipe', 'pipe', 'inherit'] })
      return { stdin: proc.stdin, stdout: proc.stdout, done: new Promise((resolve, reject) => {
        proc.once('error', reject)
        proc.once('close', (exitCode) => resolve({ exitCode }))
      }) }
    }, () => new Promise(() => process.stdout.write('ready')))
  `, lockPath], { stdio: ['ignore', 'pipe', 'inherit'] })
  const childExited = new Promise((resolve) => child.once('close', resolve))
  try {
    const ready = await Promise.race([new Promise((resolve) => child.stdout.once('data', resolve)), childExited]);
    assert.equal(String(ready), 'ready')
    await assert.rejects(withNativePublishLock(lockPath, spawnLock, async () => {}), /another publisher is active/)
  } finally {
    child.kill('SIGKILL')
    await childExited
  }
  // The OS releases the inode lock asynchronously when the orphan sees EOF.
  const probe = spawn('flock', ['-w', '5', lockPath, '/bin/true'], { stdio: 'inherit' })
  const exit = await new Promise((resolve, reject) => { probe.once('error', reject); probe.once('close', resolve) })
  assert.equal(exit, 0)
} finally {
  release()
  await first
  assert.equal(path.dirname(base), os.tmpdir())
  assert.match(path.basename(base), /^autoresearch-publish-takeover-/)
  await fs.rm(base, { recursive: true, force: true })
}

console.log('publish takeover: native exclusion, crash release, and committed recovery passed')
