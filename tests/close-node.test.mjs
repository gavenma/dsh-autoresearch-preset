// autoresearch_close_node + the autoresearchLinear facet service (issue §7).
//
// The defect this pins: completing a Linear-backed node was a six-step manual
// choreography (context write with CAS retries, digest re-read recovery cache,
// fresh-marker comment, journal transition, issue state, evidence event) whose
// failure modes were distinct and undocumented. One idempotent close-out
// operation must exist, and it must be:
//   - journal-only for non-Linear projects, with canonical fields only (the
//     journal node schema has `receipts`; a `receipt` object corrupted it);
//   - ordered (context read -> context CAS write -> comment -> state -> evidence
//     -> journal LAST) and fail closed (a failed Linear step never marks the
//     journal done);
//   - idempotent-by-construction: the close-comment marker is derived from the
//     close receipt digest and the evidence marker from a deterministic event
//     digest, so a partial/retried close converges without duplicates;
//   - a lazy consumer of the isolated `autoresearchLinear` facet service (never
//     captured in apply), whose methods share the EXISTING tool implementations.
//
// These tests import the src modules directly (AGENTS.md §5: a targeted
// regression needs no generated bundle; the Lead builds those once).
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import * as core from '../src/autoresearch-core.mjs'
import orchestrator, { createLibraries } from '../src/research-orchestrator.mjs'
import linearPlugin from '../src/linear.mjs'

const { projectstate } = createLibraries
const NOW = '2026-01-01T00:00:00.000Z'
const CONTRACT_DIGEST = 'c'.repeat(64)
const ACCEPTANCE_HASH = 'd'.repeat(64)
const OUTPUT_TEXT = 'Alpha deliverable.\n'
const OUTPUT_HASH = core.sha256Text(OUTPUT_TEXT)
const tempRoots = []

// ── fake fs with version CAS (the journal primitive needs it) ───────────────
function makeFakeFs() {
  const versions = new Map()
  const versionOf = async (target) => {
    if (versions.has(target)) return versions.get(target)
    try { await fs.stat(target); return 1 } catch { return undefined }
  }
  return {
    async resolve(target, options = {}) {
      return path.isAbsolute(target) ? target : path.resolve(options.cwd ?? '.', target)
    },
    async readText(target) { return await fs.readFile(target, 'utf8') },
    async readBytes(target) { return await fs.readFile(target) },
    async writeText(target, content, mode = {}) {
      await fs.mkdir(path.dirname(target), { recursive: true })
      const before = await versionOf(target)
      if (mode?.kind === 'createIfAbsent') {
        await fs.writeFile(target, content, { flag: 'wx' })
      } else {
        if (mode?.kind === 'replaceIfVersion' && before !== mode.version) {
          throw Object.assign(new Error('file changed since it was read'), { code: 'FS_STALE_VERSION' })
        }
        await fs.writeFile(target, content)
      }
      versions.set(target, (before ?? 0) + 1)
    },
    async stat(target) {
      try { const info = await fs.stat(target); return { version: await versionOf(target) ?? 1, type: info.isDirectory() ? 'directory' : 'file', size: info.size } } catch { return undefined }
    },
    async listDir(target) {
      try { return (await fs.readdir(target, { withFileTypes: true })).map((entry) => ({ name: entry.name, type: entry.isDirectory() ? 'directory' : 'file' })) } catch { return [] }
    },
  }
}

