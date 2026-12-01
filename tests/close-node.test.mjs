// Mounted completion tests exercise the registered tools over a real workspace.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import * as core from '../src/autoresearch-core.mjs'
import orchestrator, { createLibraries } from '../src/research-orchestrator.mjs'
import linearPlugin from '../src/linear.mjs'

const { projectstate } = createLibraries
const NOW = '2026-01-01T00:00:00.000Z'
const CONTRACT_DIGEST = 'c'.repeat(64) // The standalone Linear facet has no local plan.
const ACCEPTANCE_HASH = 'd'.repeat(64)
const OUTPUT_TEXT = 'Alpha deliverable.\n'
const ROOT = '.research-agent'
const runProcess = promisify(execFile)
const readJson = (target) => fs.readFile(target, 'utf8').then(JSON.parse)
const writeJson = (target, value) => fs.writeFile(target, JSON.stringify(value, null, 2) + '\n')

function makeFakeFs({ beforeCompareAndSwap } = {}) {
  const versions = new Map()
  const versionOf = async (target) => (await fs.stat(target)).isFile() ? versions.get(target) ?? 1 : 1
  return {
    async withPublishLock(_lockPath, task) { return await task() },
    async resolve(target, options = {}) { return path.resolve(options.cwd ?? '.', target) },
    async readText(target) { return await fs.readFile(target, 'utf8') },
    async readBytes(target) { return await fs.readFile(target) },
    async writeText(target, content, mode = {}) {
      await fs.mkdir(path.dirname(target), { recursive: true })
      if (mode.kind === 'replaceIfVersion') {
        const concurrentContent = await beforeCompareAndSwap?.(target)
        if (concurrentContent !== undefined) {
          versions.set(target, (await versionOf(target)) + 1)
          await fs.writeFile(target, concurrentContent)
        }
        if (await versionOf(target) !== mode.version) {
          throw Object.assign(new Error('file changed since it was read'), { code: 'FS_STALE_VERSION' })
        }
      }
      await fs.writeFile(target, content, mode.kind === 'createIfAbsent' ? { flag: 'wx' } : undefined)
      versions.set(target, (versions.get(target) ?? 1) + 1)
    },
    async stat(target) {
      try {
        const info = await fs.stat(target)
        return { version: await versionOf(target), type: info.isDirectory() ? 'directory' : 'file', size: info.size }
      } catch (error) {
        if (error.code === 'ENOENT') return undefined
        throw error
      }
    },
    async lstat(target, { cwd } = {}) {
      try {
        const info = await fs.lstat(path.resolve(cwd ?? '.', target))
        return { type: info.isSymbolicLink() ? 'symlink' : info.isDirectory() ? 'directory' : 'file' }
      } catch (error) {
        if (error.code === 'ENOENT') return undefined
        throw error
      }
    },
    async listDir(target) {
      return (await fs.readdir(target, { withFileTypes: true })).map((entry) => ({ name: entry.name, type: entry.isDirectory() ? 'directory' : 'file' }))
    },
    async remove(target) { await fs.rm(target, { force: true }) },
  }
}

const subprocess = {
  async resolveExecutable(name) { return name },
  spawn({ argv, cwd }) {
    const outcome = runProcess(argv[0], argv.slice(1), { cwd }).then(
      ({ stdout, stderr }) => ({ exitCode: 0, stdout, stderr }),
      ({ code, stdout, stderr }) => ({ exitCode: typeof code === 'number' ? code : 127, stdout, stderr }),
    )
    return {
      done: outcome.then(({ exitCode }) => ({ exitCode })),
      collected: {
        stdout: { readFrom: async () => ({ text: (await outcome).stdout ?? '' }) },
        stderr: { readFrom: async () => ({ text: (await outcome).stderr ?? '' }) },
      },
    }
  },
}

function mount(baseDir, fileService) {
  const tools = new Map()
  const mounted = { linear: undefined }
  orchestrator.apply({
    get(name) {
      if (name === 'fs') return fileService
      if (name === 'subprocess') return subprocess
      if (name === 'autoresearchLinear') return mounted.linear
      if (name === 'tools') return { register(definition) { tools.set(definition.name, definition) } }
      return undefined
    },
  })
  const exec = { agent: { session: { header: { cwd: baseDir, delegationDepth: 0 } } } }
  mounted.invoke = (name, args) => tools.get(name).execute(args, exec)
  return mounted
}

