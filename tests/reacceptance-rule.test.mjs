// Re-acceptance semantics (docs/preset-issues.md §8.1(3), §8.2, §8.3) and the
// finalize-side persisted integration-digest consumer (§8.1(1)).
//
// §8.3 — recording acceptance at a nodeRevision that does not match the
// journal fails closed with the RULE in the same message: a superseding
// acceptance for revision N must be recorded at nodeRevision N; same revision,
// new receipt supersedes the previous one. Re-accepting the same revision
// succeeds and SUPERSEDES the previous acceptance.json (the old receipt is
// never mutated in place — it is replaced by the next current record, and the
// journal revision does not move).
// §8.1 — finalize reads the integration input digest the preflight persisted
// in the journal when the argument is omitted, and fails closed when a
// supplied digest disagrees with it (the producer side lives in
// autoresearch_integration_preflight).
//
// Imports the SOURCE modules (not the generated bundles) so the regressions
// run before `npm run build:preset`.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn as nodeSpawn } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { plan as canonicalPlan, node as canonicalNode, criterion } from './helpers/canonical-fixtures.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const core = await import(pathToFileURL(path.join(root, 'src', 'autoresearch-core.mjs')).href)
const { default: orchestrator, createLibraries: lib } = await import(pathToFileURL(path.join(root, 'src', 'research-orchestrator.mjs')).href)

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex')
const tempRoots = []

async function makeTemp(prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempRoots.push(dir)
  return dir
}
async function write(base, rel, content) {
  const abs = path.isAbsolute(rel) ? rel : path.join(base, rel)
  await fs.mkdir(path.dirname(abs), { recursive: true })
  await fs.writeFile(abs, content)
  return abs
}

// ── §8.3: the revision-mismatch error states the rule ──────────────────────
const baseDir = await makeTemp('autoresearch-reacceptance-')
const fileService = {
  async resolve(target, options = {}) { return path.isAbsolute(target) ? target : path.resolve(options.cwd ?? baseDir, target) },
  async readText(target) { return await fs.readFile(target, 'utf8') },
  async writeText(target, content, options = {}) {
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.writeFile(target, content, options.kind === 'createIfAbsent' ? { flag: 'wx' } : undefined)
  },
  async readBytes(target, _options, maxBytes) {
    const data = await fs.readFile(target)
    if (!maxBytes) return data
    const copy = new Uint8Array(Math.min(data.length, maxBytes))
    copy.set(data.subarray(0, copy.length))
    return copy
  },
  async stat(target) { try { return await fs.stat(target) } catch { return undefined } },
  async lstat(target) {
    try {
      const info = await fs.lstat(target)
      return { type: info.isSymbolicLink() ? 'symlink' : info.isDirectory() ? 'directory' : 'file', size: info.size }
    } catch { return undefined }
  },
  async listDir(target) {
    try { return (await fs.readdir(target, { withFileTypes: true })).map((entry) => ({ name: entry.name, type: entry.isDirectory() ? 'directory' : 'file', dir: entry.isDirectory() })) } catch { return [] }
  },
  async readJson(target) { try { return JSON.parse(await fs.readFile(target, 'utf8')) } catch { return undefined } },
  async writeJson(target, value) { await fs.mkdir(path.dirname(target), { recursive: true }); await fs.writeFile(target, JSON.stringify(value, null, 2) + '\n') },
  async ensureDir(target) { await fs.mkdir(target, { recursive: true }) },
  async removeTree(target) { await fs.rm(target, { recursive: true, force: true }) },
  async copy(source, destination) { await fs.mkdir(path.dirname(destination), { recursive: true }); await fs.copyFile(source, destination) },
}
const registered = new Map()
// A real subprocess seam: the confined fops builds directories through it
// (there is no latexmk call for markdown acceptance).
function findExecutable(name) {
  if (name.includes('/')) {
    try { fsSync.accessSync(name, fsSync.constants.X_OK); return name } catch { return null }
  }
  for (const dir of String(process.env.PATH ?? '').split(':')) {
    if (!dir) continue
    const candidate = path.join(dir, name)
    try { fsSync.accessSync(candidate, fsSync.constants.X_OK); return candidate } catch {}
  }
  return null
}
const subprocess = {
  async resolveExecutable(name) {
    const found = findExecutable(name)
    if (!found) throw new Error('Executable not resolvable: ' + name)
    return found
  },
  spawn({ argv, cwd }) {
    const child = nodeSpawn(argv[0], argv.slice(1), { cwd: cwd ?? baseDir })
    const out = []
    const err = []
    child.stdout.on('data', (chunk) => out.push(chunk))
    child.stderr.on('data', (chunk) => err.push(chunk))
    const done = new Promise((resolve) => {
      child.on('close', (code) => resolve({ exitCode: code ?? 1 }))
      child.on('error', () => resolve({ exitCode: 127 }))
    })
    return {
      done,
      collected: {
        stdout: { readFrom: async () => ({ text: Buffer.concat(out).toString('utf8') }) },
        stderr: { readFrom: async () => ({ text: Buffer.concat(err).toString('utf8') }) },
      },
    }
  },
}
orchestrator.apply({
  get(name) {
    if (name === 'fs') return fileService
    if (name === 'subprocess') return subprocess
    if (name === 'tools') return { register(definition) { registered.set(definition.name, definition) } }
    return undefined
  },
})
const exec = { agent: { session: { header: { cwd: baseDir, delegationDepth: 0 } } } }
const initRun = registered.get('autoresearch_init_run')
const recordAcceptance = registered.get('autoresearch_record_acceptance')