// ── one project fixture on disk (plan + journal + optional bound run) ──────
async function setupProject({ projectId, linear, withRun = true, nodeStatus = 'in_progress' }) {
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'autoresearch-close-node-'))
  tempRoots.push(baseDir)
  const projectDir = path.join(baseDir, '.research-agent', 'projects', projectId)
  await fs.mkdir(projectDir, { recursive: true })
  const plan = {
    kind: 'plan',
    projectId,
    projectName: 'Close node fixture',
    revision: 1,
    approvedAt: NOW,
    integrationId: 'integration',
    projectContract: { goal: 'Close the node.', deliverables: [], acceptance: [{ id: 'P-01', text: 'Done.', required: true }], wordBudget: null, rebuildable: false, diagnosticMappings: [] },
    nodes: [
      { id: 'alpha', title: 'Alpha', dependsOn: [] },
      { id: 'integration', title: 'Integration', dependsOn: ['alpha'] },
    ],
  }
  const runDirRel = '.research-agent/runs/alpha/run-1'
  const runDirAbs = path.join(baseDir, runDirRel)
  await fs.writeFile(path.join(projectDir, 'plan.json'), JSON.stringify(plan, null, 2) + '\n')
  const state = projectstate.emptyState(plan)
  state.project = { linearProjectId: linear ? 'LP-1' : '', url: '', createdAt: '' }
  Object.assign(state.nodes.alpha, { status: nodeStatus, issueId: linear ? 'ISS-1' : '', runDir: runDirRel, runStatus: '', receipts: [] })
  await fs.writeFile(path.join(projectDir, 'state.json'), JSON.stringify(state, null, 2) + '\n')
  let acceptance = null
  if (withRun) {
    await fs.mkdir(runDirAbs, { recursive: true })
    await fs.writeFile(path.join(runDirAbs, 'node-contract.json'), JSON.stringify({
      kind: 'node-contract',
      projectId,
      nodeId: 'alpha',
      planRevision: 1,
      artifactFormat: 'markdown',
      contractDigest: CONTRACT_DIGEST,
      contract: { outputContract: { artifactPath: 'output.md' } },
    }, null, 2) + '\n')
    await fs.writeFile(path.join(runDirAbs, 'output.md'), OUTPUT_TEXT)
    acceptance = {
      kind: 'acceptance-receipt',
      projectId,
      nodeId: 'alpha',
      nodeContractDigest: CONTRACT_DIGEST,
      outputHash: OUTPUT_HASH,
      overall: 'PASS',
      receiptHash: ACCEPTANCE_HASH,
      issuedAt: '2026-01-02T00:00:00.000Z',
    }
    await fs.writeFile(path.join(runDirAbs, 'acceptance.json'), JSON.stringify(acceptance, null, 2) + '\n')
    await fs.writeFile(path.join(runDirAbs, 'run.json'), JSON.stringify({ projectId, nodeId: 'alpha', runId: 'run-1', issueId: linear ? 'ISS-1' : '', status: 'complete' }, null, 2) + '\n')
  }
  const expectedReceipts = withRun ? [ACCEPTANCE_HASH, OUTPUT_HASH, runDirRel + '/acceptance.json'] : []
  return { baseDir, projectDir, runDirRel, runDirAbs, expectedReceipts, acceptance }
}

function readJournal(projectDir) {
  return fs.readFile(path.join(projectDir, 'state.json'), 'utf8').then(JSON.parse)
}

function makeExec(baseDir) {
  return { agent: { session: { header: { cwd: baseDir, delegationDepth: 0 } } } }
}

// ── the orchestrator facet, mounted once; fs/facet read lazily per scenario ─
// `apply` captures `ctx.get('fs')` once, so hand it a facade that delegates to
// the scenario's fake fs — exactly how a real mount behaves (same service).
const registered = new Map()
const env = { fs: null, linear: undefined, subprocess: undefined }
const fsFacade = {
  resolve: (...args) => env.fs.resolve(...args),
  readText: (...args) => env.fs.readText(...args),
  readBytes: (...args) => env.fs.readBytes(...args),
  writeText: (...args) => env.fs.writeText(...args),
  stat: (...args) => env.fs.stat(...args),
  listDir: (...args) => env.fs.listDir(...args),
}
env.fs = fsFacade
// `apply` captures the subprocess seam once, so delegate to the scenario's fake
// (init_run needs /bin/mkdir; the close paths themselves need no command).
const subprocessFacade = {
  resolveExecutable: (...args) => env.subprocess.resolveExecutable(...args),
  spawn: (...args) => env.subprocess.spawn(...args),
}
orchestrator.apply({
  get(name) {
    if (name === 'fs') return fsFacade
    if (name === 'subprocess') return subprocessFacade
    if (name === 'tools') return { register(definition) { registered.set(definition.name, definition) } }
    if (name === 'autoresearchLinear') return env.linear
    return undefined
  },
})
const invoke = (name, args, baseDir) => registered.get(name).execute(args, makeExec(baseDir))