function fixturePlan(projectId, deliverables, integrationOnly) {
  const budget = { numScouts: 0, numJudges: 0, maxPasses: 1, convergenceThreshold: 1 }
  return {
    kind: core.PLAN_KIND,
    projectId,
    projectName: 'Completion fixture',
    revision: 1,
    approvedAt: NOW,
    integrationId: 'integration',
    projectContract: { goal: 'Complete alpha.', deliverables, acceptance: [{ id: 'P-01', text: 'Done.', required: true }], test: '', wordBudget: null, rebuildable: false, diagnosticMappings: [] },
    nodes: [
      ...(!integrationOnly ? [{
        id: 'alpha', title: 'Alpha', expectedOutcome: 'Alpha done.', kind: 'research', artifactFormat: 'markdown', roles: ['research_author'],
        acceptance: [{ id: 'A-01', text: 'Done.', required: true }], test: '', outputContract: { artifactPath: 'output.md' }, budget, dependsOn: [],
      }] : []),
      {
        id: 'integration', title: 'Integration', expectedOutcome: 'All integrated.', kind: 'integration', artifactFormat: 'tex', roles: ['research_integration_editor', 'research_integration_verifier'],
        acceptance: [{ id: 'I-01', text: 'Done.', required: true }], test: '', outputContract: { artifactPath: 'output.tex', texMode: 'standalone' }, budget, dependsOn: integrationOnly ? [] : ['alpha'],
      },
    ],
  }
}

function makeLiveContext(overrides = {}) {
  return core.normalizeContextState({
    nodeId: 'alpha',
    status: 'in_progress',
    objective: 'Finish alpha.',
    contract: { planRevision: 1, nodeRevision: 1, contractDigest: CONTRACT_DIGEST },
    completed: [],
    findings: [],
    requiredRevisions: [],
    remaining: [{ id: 'r1', text: 'Close the node' }],
    dependencies: [],
    nextAction: { text: 'close', owner: 'coordinator' },
    evidenceRefs: [],
    watermark: NOW,
    lastVerified: { at: NOW, contextDigest: '' },
    ...overrides,
  })
}

async function setupProject(t, { linear = false, withRun = true, nodeId = 'alpha', deliverables = [], beforeCompareAndSwap } = {}) {
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'autoresearch-close-node-'))
  t.after(() => fs.rm(baseDir, { recursive: true, force: true }))
  const projectId = 'close-fixture'
  const projectDir = path.join(baseDir, ROOT, 'projects', projectId)
  const statePath = path.join(projectDir, 'state.json')
  const planPath = path.join(projectDir, 'plan.json')
  const issueId = linear ? 'ISS-1' : 'LOCAL-A'
  const mounted = mount(baseDir, makeFakeFs({ beforeCompareAndSwap }))
  const plan = fixturePlan(projectId, deliverables, nodeId === 'integration')
  const validation = core.validatePlan(plan)
  assert.equal(validation.ok, true, validation.errors.join('; '))
  assert.equal(validation.digest, core.planContractDigest(plan))
  const state = projectstate.emptyState(plan, linear ? 'linear' : 'local')
  if (linear) Object.assign(state.project, { linearProjectId: 'LP-1', url: '', createdAt: '' })
  await fs.mkdir(projectDir, { recursive: true })
  await writeJson(planPath, plan)
  await writeJson(statePath, state)
  const args = { projectId, nodeId }
  const integrationPreflight = (more = {}) => mounted.invoke('autoresearch_integration_preflight', { projectId, ...more })
  if (nodeId === 'integration') {
    const result = await integrationPreflight()
    assert.equal(result.ok, true)
    assert.equal((await readJson(statePath)).integration.inputDigest, core.computeInputDigest(core.projectContract(plan), []))
  }
  const fx = {
    ...args, mounted, baseDir, plan, statePath, issueId, integrationPreflight,
    journal: () => readJson(statePath),
    close: (more = {}) => mounted.invoke('autoresearch_close_node', { ...args, ...more }),
    transition: (transition) => mounted.invoke('autoresearch_node_transition', { ...args, transition }),
  }
  if (!withRun) return fx
  const contract = validation.contracts[nodeId]
  const context = makeLiveContext({ nodeId, contract: { planRevision: plan.revision, nodeRevision: 1, contractDigest: contract.digest } })
  const linearService = linear ? mountLinearDouble({ ...fx, context }) : null
  const init = await mounted.invoke('autoresearch_init_run', {
    ...args, issueId, issueTitle: 'Accepted output', sourceType: linear ? 'linear' : 'local',
    ...(linear ? { contextDigest: core.contextBlockDigest(context) } : {}),
  })
  if (linearService) linearService.calls.length = 0
  const runDir = init.runDir
  const runPath = path.join(baseDir, runDir, 'run.json')
  const artifactPath = contract.outputContract.artifactPath
  const artifact = path.join(baseDir, runDir, artifactPath)
  const artifactText = nodeId === 'integration'
    ? '\\documentclass{article}\n\\begin{document}\nIntegration fixture.\n\\end{document}\n'
    : OUTPUT_TEXT
  const outputHash = core.sha256Text(artifactText)
  const receipt = core.acceptanceReceipt({
    contract, artifactPath, outputHash, nodeRevision: 1, issuedAt: NOW,
    criteria: contract.acceptance.map(({ id, required }) => ({ id, required, result: 'PASS', evidence: [artifactPath] })),
  })
  assert.equal(receipt.overall, 'PASS')
  const acceptancePath = path.join(baseDir, runDir, 'acceptance.json')
  await fs.writeFile(artifact, artifactText)
  await writeJson(acceptancePath, receipt)
  const claimed = (await fx.journal()).nodes[nodeId]
  assert.equal(claimed.status, 'in_progress')
  assert.equal(claimed.issueId, linear ? issueId : '', 'init_run persists only Linear issue ids')
  return {
    ...fx, runDir, runPath, artifact, context, receipt, linearService, lockPath: path.join(baseDir, init.lockPath),
    expectedReceipts: [receipt.receiptHash, outputHash, runDir + '/acceptance.json'],
    finalize: (more = {}) => mounted.invoke('autoresearch_finalize_run', { runDir, ...more }),
  }
}