const projectId = 'reaccept-proj'
const plan = canonicalPlan({
  projectId,
  projectName: 'Re-acceptance',
  revision: 1,
  approvedAt: '2026-01-01T00:00:00.000Z',
  projectContract: {
    goal: 'Prove the same-revision supersede rule.',
    deliverables: ['final.md'],
    acceptance: [criterion('PROJECT-01', 'Complete.')],
    test: '',
    wordBudget: null,
    rebuildable: false,
    diagnosticMappings: [],
  },
  nodes: [
    canonicalNode({
      id: 'integration',
      kind: 'integration',
      artifactFormat: 'markdown',
      roles: ['research_integration_editor', 'research_integration_verifier'],
      expectedOutcome: 'Final report.',
      acceptance: [criterion('INT-01', 'Final.')],
      outputContract: { artifactPath: 'final.md' },
    }),
  ],
})
assert.equal(core.validatePlan(plan).ok, true, 'fixture plan must validate: ' + core.validatePlan(plan).errors?.join('; '))
const projectDir = path.join(baseDir, '.research-agent', 'projects', projectId)
await write(projectDir, 'plan.json', JSON.stringify(plan, null, 2) + '\n')
await write(projectDir, 'state.json', JSON.stringify(lib.projectstate.emptyState(plan), null, 2) + '\n')
const init = await initRun.execute({ projectId, nodeId: 'integration', issueId: 'REACCEPT-INT', issueTitle: 'integration', sourceType: 'local' }, exec)
assert.equal(init.unbound, false, 'the run must bind to the node contract')
const runDirAbs = path.join(baseDir, init.runDir)
const acceptancePath = path.join(runDirAbs, 'acceptance.json')
const statePath = path.join(projectDir, 'state.json')
const criteria = [{ id: 'INT-01', result: 'PASS' }]

const contentA = '# Final report\n\nRevision A body.\n'
const contentB = '# Final report\n\nRevision B body after a targeted repair.\n'

// First acceptance at journal revision 1.
await write(runDirAbs, 'final.md', contentA)
const first = await recordAcceptance.execute({ runDir: init.runDir, criteria }, exec)
assert.equal(first.ok, true)
assert.equal(first.ledgerAction, 'written', 'the contribution ledger is derived on first acceptance')
assert.equal(first.receipt.nodeRevision, 1, 'the receipt records the journal revision')
assert.ok(first.receipt.verificationBuild === null, 'a markdown receipt carries the canonical verificationBuild field as null')
assert.equal(Object.hasOwn(first.receipt, 'verificationBuild'), true, 'every canonical acceptance receipt carries the field')
const firstOnDisk = JSON.parse(await fs.readFile(acceptancePath, 'utf8'))
assert.deepEqual(firstOnDisk, first.receipt, 'the persisted receipt is the returned record')
const receiptHashA = firstOnDisk.receiptHash
assert.ok(/^[0-9a-f]{64}$/.test(receiptHashA), 'the receipt hash is complete')