// A confined-runner double that can only create directories (what init_run needs
// from the subprocess seam). Returns realistic spawn handles so the policy
// wrapper observes ordinary command outcomes.
function makeMkdirSubprocess() {
  return {
    async resolveExecutable(name) { return name },
    spawn({ argv }) {
      const done = (async () => {
        if (argv[0] === '/bin/mkdir') { await fs.mkdir(argv[argv.length - 1], { recursive: true }); return { exitCode: 0 } }
        return { exitCode: 127 }
      })()
      return {
        done,
        collected: { stdout: { readFrom: async () => ({ text: '' }) }, stderr: { readFrom: async () => ({ text: '' }) } },
      }
    },
  }
}

// A canonical plan that validatePlan accepts, so init_run can contract-bind.
function canonicalFixturePlan(projectId) {
  return {
    kind: core.PLAN_KIND,
    projectId,
    projectName: 'Claim fixture',
    revision: 1,
    approvedAt: NOW,
    integrationId: 'integration',
    projectContract: { goal: 'Claim fixture.', deliverables: [], acceptance: [{ id: 'P-01', text: 'Done.', required: true }], test: '', wordBudget: null, rebuildable: false, diagnosticMappings: [] },
    nodes: [
      { id: 'alpha', title: 'Alpha', expectedOutcome: 'Alpha done.', kind: 'research', artifactFormat: 'markdown', roles: ['research_author'], acceptance: [{ id: 'A-01', text: 'Done.', required: true }], test: '', outputContract: { artifactPath: 'output.md' }, budget: { numScouts: 0, numJudges: 0, maxPasses: 1, convergenceThreshold: 1 }, dependsOn: [] },
      { id: 'integration', title: 'Integration', expectedOutcome: 'All integrated.', kind: 'integration', artifactFormat: 'tex', roles: ['research_integration_editor', 'research_integration_verifier'], acceptance: [{ id: 'I-01', text: 'Done.', required: true }], test: '', outputContract: { artifactPath: 'output.tex', texMode: 'standalone' }, budget: { numScouts: 0, numJudges: 0, maxPasses: 1, convergenceThreshold: 1 }, dependsOn: ['alpha'] },
    ],
  }
}