function assertDone(entry, fx) {
  assert.equal(entry.status, 'done')
  assert.equal(entry.runDir, fx.runDir)
  assert.equal(entry.runStatus, 'complete')
  assert.deepEqual(entry.receipts, fx.expectedReceipts)
  assert.match(entry.completionId, /^[0-9a-f]{64}$/)
  assert.equal('receipt' in entry, false)
}

test('mounted local finalize and close share canonical, idempotent completion', async (t) => {
  const fx = await setupProject(t)
  const finalized = await fx.finalize()
  assert.equal(finalized.status, 'complete')
  assert.equal(finalized.linear, 'not-bound')
  assert.equal(finalized.lockReleased, true)
  assertDone(finalized.journalSync, fx)
  const state = await fx.journal()
  assertDone(state.nodes.alpha, fx)
  const valid = core.validateRecord(state)
  assert.equal(valid.ok, true, valid.errors.join('; '))
  const closed = await fx.close({ runDir: fx.runDir })
  assert.equal(closed.ok, true)
  assert.equal(closed.linear, 'not-bound')
  assert.equal(closed.completionId, finalized.completionId)
  assertDone(closed.journal, fx)
  assert.deepEqual(await fx.journal(), state, 'replay must leave the committed journal unchanged')
})

test('mounted close itself completes the accepted local node', async (t) => {
  const fx = await setupProject(t)
  const result = await fx.close()
  assert.equal(result.ok, true)
  assert.equal(result.linear, 'not-bound')
  assertDone((await fx.journal()).nodes.alpha, fx)
  assert.equal((await readJson(fx.runPath)).status, 'complete')
})

test('mounted completion refuses no run, a stale revision, a blocked node and generic complete', async (t) => {
  await t.test('no active run', async (t) => {
    const fx = await setupProject(t, { withRun: false })
    const before = await fx.journal()
    await assert.rejects(fx.close(), /current bound journal run/i)
    assert.deepEqual(await fx.journal(), before)
  })
  for (const [name, patch, error] of [
    ['superseded node revision', { nodeRevision: 2 }, /superseded node revision/i],
    ['blocked node', { status: 'blocked' }, /blocked|stale.run/i],
  ]) {
    await t.test(name, async (t) => {
      const fx = await setupProject(t)
      const state = await fx.journal()
      Object.assign(state.nodes.alpha, patch)
      await writeJson(fx.statePath, state)
      const before = await fs.readFile(fx.runPath, 'utf8')
      await assert.rejects(fx.close(), error)
      await assert.rejects(fx.finalize(), error)
      assert.deepEqual(await fx.journal(), state)
      assert.equal(await fs.readFile(fx.runPath, 'utf8'), before)
    })
  }
  await t.test('generic complete cannot write Done', async (t) => {
    const fx = await setupProject(t)
    const before = await fx.journal()
    await assert.rejects(fx.transition('complete'), /transition|close_node/i)
    assert.deepEqual(await fx.journal(), before)
  })
})

test('mounted close and finalize refuse a changed or missing accepted artifact', async (t) => {
  const fx = await setupProject(t)
  const before = await fx.journal()
  await fs.writeFile(fx.artifact, 'Modified after acceptance.\n')
  await assert.rejects(fx.close(), /acceptance|artifact/i)
  await fs.rm(fx.artifact)
  await assert.rejects(fx.finalize(), /accepted output is missing or unreadable/i)
  assert.deepEqual(await fx.journal(), before)
})

function mountLinearDouble(fx) {
  const linear = {
    live: fx.context,
    calls: [],
    comments: new Map(),
    evidence: new Map(),
    failState: false,
    delayStateReadback: false,
    stateType: 'started',
    humanComments: 0,
    get digest() { return core.contextBlockDigest(this.live) },
    async readNodeContext(input) {
      this.calls.push('read')
      assert.equal(input.issueId, fx.issueId)
      assert.equal(input.projectId, fx.projectId)
      assert.equal(input.nodeId, fx.nodeId)
      if (this.stateType === 'completed') await this.onCompletedRead?.()
      return {
        ok: true,
        issue: { id: fx.issueId, projectId: 'LP-1', state: this.stateType === 'completed' ? 'Done' : 'In Progress', stateType: this.stateType },
        context: structuredClone(this.live),
        freshness: { contextDigest: this.digest, newHumanComments: this.humanComments },
      }
    },
    async updateNodeContext(input) {
      this.calls.push('context')
      const entry = (await fx.journal()).nodes[fx.nodeId]
      assert.equal(entry.status, 'in_progress')
      assert.equal(entry.projectionStatus, 'pending')
      assert.equal(input.expectedContextDigest, this.digest)
      this.live = structuredClone(input.state)
      return { ok: true, contextDigest: this.digest }
    },
    async postEvidenceEvent({ projectId, nodeId, type, summary, at }) {
      this.calls.push('evidence')
      assert.equal(at, NOW)
      const event = core.makeEvidenceEvent({ projectId, nodeId, type, summary, at })
      this.evidence.set(event.digest, event)
      return { ok: true, event }
    },
    async createComment({ body, idempotencyMarker }) {
      this.calls.push('comment')
      if (!this.comments.has(idempotencyMarker)) {
        this.comments.set(idempotencyMarker, body)
        if (!core.isAutoresearchComment(body)) this.humanComments++
      }
      return { ok: true, commentId: 'comment-' + this.comments.size }
    },
    async updateIssueState(input) {
      this.calls.push('state')
      assert.equal(input.requireCompleted, true)
      assert.equal(input.stateName, 'Done')
      if (this.failState) return { ok: true, success: false }
      if (!this.delayStateReadback) this.stateType = 'completed'
      return { ok: true, success: true, state: 'Done' }
    },
  }
  fx.mounted.linear = linear
  return linear
}