// §8.3 — a mismatched nodeRevision fails closed and states the rule.
{
  const before = await fs.readFile(acceptancePath, 'utf8')
  let mismatch = null
  try {
    await recordAcceptance.execute({ runDir: init.runDir, criteria, nodeRevision: 2 }, exec)
  } catch (error) { mismatch = error }
  assert.ok(mismatch, 'a nodeRevision that does not match the journal must fail closed')
  const message = String(mismatch.message)
  assert.match(message, /nodeRevision mismatch/, message)
  assert.match(message, /superseding acceptance for revision N must be recorded at nodeRevision N/, 'the error must state the supersede rule: ' + message)
  assert.match(message, /same revision, new receipt supersedes the previous one/, 'the error must state the same-revision rule: ' + message)
  assert.match(message, /revision 1/, 'the error must name the journal revision: ' + message)
  assert.match(message, /pass nodeRevision 1/, 'the error must name the exact remedy: ' + message)
  assert.equal(await fs.readFile(acceptancePath, 'utf8'), before, 'a refused re-acceptance must not touch the current receipt')

  // …and a journal that cannot be read at all still fails closed.
  const stateBefore = await fs.readFile(statePath, 'utf8')
  await fs.writeFile(statePath, JSON.stringify({ kind: 'project-state', projectId, schemaVersion: 9 }) + '\n')
  let invalidJournal = null
  try {
    await recordAcceptance.execute({ runDir: init.runDir, criteria }, exec)
  } catch (error) { invalidJournal = error }
  assert.ok(invalidJournal, 'an invalid journal must fail closed')
  assert.match(String(invalidJournal.message), /project state|journal|cannot|invalid|not canonical/i, String(invalidJournal.message))
  await fs.writeFile(statePath, stateBefore)
}

// Same revision, new receipt supersedes: the artifact changed, the revision
// did not, and acceptance replaces the current receipt (never a second live
// shape, never a mutated old record).
{
  const receiptA = JSON.parse(await fs.readFile(acceptancePath, 'utf8'))
  const unchanged = await recordAcceptance.execute({ runDir: init.runDir, criteria }, exec)
  assert.equal(unchanged.ledgerAction, 'current', 'an unchanged artifact at the same revision keeps the derived ledger as is')
  const receiptA2 = JSON.parse(await fs.readFile(acceptancePath, 'utf8'))
  assert.notEqual(receiptA2.receiptHash, receiptA.receiptHash, 'a fresh acceptance record supersedes the previous one (issue timestamp invalidates a replay hash)')
  assert.equal(core.acceptanceIsCurrent(receiptA2, first.receipt.nodeContractDigest, sha256(contentA)), true, 'the superseding receipt is current for the same accepted bytes')

  await write(runDirAbs, 'final.md', contentB)
  const superseding = await recordAcceptance.execute({ runDir: init.runDir, criteria, nodeRevision: 1 }, exec)
  assert.equal(superseding.ok, true, 'a same-revision re-acceptance of the new artifact succeeds')
  assert.equal(superseding.ledgerAction, 'written', 'the changed artifact rewrites the derived ledger')
  const receiptB = JSON.parse(await fs.readFile(acceptancePath, 'utf8'))
  assert.deepEqual(receiptB, superseding.receipt, 'the on-disk receipt is the superseding record')
  assert.equal(receiptB.nodeRevision, 1, 'the superseding acceptance stays at the journal revision')
  assert.equal(receiptB.outputHash, sha256(contentB), 'the superseding receipt binds the new artifact bytes')
  assert.notEqual(receiptB.receiptHash, receiptA2.receiptHash, 'the new receipt is a distinct record')
  assert.equal(core.acceptanceIsCurrent(receiptB, first.receipt.nodeContractDigest, sha256(contentB)), true)
  assert.equal(core.acceptanceIsCurrent(receiptA2, first.receipt.nodeContractDigest, sha256(contentB)), false, 'the superseded receipt is no longer current for the accepted bytes')
  const ledger = JSON.parse(await fs.readFile(path.join(runDirAbs, 'node-output.json'), 'utf8'))
  assert.equal(ledger.outputHash, sha256(contentB), 'the contribution ledger is rewritten for the superseding artifact')
  assert.equal(ledger.nodeRevision, 1, 'the ledger stays bound to the journal revision')
  const journal = JSON.parse(await fs.readFile(statePath, 'utf8'))
  assert.equal(journal.nodes.integration.nodeRevision, 1, 're-acceptance never bumps the journal revision')
}