// ══ 1. non-Linear project: journal-only close, canonical fields only ════════
{
  const projectId = 'close-local'
  const fx = await setupProject({ projectId, linear: false })
  env.fs = makeFakeFs()
  env.linear = undefined
  const base = {
    projectId,
    nodeId: 'alpha',
    baseDir: fx.baseDir,
    doneContext: { completed: [{ id: 'a1', text: 'Alpha artifact accepted.', evidence: ACCEPTANCE_HASH }] },
    evidence: { type: 'project-republished', summary: 'Alpha closed locally.' },
  }
  const result = await invoke('autoresearch_close_node', base, fx.baseDir)
  assert.equal(result.ok, true, 'a non-Linear close must succeed without any Linear facet: ' + JSON.stringify(result))
  assert.equal(result.linear, 'not-bound')
  assert.equal(result.journal.status, 'done')
  assert.deepEqual(result.journal.receipts, fx.expectedReceipts, 'receipts must be derived exactly as finalize derives them')
  assert.equal(result.journal.contextDigest, null, 'a non-Linear close records no context digest')
  assert.ok(result.receiptDigest, 'the consolidated receipt carries its digest')

  const journal = await readJournal(fx.projectDir)
  assert.equal(journal.nodes.alpha.status, 'done')
  assert.deepEqual(journal.nodes.alpha.receipts, fx.expectedReceipts)
  assert.equal(journal.nodes.alpha.runStatus, 'complete', 'a contract-bound close records the canonical completion fields')
  assert.equal('receipt' in journal.nodes.alpha, false, 'the journal node must never carry a non-canonical receipt object')
  assert.equal(core.validateRecord(journal).ok, true, 'the journal must still validate after the close: ' + core.validateRecord(journal).errors.join(' '))

  // Replay converges: same journal shape, no corruption, no duplicate receipts.
  const replay = await invoke('autoresearch_close_node', base, fx.baseDir)
  assert.equal(replay.ok, true)
  assert.deepEqual(replay.journal.receipts, fx.expectedReceipts)
  const journalAfterReplay = await readJournal(fx.projectDir)
  assert.equal('receipt' in journalAfterReplay.nodes.alpha, false)
  assert.equal(core.validateRecord(journalAfterReplay).ok, true)

  // ── unbound legacy run (no node-contract.json): receipts=[] and transition ─
  const legacyProjectId = 'close-local-legacy'
  const legacy = await setupProject({ projectId: legacyProjectId, linear: false, withRun: false })
  env.fs = makeFakeFs()
  const legacyPlan = { kind: 'plan', projectId: legacyProjectId, integrationId: 'integration', nodes: [{ id: 'alpha' }, { id: 'integration' }] }
  const legacyState = projectstate.emptyState(legacyPlan)
  legacyState.project = { linearProjectId: '', url: '', createdAt: '' }
  Object.assign(legacyState.nodes.alpha, { status: 'in_progress', runDir: '.research-agent/runs/alpha/legacy' })
  await fs.writeFile(path.join(legacy.projectDir, 'state.json'), JSON.stringify(legacyState, null, 2) + '\n')
  const legacyResult = await invoke('autoresearch_close_node', {
    projectId: legacyProjectId,
    nodeId: 'alpha',
    baseDir: legacy.baseDir,
    doneContext: { remaining: [] },
    evidence: { type: 'project-republished', summary: 'Legacy close.' },
  }, legacy.baseDir)
  assert.equal(legacyResult.ok, true)
  assert.deepEqual(legacyResult.journal.receipts, [], 'an unbound legacy run records empty receipts')
  assert.equal((await readJournal(legacy.projectDir)).nodes.alpha.status, 'done')

  // A close that can derive no receipt from the run must PRESERVE the receipts
  // the journal already records (finalize is their canonical writer) — never
  // overwrite them with [].
  const preserveProjectId = 'close-local-preserve'
  const preserve = await setupProject({ projectId: preserveProjectId, linear: false, withRun: false })
  env.fs = makeFakeFs()
  const preservePlan = { kind: 'plan', projectId: preserveProjectId, integrationId: 'integration', nodes: [{ id: 'alpha' }, { id: 'integration' }] }
  const preserveState = projectstate.emptyState(preservePlan)
  preserveState.project = { linearProjectId: '', url: '', createdAt: '' }
  const recordedReceipts = [ACCEPTANCE_HASH, 'f'.repeat(64), '.research-agent/runs/alpha/run-1/acceptance.json']
  Object.assign(preserveState.nodes.alpha, { status: 'in_progress', runDir: '', receipts: recordedReceipts })
  await fs.writeFile(path.join(preserve.projectDir, 'state.json'), JSON.stringify(preserveState, null, 2) + '\n')
  const preserved = await invoke('autoresearch_close_node', {
    projectId: preserveProjectId,
    nodeId: 'alpha',
    baseDir: preserve.baseDir,
    doneContext: { remaining: [] },
    evidence: { type: 'project-republished', summary: 'Preserve receipts.' },
  }, preserve.baseDir)
  assert.equal(preserved.ok, true)
  assert.deepEqual(preserved.journal.receipts, recordedReceipts, 'journal-recorded receipts are preserved, never clobbered with []')
  assert.ok(preserved.steps.some((step) => String(step.detail).includes('journal-recorded receipts preserved')))
}