test('mounted Linear close keeps completion pending until readback and resumes from a fresh context', async (t) => {
  const fx = await setupProject(t, { linear: true })
  const linear = fx.linearService
  const initialDigest = linear.digest
  const before = await fx.journal()
  const holds = [{ blockedBy: ['alpha'], reason: 'Await confirmed Alpha completion.' }]
  before.nodes.integration.causalHolds = holds
  await writeJson(fx.statePath, before)
  const runBefore = await fs.readFile(fx.runPath, 'utf8')
  const lockBefore = await fs.readFile(fx.lockPath, 'utf8')
  await assert.rejects(fx.close({ contextDigest: 'e'.repeat(64) }), /fresh digest|context changed/i)
  assert.deepEqual(await fx.journal(), before)

  linear.humanComments = 1
  await assert.rejects(fx.close({ contextDigest: initialDigest }), /human comments/i)
  assert.deepEqual(await fx.journal(), before)
  linear.humanComments = 0
  linear.calls.length = 0
  linear.failState = true
  const failed = await fx.close({ contextDigest: initialDigest, doneContext: { remaining: [] } })
  assert.equal(failed.ok, false)
  assert.equal(failed.linear.status, 'pending')
  assert.equal(failed.linear.step, 'issue-state', JSON.stringify(failed.linear))
  assert.match(failed.linear.instruction, /retry/i)
  assert.match(failed.completionId, /^[0-9a-f]{64}$/)
  assert.equal(failed.receiptDigest, failed.completionId)
  const assertPending = async () => {
    const state = await fx.journal()
    const partial = state.nodes.alpha
    assert.equal(partial.status, 'in_progress')
    assert.equal(partial.runDir, fx.runDir)
    assert.equal(partial.runStatus, before.nodes.alpha.runStatus)
    assert.equal(partial.projectionStatus, 'pending')
    assert.equal(partial.completionId, failed.completionId)
    assert.deepEqual(state.nodes.integration.causalHolds, holds)
    assert.equal(await fs.readFile(fx.runPath, 'utf8'), runBefore)
    assert.equal(await fs.readFile(fx.lockPath, 'utf8'), lockBefore)
  }
  await assertPending()
  assert.deepEqual(linear.calls.filter((item) => item !== 'read'), ['context', 'evidence', 'comment', 'state'])
  const [[marker, body]] = [...linear.comments]
  assert.equal(marker, core.CLOSE_COMMENT_MARKER_PREFIX + failed.completionId)
  assert.equal(core.isAutoresearchComment(body), true)
  assert.equal(linear.evidence.size, 1)

  // Even when Linear holds the staged target, a retry needs its fresh digest.
  assert.notEqual(linear.digest, initialDigest)
  const beforeStaleRetry = await fx.journal()
  linear.calls.length = 0
  const stale = await fx.close({ contextDigest: initialDigest })
  assert.equal(stale.ok, false)
  assert.equal(stale.linear.status, 'pending')
  assert.equal(stale.linear.step, 'context-read')
  assert.deepEqual(linear.calls.filter((item) => item !== 'read'), [])
  assert.deepEqual(await fx.journal(), beforeStaleRetry)

  // An acknowledged mutation can precede Linear's completed-state readback.
  linear.live = core.normalizeContextState({ ...linear.live, objective: 'Human edit after failed projection.' })
  linear.failState = false
  linear.delayStateReadback = true
  const unconfirmed = await fx.close({ contextDigest: linear.digest })
  assert.equal(unconfirmed.ok, false)
  assert.equal(unconfirmed.linear.status, 'pending')
  assert.equal(unconfirmed.linear.step, 'projection-commit')
  assert.match(unconfirmed.linear.error, /Linear.*confirm.*Done/i)
  assert.equal(unconfirmed.completionId, failed.completionId)
  await assertPending()

  linear.delayStateReadback = false
  let confirmedReads = 0
  linear.onCompletedRead = async () => {
    confirmedReads++
    await assertPending()
  }
  const recovered = await fx.close({ contextDigest: linear.digest })
  assert.equal(recovered.ok, true, JSON.stringify(recovered.linear))
  assert.ok(confirmedReads > 0, 'Linear must report a completed issue before the local commit')
  assert.equal(recovered.linear.status, 'confirmed')
  assert.equal(recovered.completionId, failed.completionId)
  assert.equal(recovered.linear.commentMarker, marker)
  assert.equal(linear.comments.size, 1)
  assert.equal(linear.evidence.size, 1)
  assert.equal(linear.live.objective, 'Human edit after failed projection.')
  const state = await fx.journal()
  assertDone(recovered.journal, fx)
  assertDone(state.nodes.alpha, fx)
  assert.equal(state.nodes.alpha.projectionStatus, 'confirmed')
  assert.equal(state.nodes.alpha.contextDigest, linear.digest)
  assert.deepEqual(state.nodes.integration.causalHolds, [])
  const completedRun = await fs.readFile(fx.runPath, 'utf8')
  assert.equal(JSON.parse(completedRun).status, 'complete')
  assert.equal(recovered.lockReleased, true)
  await assert.rejects(fs.stat(fx.lockPath), { code: 'ENOENT' })

  linear.onCompletedRead = undefined
  linear.calls.length = 0
  const replay = await fx.close({ contextDigest: linear.digest })
  assert.equal(replay.ok, true)
  assert.equal(replay.linear.status, 'confirmed')
  assert.equal(replay.completionId, recovered.completionId)
  assert.deepEqual([...new Set(linear.calls)], ['read'])
  assert.deepEqual(await fx.journal(), state)
  assert.equal(await fs.readFile(fx.runPath, 'utf8'), completedRun)

  const ready = await fx.integrationPreflight()
  assert.equal(ready.allNodesReady, true)
  assert.match(ready.inputDigest, /^[0-9a-f]{64}$/)

  // Linear can reopen the issue without updating its old Done context block.
  linear.stateType = 'started'
  assert.equal(linear.live.status, 'done')
  linear.calls.length = 0
  await assert.rejects(fx.close({ contextDigest: linear.digest }), /Linear no longer confirms Done/i)
  const blocked = await fx.integrationPreflight()
  assert.equal(blocked.allNodesReady, false)
  assert.equal(blocked.inputDigest, null)
  assert.deepEqual([...new Set(linear.calls)], ['read'])
})

