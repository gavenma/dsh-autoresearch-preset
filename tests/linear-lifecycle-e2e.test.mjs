import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { core, NOW, plan as canonicalPlan, node as canonicalNode } from './helpers/canonical-fixtures.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(await fs.readFile(path.join(root, 'tools', 'build-manifest.json'), 'utf8'))
const orchestrator = await import(pathToFileURL(path.join(root, manifest.entries.orchestrator)).href)
const linearBundle = await import(pathToFileURL(path.join(root, manifest.entries.linear)).href)
const projectstate = orchestrator.createLibraries.projectstate
const linear = linearBundle.createLibraries.linearCore
const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'autoresearch-linear-lifecycle-'))
const projectId = 'branch-converge'
const projectDir = path.join(baseDir, '.research-agent', 'projects', projectId)
const plan = canonicalPlan({
  projectId, projectName: 'Branch convergence', revision: 1, integrationId: 'integration',
  nodes: [
    canonicalNode({ id: 'left', artifactFormat: 'markdown', title: 'Left' }),
    canonicalNode({ id: 'right', artifactFormat: 'markdown', title: 'Right' }),
    canonicalNode({ id: 'merge', artifactFormat: 'markdown', title: 'Merge', dependsOn: ['left', 'right'] }),
    canonicalNode({ id: 'integration', kind: 'integration', roles: ['research_integration_editor', 'research_integration_verifier'], title: 'Integration', dependsOn: ['merge'] }),
  ],
})
const versions = new Map()
const fops = {
  async ensureDir(dir) { await fs.mkdir(dir, { recursive: true }) },
  async exists(file) { try { await fs.access(file); return true } catch { return false } },
  async readJson(file) { try { return JSON.parse(await fs.readFile(file, 'utf8')) } catch { return undefined } },
  async writeJson(file, value, mode) {
    await this.writeText(file, JSON.stringify(value, null, 2) + '\n', mode)
  },
  async writeText(file, text, mode = {}) {
    await fs.mkdir(path.dirname(file), { recursive: true })
    if (mode.kind === 'replaceIfVersion' && versions.get(file) !== mode.version) {
      throw Object.assign(new Error('version mismatch'), { code: 'FS_STALE_VERSION' })
    }
    await fs.writeFile(file, text, mode.kind === 'createIfAbsent' ? { flag: 'wx' } : undefined)
    versions.set(file, (versions.get(file) ?? 0) + 1)
  },
  async statInfo(file) { return await this.exists(file) ? { version: versions.get(file) ?? 1 } : undefined },
  async listDir(dir) { try { return (await fs.readdir(dir, { withFileTypes: true })).map((entry) => ({ name: entry.name, dir: entry.isDirectory() })) } catch { return [] } },
}