// ══ 1b. init_run's claim transition records the node's Linear issue id ═════
// The journal is the authoritative local owner of the Linear identity; close_node
// resolves journal -> run.json -> fail closed. This pins the claim-transition
// write that makes the journal authoritative for new Linear-backed runs (it is
// the existing transition, not a second journal writer).
{
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'autoresearch-claim-linear-'))
  tempRoots.push(baseDir)
  env.fs = makeFakeFs()
  env.subprocess = makeMkdirSubprocess()
  env.linear = undefined
  const projectId = 'claim-linear'
  const projectDir = path.join(baseDir, '.research-agent', 'projects', projectId)
  await fs.mkdir(projectDir, { recursive: true })
  const plan = canonicalFixturePlan(projectId)
  assert.equal(core.validatePlan(plan).ok, true, 'the init_run fixture plan must validate')
  await fs.writeFile(path.join(projectDir, 'plan.json'), JSON.stringify(plan, null, 2) + '\n')
  const state = projectstate.emptyState(plan)
  state.project = { linearProjectId: 'LP-1', url: '', createdAt: '' }
  await fs.writeFile(path.join(projectDir, 'state.json'), JSON.stringify(state, null, 2) + '\n')
  const initResult = await invoke('autoresearch_init_run', { projectId, nodeId: 'alpha', issueId: 'ISS-9', issueTitle: 'Alpha', sourceType: 'linear', contextDigest: 'a'.repeat(64), baseDir }, baseDir)
  assert.ok(initResult.runDir, 'init_run returns the run dir')
  const claimed = await readJournal(projectDir)
  assert.equal(claimed.nodes.alpha.issueId, 'ISS-9', 'the claim transition records the node Linear issue id on the journal')
  assert.equal(claimed.nodes.alpha.status, 'in_progress')
  assert.equal(core.validateRecord(claimed).ok, true)

  // A local-only run must NOT label its journal entry with a Linear issue id.
  const localProjectId = 'claim-local'
  const localDir = path.join(baseDir, '.research-agent', 'projects', localProjectId)
  await fs.mkdir(localDir, { recursive: true })
  const localPlan = canonicalFixturePlan(localProjectId)
  await fs.writeFile(path.join(localDir, 'plan.json'), JSON.stringify(localPlan, null, 2) + '\n')
  const localState = projectstate.emptyState(localPlan)
  await fs.writeFile(path.join(localDir, 'state.json'), JSON.stringify(localState, null, 2) + '\n')
  await invoke('autoresearch_init_run', { projectId: localProjectId, nodeId: 'alpha', issueId: 'LOCAL-A', issueTitle: 'Alpha', sourceType: 'local', baseDir }, baseDir)
  assert.equal((await readJournal(localDir)).nodes.alpha.issueId, '', 'a local run does not record a Linear issue id')
  env.subprocess = undefined
}

// ══ 2. Linear-bound project against a fake autoresearchLinear facet ═════════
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
    watermark: '2026-01-01T00:00:00.000Z',
    lastVerified: { at: NOW, contextDigest: '' },
    ...overrides,
  })
}