test('mounted Linear finalize directs the bound run to close_node', async (t) => {
  const fx = await setupProject(t, { linear: true })
  const linear = fx.linearService
  const before = await fx.journal()
  const runBefore = await fs.readFile(fx.runPath, 'utf8')
  await assert.rejects(fx.finalize({ contextDigest: linear.digest }), /use.*close_node/i)
  assert.deepEqual(linear.calls, [])
  assert.deepEqual(await fx.journal(), before)
  assert.equal(await fs.readFile(fx.runPath, 'utf8'), runBefore)

  const projected = await fx.close({ contextDigest: linear.digest })
  assert.equal(projected.ok, true, JSON.stringify(projected.linear))
  assert.equal(projected.linear.status, 'confirmed')
  assertDone((await fx.journal()).nodes.alpha, fx)
})

test('mounted Linear integration can resume projection after staging inputs disappear', async (t) => {
  const fx = await setupProject(t, { linear: true, nodeId: 'integration', deliverables: ['report.md'] })
  const linear = fx.linearService
  const report = path.join(fx.baseDir, fx.runDir, 'report.md')
  const installed = path.join(fx.baseDir, 'outputs', fx.projectId)
  const manifest = path.join(installed, 'MANIFEST.json')
  const publishedReport = path.join(installed, 'report.md')
  const reportText = 'Committed release.\n'
  const runBefore = await fs.readFile(fx.runPath, 'utf8')
  await fs.writeFile(report, reportText)
  linear.failState = true
  const failed = await fx.close({ contextDigest: linear.digest })
  assert.equal(failed.ok, false)
  assert.equal(failed.projectPublish.ok, true)
  assert.equal(failed.linear.status, 'pending')
  assert.equal(failed.linear.step, 'issue-state', JSON.stringify(failed.linear))
  const pending = await fx.journal()
  assert.equal(pending.nodes.integration.status, 'in_progress')
  assert.equal(pending.nodes.integration.projectionStatus, 'pending')
  assert.equal(pending.nodes.integration.completionId, failed.completionId)
  assert.equal(await fs.readFile(fx.runPath, 'utf8'), runBefore)
  assert.equal(await fs.readFile(publishedReport, 'utf8'), reportText)
  const manifestBefore = await fs.readFile(manifest, 'utf8')
  const manifestDigest = core.sha256Text(manifestBefore)
  assert.equal(pending.nodes.integration.completionManifestDigest, manifestDigest)
  assert.equal(pending.integration.lastKnownGood, null)
  await fs.unlink(report)
  linear.failState = false

  // Staging may be absent, but the accepted output and installed bytes must
  // still match their recorded digests on every pending retry.
  const assertRetryUnchanged = async () => {
    assert.deepEqual(linear.calls.filter((item) => item !== 'read'), [])
    assert.deepEqual(await fx.journal(), pending)
    assert.equal(await fs.readFile(fx.runPath, 'utf8'), runBefore)
  }
  for (const [target, original, error] of [
    [manifest, manifestBefore, /manifest changed/i],
    [publishedReport, reportText, /publication file changed/i],
  ]) {
    linear.calls.length = 0
    await fs.writeFile(target, original + '\n')
    const refused = await fx.close({ contextDigest: linear.digest })
    assert.equal(refused.ok, false)
    assert.equal(refused.linear.status, 'pending')
    assert.match(refused.linear.error, error)
    await assertRetryUnchanged()
    await fs.writeFile(target, original)
  }
  linear.calls.length = 0
  const artifactBefore = await fs.readFile(fx.artifact, 'utf8')
  await fs.writeFile(fx.artifact, artifactBefore + '% changed after acceptance\n')
  await assert.rejects(fx.close({ contextDigest: linear.digest }), /accept|artifact/i)
  await assertRetryUnchanged()
  await fs.writeFile(fx.artifact, artifactBefore)

  const projected = await fx.close({ contextDigest: linear.digest })
  assert.equal(projected.ok, true, JSON.stringify(projected.linear))
  assert.equal(projected.linear.status, 'confirmed')
  assert.equal(projected.completionId, failed.completionId)
  const confirmed = await fx.journal()
  assertDone(confirmed.nodes.integration, fx)
  assert.equal(confirmed.integration.lastKnownGood.manifestDigest, manifestDigest)
  assert.equal((await readJson(fx.runPath)).status, 'complete')
  assert.equal(await fs.readFile(manifest, 'utf8'), manifestBefore)
  assert.equal(await fs.readFile(publishedReport, 'utf8'), reportText)
})