const issueMap = { left: 'ISS-L', right: 'ISS-R', merge: 'ISS-M', integration: 'ISS-I' }
const statePath = path.join(projectDir, 'state.json')
const readJournal = () => fops.readJson(statePath)
const contexts = new Map()
const completedIssues = new Set()
const runCommand = promisify(execFile)
const subprocess = {
  async resolveExecutable(name) { return name },
  spawn({ argv, cwd }) {
    const result = runCommand(argv[0], argv.slice(1), { cwd }).then(
      ({ stdout, stderr }) => ({ exitCode: 0, stdout, stderr }),
      ({ code, stdout, stderr }) => ({ exitCode: typeof code === 'number' ? code : 127, stdout, stderr }),
    )
    return {
      done: result.then(({ exitCode }) => ({ exitCode })),
      collected: {
        stdout: { readFrom: async () => ({ text: (await result).stdout ?? '' }) },
        stderr: { readFrom: async () => ({ text: (await result).stderr ?? '' }) },
      },
    }
  },
}
const tools = new Map()
const services = {
  tools: { register(definition) { tools.set(definition.name, definition) } },
  subprocess,
  fs: {
    async resolve(target, options = {}) { return path.resolve(options.cwd ?? '.', target) },
    async readText(target) { return fs.readFile(target, 'utf8') },
    async readBytes(target) { return fs.readFile(target) },
    async writeText(target, text, mode) { await fops.writeText(target, text, mode) },
    async stat(target) {
      try {
        const info = await fs.stat(target)
        return { version: versions.get(target) ?? 1, type: info.isDirectory() ? 'directory' : 'file', size: info.size }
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
    async listDir(target) { return (await fops.listDir(target)).map(({ name, dir }) => ({ name, type: dir ? 'directory' : 'file' })) },
    async remove(target) { await fs.rm(target, { force: true }) },
  },
  autoresearchLinear: {
    async readNodeContext(input) {
      assert.equal(input.projectId, projectId)
      assert.equal(input.issueId, issueMap[input.nodeId])
      const completed = completedIssues.has(input.issueId)
      return {
        ok: true,
        issue: { id: input.issueId, projectId: 'LP-1', state: completed ? 'Done' : 'Started', stateType: completed ? 'completed' : 'started' },
        context: contexts.get(input.nodeId),
        freshness: { newHumanComments: 0 },
      }
    },
    async updateNodeContext({ nodeId, state, expectedContextDigest, beforeWrite }) {
      await beforeWrite()
      assert.equal(core.contextBlockDigest(contexts.get(nodeId)), expectedContextDigest)
      contexts.set(nodeId, state)
      return { ok: true, contextDigest: core.contextBlockDigest(state) }
    },
    async postEvidenceEvent({ beforeWrite }) {
      await beforeWrite()
      return { ok: true }
    },
    async createComment({ beforeWrite }) {
      await beforeWrite()
      return { ok: true }
    },
    async updateIssueState({ issueId, requireCompleted, beforeWrite }) {
      await beforeWrite()
      assert.equal(requireCompleted, true)
      completedIssues.add(issueId)
      return { ok: true, state: 'Done' }
    },
  },
}
orchestrator.default.apply({ get: (name) => services[name] })
const exec = { agent: { session: { header: { cwd: baseDir, delegationDepth: 0 } } } }
const invoke = (name, args) => tools.get(name).execute(args, exec)

function contextFor(nodeId, status = 'todo') {
  const contract = core.nodeContract(plan, nodeId)
  const context = core.normalizeContextState({
    nodeId, status, objective: contract.expectedOutcome,
    contract: { planRevision: plan.revision, nodeRevision: 1, contractDigest: contract.digest },
    watermark: NOW,
  })
  contexts.set(nodeId, context)
  return { contract, contextDigest: core.contextBlockDigest(context) }
}

async function startRun(nodeId) {
  const { contextDigest } = contextFor(nodeId)
  const issueId = issueMap[nodeId]
  return invoke('autoresearch_init_run', { projectId, nodeId, issueId, sourceType: 'linear', contextDigest })
}

async function finishRun(nodeId, { runDir }) {
  const { contract, contextDigest } = contextFor(nodeId, 'in_progress')
  const artifactPath = contract.outputContract.artifactPath
  const text = `# ${nodeId}\n\nAccepted draft.\n`
  const outputHash = core.sha256Text(text)
  const receipt = core.acceptanceReceipt({
    contract, artifactPath, outputHash, nodeRevision: 1, issuedAt: NOW,
    criteria: contract.acceptance.map(({ id, required }) => ({ id, required, result: 'PASS', evidence: [artifactPath] })),
  })
  await fops.writeText(path.join(baseDir, runDir, artifactPath), text)
  await fops.writeJson(path.join(baseDir, runDir, 'acceptance.json'), receipt)
  const result = await invoke('autoresearch_close_node', { projectId, nodeId, runDir, contextDigest })
  assert.equal(result.ok, true, JSON.stringify(result.linear))
  assert.equal(result.status, 'complete')
  assert.equal(result.linear.status, 'confirmed')
  assert.deepEqual(result.journalSync.receipts, [receipt.receiptHash, outputHash, runDir + '/acceptance.json'])
  return readJournal()
}

try {
  await fs.mkdir(projectDir, { recursive: true })
  await fops.writeJson(path.join(projectDir, 'plan.json'), plan)
  const state = projectstate.emptyState(plan)
  state.project.linearProjectId = 'LP-1'
  await fops.writeJson(path.join(projectDir, 'state.json'), state)
  const approvedPlan = await fs.readFile(path.join(projectDir, 'plan.json'), 'utf8')

  assert.deepEqual(projectstate.readySet(plan, state), ['left', 'right'])
  assert.equal(projectstate.readySet(plan, state)[0], 'left')
  await assert.rejects(projectstate.transitionNode(fops, baseDir, projectId, 'left', 'claim', { leaseId: 'left-lease' }), /linear-bound claim requires contextDigest/)
  const left = await startRun('left')
  const leftClaim = await readJournal()
  assert.equal(leftClaim.nodes.left.contextDigest, core.contextBlockDigest(contexts.get('left')))
  assert.deepEqual(projectstate.readySet(plan, leftClaim), ['right'])
  const right = await startRun('right')
  await finishRun('left', left)
  const failure = await projectstate.failNode(fops, baseDir, projectId, 'right', 'verification failed')

  assert.deepEqual(failure.heldNodeIds, ['merge', 'integration'])
  assert.equal(failure.state.nodes.left.status, 'done')
  assert.equal(failure.state.nodes.right.status, 'todo')
  assert.deepEqual(failure.state.nodes.merge.causalHolds[0].blockedBy, ['right'])
  assert.deepEqual(failure.state.nodes.integration.causalHolds[0].blockedBy, ['right'])
  assert.equal(failure.state.nodes.merge.projectionStatus, 'pending')
  assert.equal(failure.state.nodes.integration.projectionStatus, 'pending')
  assert.deepEqual(projectstate.readySet(plan, failure.state), ['right'])
  const retryContext = contextFor('right', 'todo')
  await projectstate.transitionNode(fops, baseDir, projectId, 'right', 'retry', { contextDigest: retryContext.contextDigest })
  const resumedContext = contextFor('right')
  await projectstate.transitionNode(fops, baseDir, projectId, 'right', 'claim', { contextDigest: resumedContext.contextDigest })
  const recovered = await finishRun('right', right)
  assert.deepEqual(recovered.nodes.merge.causalHolds, [])
  assert.deepEqual(recovered.nodes.integration.causalHolds, [])
  assert.equal(recovered.nodes.merge.projectionStatus, 'pending')
  assert.deepEqual(projectstate.readySet(plan, recovered), [])
  const ready = await invoke('autoresearch_project_status', { projectId })
  assert.deepEqual(ready.readySet, ['merge'])
  // Contention is injected by advancing the file version DURING the journal read.
  // The write must therefore refuse rather than persist a torn snapshot; the
  // conflict is reported as PROJECT_STATE_CONFLICT naming the path.
  let injectedContention = false
  const contendedFops = {
    ...fops,
    async readJson(file) {
      const value = await fops.readJson(file)
      if (!injectedContention && file === statePath) {
        injectedContention = true
        versions.set(file, versions.get(file) + 1)
      }
      return value
    },
  }
  const { contextDigest } = contextFor('merge')
  await assert.rejects(projectstate.transitionNode(contendedFops, baseDir, projectId, 'merge', 'claim', { leaseId: 'losing-writer', contextDigest }), /PROJECT_STATE_CONFLICT/)
  assert.equal((await readJournal()).nodes.merge.status, 'todo')
  const merged = await finishRun('merge', await startRun('merge'))
  assert.equal(projectstate.integrationStatus(plan, merged).ready, false)
  const preflight = await invoke('autoresearch_integration_preflight', { projectId })
  assert.equal(preflight.allNodesReady, true, JSON.stringify(preflight))
  assert.deepEqual(projectstate.readySet(plan, merged), [])
  assert.equal(await fs.readFile(path.join(projectDir, 'plan.json'), 'utf8'), approvedPlan)

  const edges = linear.deriveDependencyRelations(plan, issueMap)
  assert.deepEqual(edges.map(({ issueId, relatedIssueId }) => [issueId, relatedIssueId]).sort(), [['ISS-L', 'ISS-M'], ['ISS-M', 'ISS-I'], ['ISS-R', 'ISS-M']])

  const interruptedEdge = edges.find((edge) => edge.upstreamNodeId === 'right' && edge.downstreamNodeId === 'merge')
  const event = linear.makeSyncEvent({ projectId, nodeId: 'merge', operation: 'relation.create', payload: interruptedEdge })
  const outbox = linear.transitionOutbox(linear.makeOutboxRecord({ event, mutation: { operation: 'relation.create', payload: interruptedEdge } }), 'attempt')
  const afterRestart = JSON.parse(JSON.stringify(outbox))
  assert.equal(linear.confirmationMatches(afterRestart.confirms, { type: 'blocks', relatedIssue: { id: 'ISS-M' } }), true)
  assert.equal(linear.transitionOutbox(afterRestart, 'confirm', { readBack: true }).status, 'confirmed')

  const walProject = 'wal-order'
  const firstEvent = linear.makeSyncEvent({ projectId: walProject, nodeId: 'merge', operation: 'node.project', payload: { issueId: 'ISS-M', status: 'in_progress', stateId: 'started', blockedLabelId: 'blocked', blockedBy: [] }, createdAt: '2026-01-01T00:00:00.000Z' })
  await linear.persistSyncEvent(fops, baseDir, walProject, firstEvent)
  const firstRecord = linear.makeOutboxRecord({ event: firstEvent, mutation: { operation: firstEvent.operation, payload: firstEvent.payload }, createdAt: firstEvent.createdAt })
  await linear.persistOutboxRecord(fops, baseDir, walProject, firstRecord)
  const secondEvent = linear.makeSyncEvent({ prevDigest: firstEvent.digest, projectId: walProject, nodeId: 'merge', operation: 'node.project', payload: { issueId: 'ISS-M', status: 'todo', stateId: 'todo', blockedLabelId: 'blocked', blockedBy: [] }, createdAt: '2026-01-01T00:00:01.000Z' })
  await linear.persistSyncEvent(fops, baseDir, walProject, secondEvent)
  const secondRecord = linear.makeOutboxRecord({ event: secondEvent, mutation: { operation: secondEvent.operation, payload: secondEvent.payload }, createdAt: secondEvent.createdAt })
  await linear.persistOutboxRecord(fops, baseDir, walProject, secondRecord)
  const ordered = await linear.listOutboxRecords(fops, baseDir, walProject)
  assert.deepEqual(ordered.map((record) => record.payload.stateId), ['started', 'todo'])
  const corruptPath = path.join(linear.syncRoot(baseDir, walProject), 'outbox', secondRecord.mutationKey + '.json')
  await fops.writeJson(corruptPath, { ...secondRecord, payload: { ...secondRecord.payload, stateId: 'tampered' } })
  await assert.rejects(linear.listOutboxRecords(fops, baseDir, walProject), /does not match its WAL event/)

  console.log('fake Linear branching/converging lifecycle e2e passed for generation ' + manifest.generation)
} finally {
  await fs.rm(baseDir, { recursive: true, force: true })
}