function makeFakeLinearService({ casFailures = 0, onCasFail = null, fail = {} } = {}) {
  const calls = []
  const comments = []
  const evidence = []
  const holder = { live: makeLiveContext() }
  let casRemaining = casFailures
  const service = {
    calls,
    comments,
    evidence,
    fail,
    get live() { return holder.live },
    async readNodeContext(input) {
      calls.push({ method: 'readNodeContext', issueId: input.issueId, projectId: input.projectId, nodeId: input.nodeId })
      assert.equal(input.issueId, 'ISS-1', 'close_node must resolve and pass the node issue id')
      return { ok: true, status: 'ok', nodeId: input.nodeId, nodeIdMismatch: false, context: structuredClone(holder.live), freshness: { contextDigest: core.contextBlockDigest(holder.live) } }
    },
    async updateNodeContext(input) {
      calls.push({ method: 'updateNodeContext', expectedContextDigest: input.expectedContextDigest, digest: core.contextBlockDigest(input.state) })
      if (fail.update) throw new Error('update transport failed')
      if (casRemaining > 0) {
        casRemaining -= 1
        // Simulate a concurrent writer changing the block AFTER the CAS failed.
        if (typeof onCasFail === 'function') holder.live = onCasFail(structuredClone(holder.live))
        throw Object.assign(new Error('LINEAR_CONTEXT_CONCURRENT: fake concurrent change'), { code: 'LINEAR_CONTEXT_CONCURRENT', liveState: structuredClone(holder.live), liveDigest: core.contextBlockDigest(holder.live) })
      }
      assert.equal(input.expectedContextDigest, core.contextBlockDigest(holder.live), 'every CAS attempt must use the FRESH live digest')
      holder.live = structuredClone(input.state)
      return { ok: true, issueId: input.issueId, nodeId: input.nodeId, contextDigest: core.contextBlockDigest(input.state), eventDigest: 'evt', mutationKey: 'mk', outboxStatus: 'confirmed', recoveryCache: 'cleared', markdown: '' }
    },
    async createComment(input) {
      calls.push({ method: 'createComment', marker: input.idempotencyMarker, body: input.body })
      if (fail.comment) throw new Error('comment transport failed')
      const existing = comments.find((comment) => comment.body.includes(input.idempotencyMarker))
      if (existing) return { ok: true, skipped: true, commentId: existing.id, reason: 'an idempotent comment with the marker already exists' }
      const comment = { id: 'comment-' + comments.length, body: input.body }
      comments.push(comment)
      return { ok: true, success: true, commentId: comment.id, skipped: false }
    },
    async updateIssueState(input) {
      calls.push({ method: 'updateIssueState', stateId: input.stateId, stateName: input.stateName, issueId: input.issueId })
      if (fail.state) return { ok: true, success: false }
      return { ok: true, success: true, state: 'Done' }
    },
    async postEvidenceEvent(input) {
      calls.push({ method: 'postEvidenceEvent', type: input.type, at: input.at, projectId: input.projectId, issueId: input.issueId, nodeId: input.nodeId })
      if (fail.evidence) throw new Error('evidence transport failed')
      const event = core.makeEvidenceEvent({ projectId: input.projectId, nodeId: input.nodeId, type: input.type, summary: input.summary, evidence: input.evidence, at: input.at })
      const existing = evidence.find((item) => item.digest === event.digest)
      const base = { event: { digest: event.digest, type: event.type }, marker: core.EVIDENCE_COMMENT_MARKER_PREFIX + event.digest, eventDigest: 'wal-' + event.digest, mutationKey: 'mk2', outboxStatus: 'confirmed' }
      if (existing) return { ok: true, skipped: true, commentId: 'evidence-comment', ...base }
      evidence.push(event)
      return { ok: true, skipped: false, commentId: 'evidence-comment', ...base }
    },
  }
  return service
}