test('mounted integration preflight requires local accepted upstream evidence', async (t) => {
  const fx = await setupProject(t)
  const forgedInputs = { nodeStates: [{ nodeId: fx.nodeId, contractDigest: fx.receipt.nodeContractDigest, outputHash: fx.receipt.outputHash, acceptanceHash: fx.receipt.receiptHash }] }
  const blocked = await fx.integrationPreflight(forgedInputs)
  assert.equal(blocked.allNodesReady, false)
  assert.equal(blocked.state, 'waiting_for_nodes')
  assert.equal(blocked.inputDigest, null)
  assert.equal((await fx.journal()).integration.inputDigest, null)

  await fx.close()
  const ready = await fx.integrationPreflight()
  const expected = core.computeInputDigest(core.projectContract(fx.plan), forgedInputs.nodeStates)
  assert.equal(ready.allNodesReady, true)
  assert.equal(ready.inputDigest, expected)
  assert.equal((await fx.journal()).integration.inputDigest, expected)
})

test('publication rolls back installed bytes and manifest when the journal CAS loses', async (t) => {
  let injectConflict
  const fx = await setupProject(t, {
    nodeId: 'integration', deliverables: ['report.md'],
    beforeCompareAndSwap: async (target) => injectConflict?.(target),
  })
  const pending = await fx.journal()
  const runBefore = await fs.readFile(fx.runPath, 'utf8')
  const report = path.join(fx.baseDir, fx.runDir, 'report.md')
  const output = path.join(fx.baseDir, 'outputs', fx.projectId)
  const publishedReport = path.join(output, 'report.md')
  const manifest = path.join(output, 'MANIFEST.json')
  await fs.writeFile(report, 'Previous release.\n')
  const first = await fx.finalize()
  assert.equal(first.projectPublish.ok, true)
  const previousGood = (await fx.journal()).integration.lastKnownGood
  const manifestBefore = await fs.readFile(manifest, 'utf8')
  assert.equal(previousGood.manifestDigest, core.sha256Text(manifestBefore))
  assert.equal(await fs.readFile(publishedReport, 'utf8'), 'Previous release.\n')

  // Model a subsequent active attempt with the previous release still committed.
  pending.integration.lastKnownGood = previousGood
  await writeJson(fx.statePath, pending)
  await fs.writeFile(fx.runPath, runBefore)
  await fs.writeFile(report, 'Replacement release.\n')
  await fs.writeFile(path.join(output, 'user-notes.txt'), 'Unmanaged file.\n')
  const newJournal = { ...pending, lastError: 'Concurrent writer completed.' }
  let casAttempts = 0
  injectConflict = async (target) => {
    if (target !== fx.statePath) return undefined
    casAttempts++
    assert.equal(await fs.readFile(publishedReport, 'utf8'), 'Replacement release.\n', 'publication must reach the install step before this CAS failure')
    assert.notEqual(await fs.readFile(manifest, 'utf8'), manifestBefore)
    return JSON.stringify(newJournal) + '\n'
  }
  await assert.rejects(fx.close(), /PROJECT_STATE_CONFLICT/)
  assert.equal(casAttempts, 1)
  assert.deepEqual(await fx.journal(), newJournal)
  assert.equal(await fs.readFile(fx.runPath, 'utf8'), runBefore)
  assert.equal(await fs.readFile(publishedReport, 'utf8'), 'Previous release.\n')
  assert.equal(await fs.readFile(manifest, 'utf8'), manifestBefore)
  assert.equal(await fs.readFile(path.join(output, 'user-notes.txt'), 'utf8'), 'Unmanaged file.\n')

  injectConflict = undefined
  const recovered = await fx.close()
  assert.equal(recovered.ok, true)
  assertDone((await fx.journal()).nodes.integration, fx)
  assert.equal(await fs.readFile(publishedReport, 'utf8'), 'Replacement release.\n')
})