// ── §8.1: finalize consumes the PERSISTED integration input digest ────────
{
  const resolveIntegrationInputDigest = lib.helpers.resolveIntegrationInputDigest
  assert.equal(typeof resolveIntegrationInputDigest, 'function', 'the finalize consumer is a unit-testable helper')
  const persisted = 'a'.repeat(64)
  const supplied = 'b'.repeat(64)
  assert.equal(resolveIntegrationInputDigest({}), '', 'no supplied and no persisted digest yields empty (nothing to record)')
  assert.equal(resolveIntegrationInputDigest({ persisted }), persisted, 'the persisted journal digest is authoritative when the argument is omitted')
  assert.equal(resolveIntegrationInputDigest({ supplied, persisted: supplied }), supplied, 'an agreeing supplied digest is accepted')
  assert.equal(resolveIntegrationInputDigest({ supplied }), supplied, 'with no persisted digest the supplied one is the only record')
  assert.equal(resolveIntegrationInputDigest({ persisted: 'not-a-digest' }), '', 'a non-64-hex persisted value is not smuggled through')
  assert.throws(
    () => resolveIntegrationInputDigest({ supplied, persisted }),
    (error) => {
      const message = String(error.message)
      assert.match(message, /integrationInputDigest mismatch/, message)
      assert.match(message, new RegExp(supplied), 'the error names the supplied digest: ' + message)
      assert.match(message, new RegExp(persisted), 'the error names the persisted digest: ' + message)
      assert.match(message, /Re-run autoresearch_integration_preflight/, 'the error names the remedy: ' + message)
      return true
    },
    'a stale hand-carried digest that disagrees with the persisted value must fail closed',
  )
  assert.throws(
    () => resolveIntegrationInputDigest({ supplied: 'ABCDEF' }),
    /64-hex integration input digest/,
    'a malformed supplied digest keeps the existing validation error',
  )
}