// ── 2a. ordering + bounded CAS retry with a fresh digest per attempt ──────
{
  const projectId = 'close-linear-cas'
  const fx = await setupProject({ projectId, linear: true })
  env.fs = makeFakeFs()
  const initialDigest = core.contextBlockDigest(makeLiveContext())
  const concurrentEdit = (state) => core.normalizeContextState({ ...state, objective: 'A human edited the objective concurrently.' })
  const concurrentDigest = core.contextBlockDigest(concurrentEdit(makeLiveContext()))
  assert.notEqual(initialDigest, concurrentDigest, 'the fixture must produce a genuinely different live digest')
  const service = makeFakeLinearService({ casFailures: 1, onCasFail: concurrentEdit })
  env.linear = service
  const closeArgs = {
    projectId,
    nodeId: 'alpha',
    baseDir: fx.baseDir,
    doneContext: { completed: [{ id: 'a1', text: 'Artifact accepted.', evidence: ACCEPTANCE_HASH }], remaining: [] },
    evidence: { type: 'project-republished', summary: 'Alpha closed through Linear.' },
  }
  const result = await invoke('autoresearch_close_node', closeArgs, fx.baseDir)
  assert.equal(result.ok, true, 'the close must converge after a concurrent CAS rejection: ' + JSON.stringify(result))
  assert.deepEqual(service.calls.map((call) => call.method), [
    'readNodeContext',
    'updateNodeContext',
    'readNodeContext',
    'updateNodeContext',
    'createComment',
    'updateIssueState',
    'postEvidenceEvent',
  ], 'the ordering is context read -> context CAS -> comment -> state -> evidence; a CAS loss forces ONE fresh re-read before retrying')
  const updates = service.calls.filter((call) => call.method === 'updateNodeContext')
  assert.equal(updates[0].expectedContextDigest, initialDigest)
  assert.equal(updates[1].expectedContextDigest, concurrentDigest, 'the retry must use the FRESH concurrent digest, never the stale one')
  assert.notEqual(updates[0].expectedContextDigest, updates[1].expectedContextDigest)
  assert.equal(result.linear.contextDigest, core.contextBlockDigest(service.live), 'the receipt records the committed context digest')
  assert.equal(result.linear.commentMarker, core.CLOSE_COMMENT_MARKER_PREFIX + result.receiptDigest, 'the close-comment marker is derived from the close receipt digest')
  assert.equal(result.linear.evidenceAt, fx.acceptance.issuedAt, 'the evidence time defaults to the acceptance receipt issuedAt, not the current clock')
  assert.equal(result.linear.evidenceAtSource, 'acceptance.issuedAt')
  assert.match(result.linear.evidenceEventDigest, /^[0-9a-f]{64}$/)
  assert.equal(service.comments.length, 1)
  assert.ok(service.comments[0].body.includes(core.CLOSE_COMMENT_MARKER_PREFIX), 'the comment body carries the machine marker')
  assert.equal(core.isAutoresearchComment(service.comments[0].body), true, 'the preset close comment must classify as MACHINE (the human filter)')
  assert.equal(result.journal.status, 'done')
  assert.equal(result.journal.contextDigest, result.linear.contextDigest)
  assert.deepEqual(result.journal.receipts, fx.expectedReceipts)
  const journal = await readJournal(fx.projectDir)
  assert.equal(journal.nodes.alpha.status, 'done')
  assert.equal(core.validateRecord(journal).ok, true)
  assert.equal('receipt' in journal.nodes.alpha, false)

  // ── idempotent replay: one comment, one evidence event, same markers ─────
  const replay = await invoke('autoresearch_close_node', closeArgs, fx.baseDir)
  assert.equal(replay.ok, true)
  assert.equal(replay.linear.commentMarker, result.linear.commentMarker, 'a replay derives the SAME marker')
  assert.equal(replay.linear.commentId, result.linear.commentId)
  assert.equal(service.comments.length, 1, 'a replay must not duplicate the close comment')
  assert.equal(service.evidence.length, 1, 'a replay must not duplicate the evidence event')
  assert.equal(service.calls.filter((call) => call.method === 'createComment').at(-1).marker, result.linear.commentMarker)
}