// ══ 3. the autoresearchLinear facet service: same implementation as tools ═══
test('Linear facet operations share context CAS, comment dedupe, state updates and evidence with tools', async (t) => {
  const projectId = 'service-facet'
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'autoresearch-close-facet-'))
  t.after(() => fs.rm(baseDir, { recursive: true, force: true }))
  await fs.mkdir(path.join(baseDir, '.research-agent'), { recursive: true })
  const initialContext = makeLiveContext()
  const remote = {
    issue: {
      id: 'ISS-1', identifier: 'ISS-1', title: 'Alpha', description: core.renderContextBlock(initialContext), url: 'https://linear.invalid/ISS-1',
      state: { id: 'state-todo', name: 'Todo', type: 'unstarted' },
      project: { id: 'LP-1' },
      team: { id: 'team-1', name: 'Research', key: 'RES' },
      labels: [], comments: [], archivedAt: null, trashed: false,
    },
    mutations: 0,
  }
  const processHandle = (stdout = '', stderr = '', exitCode = 0) => ({
    done: Promise.resolve({ exitCode }),
    collected: { stdout: { async readFrom() { return { text: stdout } } }, stderr: { async readFrom() { return { text: stderr } } } },
  })
  const apiResult = (data) => JSON.stringify({ statusCode: 200, bodyText: JSON.stringify({ data }) })
  const issueData = () => ({ ...remote.issue, labels: { nodes: remote.issue.labels }, relations: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } }, inverseRelations: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } })
  const subprocess = {
    async resolveExecutable(name) { return name },
    spawn(options) {
      if (options.argv[0] === '/bin/mkdir') { fs.mkdir(options.argv.at(-1), { recursive: true }); return processHandle() }
      if (options.argv.includes('-e')) return processHandle('"auto"\n')
      const { query, variables } = JSON.parse(options.stdio.stdin.data)
      if (query.includes('teams')) {
        return processHandle(apiResult({
          teams: { nodes: [{ id: 'team-1', name: 'Research', key: 'RES', states: { nodes: [{ id: 'state-todo', name: 'Todo', type: 'unstarted' }, { id: 'state-done', name: 'Done', type: 'completed' }] }, labels: { nodes: [] } }] },
          issueLabels: { nodes: [] },
        }))
      }
      if (query.includes('IssueComments')) return processHandle(apiResult({ issue: { comments: { nodes: remote.issue.comments, pageInfo: { hasNextPage: false, endCursor: null } } } }))
      if (query.includes('IssueRelations')) return processHandle(apiResult({ issue: { relations: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } }, inverseRelations: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } }))
      if (query.includes('query Issue(')) return processHandle(apiResult({ issue: issueData() }))
      if (query.includes('IssueDescriptionUpdate')) {
        remote.mutations += 1
        remote.issue.description = variables.description
        return processHandle(apiResult({ issueUpdate: { success: true, issue: { id: remote.issue.id, description: remote.issue.description } } }))
      }
      if (query.includes('IssueUpdate')) {
        remote.mutations += 1
        if (variables.stateId) remote.issue.state = { id: variables.stateId, name: variables.stateId === 'state-done' ? 'Done' : 'Todo', type: variables.stateId === 'state-done' ? 'completed' : 'started' }
        return processHandle(apiResult({ issueUpdate: { success: true, issue: { id: remote.issue.id, state: remote.issue.state } } }))
      }
      if (query.includes('CommentCreate')) {
        remote.mutations += 1
        const comment = { id: 'comment-' + (remote.issue.comments.length + 1), body: variables.body, createdAt: '2026-01-01T00:00:00.000Z' }
        remote.issue.comments.push(comment)
        return processHandle(apiResult({ commentCreate: { success: true, comment: { id: comment.id } } }))
      }
      throw new Error('unexpected fake Linear query: ' + String(query).slice(0, 80))
    },
  }
  const fileService = makeFakeFs()
  const linearTools = new Map()
  let provided = null
  linearPlugin.apply({
    get(name) {
      if (name === 'tools') return { register(definition) { linearTools.set(definition.name, definition) } }
      if (name === 'fs') return fileService
      if (name === 'subprocess') return subprocess
      if (name === 'credentials') return { async resolve() { return { value: 'fake-token' } } }
      return undefined
    },
    provide(name, api) { if (name === 'autoresearchLinear') provided = api },
  })
  assert.ok(provided, 'the linear row must provide the autoresearchLinear facet service through ctx.provide')
  assert.deepEqual(['createComment', 'postEvidenceEvent', 'readNodeContext', 'updateIssueState', 'updateNodeContext'].sort(), Object.keys(provided).sort(), 'the facet exposes exactly the frozen §2C methods')
  const linearExec = { agent: { session: { header: { cwd: baseDir, delegationDepth: 0 } } } }
  const callTool = (name, args) => linearTools.get(name).execute(args, linearExec)
  const callService = (method, args) => provided[method]({ exec: linearExec, baseDir, ...args })

  // readNodeContext: same shape/result as the tool (shared implementation).
  const serviceRead = await callService('readNodeContext', { projectId, nodeId: 'alpha', issueId: 'ISS-1' })
  assert.equal(serviceRead.ok, true)
  assert.equal(serviceRead.issue.id, 'ISS-1')
  assert.equal(serviceRead.issue.projectId, 'LP-1')
  assert.equal(serviceRead.issue.stateType, 'unstarted')
  assert.equal(serviceRead.freshness.contextDigest, core.contextBlockDigest(initialContext))
  const toolRead = await callTool('linear_get_node_context', { issueId: 'ISS-1', projectId, nodeId: 'alpha', baseDir })
  assert.equal(toolRead.ok, true)
  assert.deepEqual(toolRead.issue, serviceRead.issue)
  assert.equal(toolRead.freshness.contextDigest, serviceRead.freshness.contextDigest, 'the facet and the tool read the same block digest')

  // updateNodeContext: the facet's CAS failure shape is the tool's own.
  const updatedContext = core.normalizeContextState({ ...initialContext, objective: 'Done via the facet.' })
  await assert.rejects(callService('updateNodeContext', { projectId, nodeId: 'alpha', issueId: 'ISS-1', state: updatedContext, expectedContextDigest: 'e'.repeat(64) }), /LINEAR_CONTEXT_CONCURRENT/)
  const updated = await callService('updateNodeContext', { projectId, nodeId: 'alpha', issueId: 'ISS-1', state: updatedContext, expectedContextDigest: core.contextBlockDigest(initialContext), reason: 'close' })
  assert.equal(updated.ok, true)
  assert.equal(updated.contextDigest, core.contextBlockDigest(updatedContext))
  assert.match(remote.issue.description, /Done via the facet/)

  // createComment: marker idempotency is the tool's own (second call skips).
  const marker = core.CLOSE_COMMENT_MARKER_PREFIX + 'f'.repeat(64)
  const body = 'Marker: ' + marker + '\n\nClosed.'
  const first = await callService('createComment', { issueId: 'ISS-1', body, idempotencyMarker: marker })
  assert.equal(first.ok, true)
  assert.equal(first.skipped, false)
  const second = await callService('createComment', { issueId: 'ISS-1', body, idempotencyMarker: marker })
  assert.equal(second.ok, true)
  assert.equal(second.skipped, true)
  assert.equal(second.commentId, first.commentId)
  const toolComment = await callTool('linear_create_comment', { id: 'ISS-1', body, idempotencyMarker: marker, baseDir })
  assert.equal(toolComment.ok, true)
  assert.equal(toolComment.skipped, true, 'the tool and the facet share the same marker dedupe')

  // updateIssueState: the facet resolves "Done" by name from workspace
  // metadata; the tool keeps its explicit-stateId contract and same shape.
  const stateService = await callService('updateIssueState', { issueId: 'ISS-1', stateName: 'Done' })
  assert.equal(stateService.ok, true)
  assert.equal(stateService.success, true)
  assert.equal(stateService.state, 'Done')
  const stateTool = await callTool('linear_update_issue', { id: 'ISS-1', stateId: 'state-done', baseDir })
  assert.equal(stateTool.ok, true)
  assert.equal(stateTool.success, true)
  assert.equal(stateTool.state, 'Done')

  // postEvidenceEvent: deterministic at => replay dedupes on the same marker.
  const eventInput = { projectId, issueId: 'ISS-1', nodeId: 'alpha', type: 'project-republished', summary: 'Alpha closed.', evidence: [ACCEPTANCE_HASH], at: '2026-01-02T00:00:00.000Z' }
  const eventFirst = await callService('postEvidenceEvent', eventInput)
  assert.equal(eventFirst.ok, true)
  assert.equal(eventFirst.skipped, false)
  assert.equal(eventFirst.marker, core.EVIDENCE_COMMENT_MARKER_PREFIX + eventFirst.event.digest)
  const eventReplay = await callService('postEvidenceEvent', eventInput)
  assert.equal(eventReplay.ok, true)
  assert.equal(eventReplay.skipped, true, 'a replay with the same event digest must not create a duplicate evidence comment')

  // The marker vocabulary includes the new close token, and a QUOTED marker is
  // still human input (the line-start anchor is load-bearing).
  assert.equal(core.isAutoresearchComment('autoresearch-close:' + 'a'.repeat(64)), true)
  assert.equal(core.isAutoresearchComment('Marker: autoresearch-close:' + 'a'.repeat(64)), true)
  assert.equal(core.isAutoresearchComment('why does the tool print `Marker: autoresearch-close:x`?'), false)
})