// ── §8.1 e2e: the preflight PERSISTS the digest; finalize consumes it ─────
// The producer lives in autoresearch_integration_preflight (owned by the
// publish-closure workstream); this drives the real producer→journal→finalize
// path on a two-node local project so the frozen interface (§3) is tested end
// to end, not just as a helper.
{
  const work = await makeTemp('autoresearch-digest-e2e-')
  const e2eProjectId = 'digest-e2e'
  const planDoc = canonicalPlan({
    projectId: e2eProjectId,
    projectName: 'Digest e2e',
    revision: 1,
    approvedAt: '2026-01-01T00:00:00.000Z',
    projectContract: {
      goal: 'Prove the persisted integration input digest is consumed by finalize.',
      deliverables: ['report.md'],
      acceptance: [criterion('PROJECT-01', 'Report published.')],
      test: '',
      wordBudget: null,
      rebuildable: false,
      diagnosticMappings: [],
    },
    nodes: [
      canonicalNode({ id: 'source', kind: 'research', roles: ['research_author'], artifactFormat: 'markdown', acceptance: [criterion('SRC-01', 'Evidence collected.')], outputContract: { artifactPath: 'evidence.md' } }),
      canonicalNode({
        id: 'integration', kind: 'integration', roles: ['research_integration_editor'], artifactFormat: 'markdown',
        acceptance: [criterion('INT-01', 'Report assembled.')], outputContract: { artifactPath: 'report.md' }, dependsOn: ['source'],
      }),
    ],
  })
  assert.equal(core.validatePlan(planDoc).ok, true, 'digest-e2e plan must validate: ' + core.validatePlan(planDoc).errors?.join('; '))
  const e2eProjectDir = path.join(work, '.research-agent', 'projects', e2eProjectId)
  await write(e2eProjectDir, 'plan.json', JSON.stringify(planDoc, null, 2) + '\n')
  await write(e2eProjectDir, 'state.json', JSON.stringify(lib.projectstate.emptyState(planDoc), null, 2) + '\n')

  const e2eRegistered = new Map()
  const e2eFs = {
    async resolve(target) { return path.isAbsolute(target) ? target : path.resolve(work, target) },
    async stat(target) { try { await fs.access(target); return { version: 1 } } catch { return undefined } },
    async exists(target) { try { await fs.access(target); return true } catch { return false } },
    async readText(target) { return await fs.readFile(target, 'utf8') },
    async readBytes(target) { return new Uint8Array(await fs.readFile(target)) },
    async writeText(target, content) { await fs.mkdir(path.dirname(target), { recursive: true }); await fs.writeFile(target, content) },
    async writeJson(target, value) { await fs.mkdir(path.dirname(target), { recursive: true }); await fs.writeFile(target, JSON.stringify(value, null, 2) + '\n') },
    async readJson(target) { try { return JSON.parse(await fs.readFile(target, 'utf8')) } catch { return null } },
    async listDir(target) { try { return (await fs.readdir(target, { withFileTypes: true })).map((entry) => ({ name: entry.name, dir: entry.isDirectory() })) } catch { return [] } },
    async ensureDir(target) { await fs.mkdir(target, { recursive: true }) },
    async copy(source, destination) { await fs.mkdir(path.dirname(destination), { recursive: true }); await fs.copyFile(source, destination) },
    async removeTree(target) { await fs.rm(target, { recursive: true, force: true }) },
    async remove(target) { await fs.rm(target, { force: true }) },
  }
  const e2eSubprocess = {
    async resolveExecutable(name) { return name },
    spawn({ argv, cwd }) {
      const child = nodeSpawn(argv[0], argv.slice(1), { cwd, env: { ...process.env, SOURCE_DATE_EPOCH: '1767225600', TZ: 'UTC' } })
      const stdout = []
      const stderr = []
      child.stdout.on('data', (chunk) => stdout.push(chunk))
      child.stderr.on('data', (chunk) => stderr.push(chunk))
      return {
        done: new Promise((resolve) => child.on('close', (code) => resolve({ exitCode: code ?? 1 }))),
        collected: {
          stdout: { readFrom: async () => ({ text: Buffer.concat(stdout).toString('utf8') }) },
          stderr: { readFrom: async () => ({ text: Buffer.concat(stderr).toString('utf8') }) },
        },
      }
    },
  }
  orchestrator.apply({
    get(name) {
      if (name === 'fs') return e2eFs
      if (name === 'subprocess') return e2eSubprocess
      if (name === 'tools') return { register(definition) { e2eRegistered.set(definition.name, definition) } }
      return undefined
    },
  })
  const execE2e = { agent: { session: { header: { cwd: work, delegationDepth: 0 } } } }
  const invoke = (name, args) => e2eRegistered.get(name).execute({ baseDir: work, ...args }, execE2e)

  const sourceRun = await invoke('autoresearch_init_run', { projectId: e2eProjectId, nodeId: 'source', issueId: 'DIGEST-SRC', issueTitle: 'Evidence run', sourceType: 'local' })
  assert.equal(sourceRun.unbound, false)
  await write(path.join(work, sourceRun.runDir), 'evidence.md', '# Evidence\n\nCollected material.\n')
  const sourceAccept = await invoke('autoresearch_record_acceptance', { runDir: sourceRun.runDir, criteria: [{ id: 'SRC-01', result: 'PASS' }] })
  assert.equal(sourceAccept.ok, true, JSON.stringify(sourceAccept.receipt?.warnings))
  const sourceFinal = await invoke('autoresearch_finalize_run', { runDir: sourceRun.runDir })
  assert.equal(sourceFinal.journalSync.action, 'merged')

  const intRun = await invoke('autoresearch_init_run', { projectId: e2eProjectId, nodeId: 'integration', issueId: 'DIGEST-INT', issueTitle: 'Assembly run', sourceType: 'local' })
  assert.equal(intRun.unbound, false)
  await write(path.join(work, intRun.runDir), 'report.md', '# Report\n\nAssembled from the evidence run.\n')
  const intAccept = await invoke('autoresearch_record_acceptance', { runDir: intRun.runDir, criteria: [{ id: 'INT-01', result: 'PASS' }] })
  assert.equal(intAccept.ok, true)

  // The preflight computes the digest AND (the producer half) persists it.
  const sourceContract = JSON.parse(await fs.readFile(path.join(work, sourceRun.runDir, 'node-contract.json'), 'utf8'))
  const preflight = await invoke('autoresearch_integration_preflight', {
    projectId: e2eProjectId,
    nodeStates: [{
      nodeId: 'source',
      contractDigest: sourceContract.contractDigest,
      outputHash: sourceAccept.receipt.outputHash,
      acceptanceHash: sourceAccept.receipt.receiptHash,
    }],
  })
  assert.equal(preflight.ok, true)
  assert.ok(/^[0-9a-f]{64}$/.test(preflight.inputDigest), 'the preflight returns a complete input digest: ' + JSON.stringify(preflight.inputDigest))
  assert.equal(preflight.allNodesReady, true, 'the fixture makes the integration ready')
  const stateAfterPreflight = JSON.parse(await fs.readFile(path.join(e2eProjectDir, 'state.json'), 'utf8'))
  assert.equal(stateAfterPreflight.integration.inputDigest, preflight.inputDigest, 'a successful preflight PERSISTS state.integration.inputDigest')

  // finalize omits the argument: the persisted digest is recorded in the LKG.
  const finalized = await invoke('autoresearch_finalize_run', { runDir: intRun.runDir })
  assert.equal(finalized.projectPublish.ok, true, JSON.stringify(finalized.projectPublish.errors))
  assert.equal(finalized.projectPublish.lastKnownGood.inputDigest, preflight.inputDigest, 'finalize reads the persisted digest when the argument is omitted')
  assert.equal(await fs.access(path.join(work, 'outputs', e2eProjectId, 'report.md')).then(() => true).catch(() => false), true)

  // A hand-carried digest that disagrees with the persisted value fails closed.
  const staleDigest = 'b'.repeat(64)
  let mismatch = null
  try {
    await invoke('autoresearch_finalize_run', { runDir: intRun.runDir, integrationInputDigest: staleDigest })
  } catch (error) { mismatch = error }
  assert.ok(mismatch, 'a supplied digest that disagrees with the persisted value must fail closed')
  const mismatchMessage = String(mismatch.message)
  assert.match(mismatchMessage, /integrationInputDigest mismatch/, mismatchMessage)
  assert.match(mismatchMessage, new RegExp(staleDigest), 'the error names the supplied digest: ' + mismatchMessage)
  assert.match(mismatchMessage, new RegExp(preflight.inputDigest), 'the error names the persisted digest: ' + mismatchMessage)
  assert.match(mismatchMessage, /Re-run autoresearch_integration_preflight/, 'the error names the remedy: ' + mismatchMessage)
  const stateAfterMismatch = JSON.parse(await fs.readFile(path.join(e2eProjectDir, 'state.json'), 'utf8'))
  assert.equal(stateAfterMismatch.integration.lastKnownGood.inputDigest, preflight.inputDigest, 'a rejected finalize leaves the recorded LKG digest unchanged')

  // An agreeing supplied digest is accepted (the explicit fast path).
  const agreeing = await invoke('autoresearch_finalize_run', { runDir: intRun.runDir, integrationInputDigest: preflight.inputDigest })
  assert.equal(agreeing.projectPublish.ok, true, JSON.stringify(agreeing.projectPublish.errors))
  assert.equal(agreeing.projectPublish.lastKnownGood.inputDigest, preflight.inputDigest)
}

for (const dir of tempRoots) await fs.rm(dir, { recursive: true, force: true })
console.log('reacceptance-rule tests passed')