// ── 2b. fail closed: a failed Linear step must not mark the journal done ──
{
  const projectId = 'close-linear-failclosed'
  const fx = await setupProject({ projectId, linear: true })
  env.fs = makeFakeFs()
  const service = makeFakeLinearService({ fail: { evidence: true } })
  env.linear = service
  const args = {
    projectId,
    nodeId: 'alpha',
    baseDir: fx.baseDir,
    doneContext: { remaining: [] },
    evidence: { type: 'project-republished', summary: 'Alpha closed through Linear.' },
  }
  const failed = await invoke('autoresearch_close_node', args, fx.baseDir)
  assert.equal(failed.ok, false, 'a failed Linear step must not report success')
  assert.equal(failed.journal, null, 'the journal step must not run after a failed Linear step')
  assert.ok(failed.retryInstruction, 'a partial close names the convergence instruction')
  assert.equal(failed.linear.commentId, 'comment-0', 'the partial receipt names the ids already written')
  assert.equal(failed.linear.issueState, 'Done', 'the partial receipt names the state already applied')
  assert.equal(failed.linear.evidenceEventDigest, null)
  assert.ok(failed.steps.some((step) => step.step === 'evidence' && step.ok === false), 'the failed step is named in the receipt')
  let journal = await readJournal(fx.projectDir)
  assert.equal(journal.nodes.alpha.status, 'in_progress', 'FAIL CLOSED: the node is not journal-done')
  assert.deepEqual(journal.nodes.alpha.receipts, [])

  // Convergence after the fault clears: one comment, one event, journal done.
  service.fail.evidence = false
  const retried = await invoke('autoresearch_close_node', args, fx.baseDir)
  assert.equal(retried.ok, true, 're-calling after the fault converges: ' + JSON.stringify(retried))
  assert.equal(retried.linear.commentMarker, failed.linear.commentMarker, 'the marker is stable across the partial failure')
  assert.equal(service.comments.length, 1, 'the replay skipped the already-posted comment instead of duplicating it')
  assert.equal(service.evidence.length, 1)
  journal = await readJournal(fx.projectDir)
  assert.equal(journal.nodes.alpha.status, 'done')
  assert.equal(core.validateRecord(journal).ok, true)
}

// ── 2c. missing facet + bounded CAS ceiling ────────────────────────────────
{
  const projectId = 'close-linear-no-facet'
  const fx = await setupProject({ projectId, linear: true })
  env.fs = makeFakeFs()
  env.linear = undefined
  await assert.rejects(
    invoke('autoresearch_close_node', {
      projectId,
      nodeId: 'alpha',
      baseDir: fx.baseDir,
      doneContext: { remaining: [] },
      evidence: { type: 'project-republished', summary: 'x' },
    }, fx.baseDir),
    /autoresearchLinear/,
    'a Linear-bound close without the facet must fail closed naming the unmounted service',
  )
  assert.equal((await readJournal(fx.projectDir)).nodes.alpha.status, 'in_progress', 'no facet means no journal step')

  env.fs = makeFakeFs()
  env.linear = makeFakeLinearService({ casFailures: 99 })
  const exhausted = await invoke('autoresearch_close_node', {
    projectId,
    nodeId: 'alpha',
    baseDir: fx.baseDir,
    doneContext: { remaining: [] },
    evidence: { type: 'project-republished', summary: 'x' },
  }, fx.baseDir)
  assert.equal(exhausted.ok, false, 'CAS thrash must fail closed instead of writing a possibly-stale block')
  assert.match(exhausted.error, /CAS did not converge/)
  assert.equal((await readJournal(fx.projectDir)).nodes.alpha.status, 'in_progress')
}

// ══ 3. the autoresearchLinear facet service: same implementation as tools ═══
{
  const projectId = 'service-facet'
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'autoresearch-close-facet-'))
  tempRoots.push(baseDir)
  await fs.mkdir(path.join(baseDir, '.research-agent'), { recursive: true })
  const initialContext = makeLiveContext()
  const remote = {
    issue: {
      id: 'ISS-1', identifier: 'ISS-1', title: 'Alpha', description: core.renderContextBlock(initialContext), url: 'https://linear.invalid/ISS-1',
      state: { id: 'state-todo', name: 'Todo', type: 'unstarted' },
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
  assert.equal(serviceRead.freshness.contextDigest, core.contextBlockDigest(initialContext))
  const toolRead = await callTool('linear_get_node_context', { issueId: 'ISS-1', projectId, nodeId: 'alpha', baseDir })
  assert.equal(toolRead.ok, true)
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
}

for (const tempRoot of tempRoots) await fs.rm(tempRoot, { recursive: true, force: true })
console.log('close-node tests passed')
