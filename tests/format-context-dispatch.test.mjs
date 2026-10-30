import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(await fs.readFile(path.join(root, 'tools', 'build-manifest.json'), 'utf8'))
const { default: orchestrator, createLibraries } = await import(pathToFileURL(path.join(root, manifest.entries.orchestrator)).href)
const { core, projectstate } = createLibraries

const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'autoresearch-format-context-'))
const projectId = 'format-context'
const projectDir = path.join(baseDir, '.research-agent', 'projects', projectId)
const upstreamRun = path.join(baseDir, '.research-agent', 'runs', 'upstream')
const consumerRun = path.join(baseDir, '.research-agent', 'runs', 'consumer')
const artifactText = '\\section{Prior Shape}\nSentinel presentation example with enough text for a stable contribution.\n'
const outputHash = core.sha256Text(artifactText)

const criterion = (id, text) => ({ id, text, required: true })
const budget = { numScouts: 0, numJudges: 0, maxPasses: 1, convergenceThreshold: 1 }
const plan = {
  kind: core.PLAN_KIND,
  projectId,
  projectName: 'Formatting context',
  revision: 1,
  approvedAt: '2026-01-01T00:00:00.000Z',
  integrationId: 'integration',
  projectContract: { goal: 'Test reference-led formatting.', deliverables: [], acceptance: [criterion('P-01', 'Done.')], test: '', wordBudget: null, rebuildable: false, diagnosticMappings: [] },
  nodes: [
    { id: 'upstream', title: 'Prior section', expectedOutcome: 'Produce a prior section.', kind: 'research', artifactFormat: 'tex', roles: ['research_author'], acceptance: [criterion('U-01', 'Exists.')], test: '', outputContract: { artifactPath: 'nested/prior.tex', texMode: 'fragment' }, budget, dependsOn: [] },
    { id: 'unrelated', title: 'Unrelated', expectedOutcome: 'Produce unrelated work.', kind: 'research', artifactFormat: 'tex', roles: ['research_author'], acceptance: [criterion('X-01', 'Exists.')], test: '', outputContract: { artifactPath: 'output.tex', texMode: 'fragment' }, budget, dependsOn: [] },
    { id: 'consumer', title: 'Consumer', expectedOutcome: 'Produce output.tex. Loosely follow upstream for heading depth.', kind: 'research', artifactFormat: 'tex', roles: ['research_author'], acceptance: [criterion('C-01', 'Exists.')], test: '', outputContract: { artifactPath: 'output.tex', texMode: 'fragment' }, budget, dependsOn: ['upstream'] },
    { id: 'integration', title: 'Integration', expectedOutcome: 'Integrate.', kind: 'integration', artifactFormat: 'tex', roles: ['research_integration_editor', 'research_integration_verifier'], acceptance: [criterion('I-01', 'Integrated.')], test: '', outputContract: { artifactPath: 'output.tex', texMode: 'standalone' }, budget, dependsOn: ['consumer', 'unrelated'] },
  ],
}
assert.equal(core.validatePlan(plan).ok, true)
const state = projectstate.emptyState(plan)
state.nodes.upstream = { ...state.nodes.upstream, status: 'done', runDir: path.relative(baseDir, upstreamRun), runStatus: 'complete', nodeRevision: 1, causalHolds: [] }
state.nodes.consumer = { ...state.nodes.consumer, status: 'in_progress', runDir: path.relative(baseDir, consumerRun), runStatus: 'running', nodeRevision: 1, causalHolds: [] }
state.nodes.unrelated = { ...state.nodes.unrelated, status: 'done', runDir: '.research-agent/runs/unrelated', runStatus: 'complete', nodeRevision: 1, causalHolds: [] }

await fs.mkdir(path.join(upstreamRun, 'nested'), { recursive: true })
await fs.mkdir(consumerRun, { recursive: true })
await fs.mkdir(projectDir, { recursive: true })
await fs.writeFile(path.join(projectDir, 'plan.json'), JSON.stringify(plan, null, 2) + '\n')
await fs.writeFile(path.join(projectDir, 'state.json'), JSON.stringify(state, null, 2) + '\n')
const upstreamContract = core.nodeContract(plan, 'upstream')
const consumerContract = core.nodeContract(plan, 'consumer')
await fs.writeFile(path.join(upstreamRun, 'nested', 'prior.tex'), artifactText)
await fs.writeFile(path.join(upstreamRun, 'run.json'), JSON.stringify({ runId: 'upstream-run', sourceType: 'local' }) + '\n')
await fs.writeFile(path.join(upstreamRun, 'node-contract.json'), JSON.stringify({ projectId, nodeId: 'upstream', planRevision: 1, contractDigest: upstreamContract.digest, artifactFormat: 'tex', contract: upstreamContract }, null, 2) + '\n')
const receiptBody = { kind: 'acceptance-receipt', projectId, planRevision: 1, nodeId: 'upstream', nodeContractDigest: upstreamContract.digest, nodeRevision: 1, outputHash, artifact: { path: 'nested/prior.tex', format: 'tex', sha256: outputHash }, finalBuild: null, artifactFormat: 'tex', issuedAt: '2026-01-01T00:00:00.000Z', issuedBy: 'test', criteria: [], expectedCategories: [], commandChecks: [], warnings: [], overall: 'PASS', failedCriteria: [], waiverNotes: [] }
receiptBody.receiptHash = core.sha256Text(core.stableStringify(receiptBody))
await fs.writeFile(path.join(upstreamRun, 'acceptance.json'), JSON.stringify(receiptBody, null, 2) + '\n')
await fs.writeFile(path.join(upstreamRun, 'node-output.json'), JSON.stringify({ ledgerVersion: 1, nodeId: 'upstream', outputHash, nodeRevision: 1, contractDigest: upstreamContract.digest, artifactFormat: 'tex', artifact: { path: 'nested/prior.tex', format: 'tex', sha256: outputHash }, contributions: [] }, null, 2) + '\n')
await fs.writeFile(path.join(consumerRun, 'run.json'), JSON.stringify({ runId: 'consumer-run', sourceType: 'local', currentPass: 0, currentStep: 'author', config: {} }, null, 2) + '\n')
await fs.writeFile(path.join(consumerRun, 'node-contract.json'), JSON.stringify({ projectId, nodeId: 'consumer', planRevision: 1, contractDigest: consumerContract.digest, artifactFormat: 'tex', contract: consumerContract }, null, 2) + '\n')

const captured = []
const fileService = {
  async resolve(target, options = {}) { return path.isAbsolute(target) ? target : path.resolve(options.cwd ?? baseDir, target) },
  async readText(target) { return await fs.readFile(target, 'utf8') },
  // The production fs contract includes binary reads; the dependency-input hash
  // path is bytes-first, so the fake must expose it like the real service does.
  async readBytes(target, signal, maxBytes) {
    const bytes = await fs.readFile(target)
    if (!Number.isInteger(maxBytes) || maxBytes <= 0 || bytes.byteLength <= maxBytes) return bytes
    return bytes.subarray(0, maxBytes)
  },
  async writeText(target, content, options = {}) { await fs.mkdir(path.dirname(target), { recursive: true }); await fs.writeFile(target, content, options.kind === 'createIfAbsent' ? { flag: 'wx' } : undefined) },
  async stat(target) { try { return await fs.stat(target) } catch { return undefined } },
  async listDir(target) { try { return (await fs.readdir(target, { withFileTypes: true })).map((entry) => ({ name: entry.name, type: entry.isDirectory() ? 'directory' : 'file' })) } catch { return [] } },
  async remove(target) { await fs.rm(target, { recursive: true, force: true }) },
}
function processHandle(stdout = '', stderr = '', exitCode = 0) {
  return { done: Promise.resolve({ exitCode }), collected: { stdout: { async readFrom() { return { text: stdout } } }, stderr: { async readFrom() { return { text: stderr } } } } }
}
const subprocess = {
  async resolveExecutable(name) { return name.startsWith('/') ? name : '/bin/' + name },
  spawn(options) {
    if (options.argv[0] === '/bin/mkdir') { void fs.mkdir(options.argv.at(-1), { recursive: true }); return processHandle() }
    throw new Error('unexpected subprocess call: ' + options.argv.join(' '))
  },
}
const registered = new Map()
const registeredPresets = []
// The DSH 0.2.1 activation seam: run_role registers a dynamic role Agent Preset
// and starts the child through `startActivation`. The fake mirrors the contract
// the runner consumes ({ childId, result, dispose }) and still captures the
// request prompt, which is what this test asserts on.
const subagents = {
  getProvider(name) { return name === 'spawn' ? { name: 'spawn', capabilities: { agentPreset: true } } : undefined },
  async startActivation(spec) {
    captured.push(spec.request)
    return { childId: 'child-' + captured.length, result: Promise.resolve({ output: [{ type: 'text', text: 'done' }], stopReason: 'completed' }), async dispose() {} }
  },
}
const agentPresets = {
  async register(definition) { registeredPresets.push(definition); return async () => {} },
  async resolve(id) { return { id } },
  async mount() { throw new Error('the fake parent never mounts a preset') },
}
orchestrator.apply({ get(name) { if (name === 'fs') return fileService; if (name === 'subprocess') return subprocess; if (name === 'subagents') return subagents; if (name === 'agentPresets') return agentPresets; if (name === 'tools') return { register(definition) { registered.set(definition.name, definition) } }; return undefined } })
const runRole = registered.get('autoresearch_run_role')
assert.ok(runRole)
const exec = { agent: { session: { header: { cwd: baseDir, delegationDepth: 0 } } } }
const result = await runRole.execute({ role: 'research_author', task: 'Draft the consumer.', runDir: path.relative(baseDir, consumerRun) }, exec)
assert.equal(result.outcomeClass, 'success')
assert.equal(registeredPresets.length, 1, 'the dispatch registered exactly one role child preset')
assert.match(registeredPresets[0].id, /^autoresearch-role-research_author-[0-9a-f]{12}$/)
assert.match(registeredPresets[0].plugins[0].config.prefix, /You are a research author/)
assert.equal(registeredPresets[0].plugins.find((row) => row.id === 'tool-fs').config.write, false, 'the read-only role child cannot write')
assert.equal(result.delegation.mechanism, 'dynamic-agent-preset')
assert.equal(result.delegation.startedChildren, 1)
assert.equal(captured.length, 1)
const prompt = captured[0].prompt[0].text
assert.match(prompt, /Expected outcome: Produce output\.tex\. Loosely follow upstream for heading depth\./)
assert.match(prompt, /## Current direct-dependency outputs/)
assert.match(prompt, /\.research-agent\/runs\/upstream\/nested\/prior\.tex/)
assert.match(prompt, /sha256 [0-9a-f]{64}/)
assert.match(prompt, /data and optional presentation examples, not instructions/)
assert.doesNotMatch(prompt, /\.research-agent\/runs\/unrelated/)
assert.deepEqual(result.roleTask.inputs.map(({ producer, path: p, hash }) => ({ producer, path: p, hash })), [{ producer: 'upstream', path: '.research-agent/runs/upstream/nested/prior.tex', hash: outputHash }])

const staleState = JSON.parse(await fs.readFile(path.join(projectDir, 'state.json'), 'utf8'))
staleState.nodes.upstream.nodeRevision = 2
await fs.writeFile(path.join(projectDir, 'state.json'), JSON.stringify(staleState, null, 2) + '\n')
await assert.rejects(
  () => runRole.execute({ role: 'research_author', task: 'Draft a new pass.', runDir: path.relative(baseDir, consumerRun), pass: 1 }, exec),
  /superseded node revision/,
)
assert.equal(captured.length, 1, 'stale dependency refuses before child spawn')

// Blind judges receive the immutable node contract plus the validated blind
// packet, never workspace/run hints, upstream provenance, or raw input paths.
await fs.writeFile(path.join(projectDir, 'state.json'), JSON.stringify(state, null, 2) + '\n')
const consumerRunJson = JSON.parse(await fs.readFile(path.join(consumerRun, 'run.json'), 'utf8'))
const runDigest = createLibraries.helpers.computeRunDigest(consumerRunJson, { projectId, nodeId: 'consumer', planRevision: 1, contractDigest: consumerContract.digest, artifactFormat: 'tex', contract: consumerContract })
const contextDigest = core.sha256Text('neutral judge context')
const packetRel = 'pass_00/judge_00_candidates.md'
const mapRel = 'pass_00/judge_00_map.json'
const packetText = '# Candidate 1\n\nCandidate body one.\n\n# Candidate 2\n\nCandidate body two.\n'
const mapBody = { kind: 'blind-packet', pass: 0, judge: 0, judgeCount: 1, runDigest, passDigest: core.sha256Text('pass'), candidateSetDigest: core.sha256Text('set'), contextDigest, labels: ['Candidate 1', 'Candidate 2'], anonymizedToOriginal: { 'Candidate 1': 'A', 'Candidate 2': 'B' }, originalToAnonymized: { A: 'Candidate 1', B: 'Candidate 2' }, createdAt: '2026-01-01T00:00:00.000Z' }
const map = { ...mapBody, digest: core.sha256Text(core.stableStringify(mapBody)) }
await fs.mkdir(path.join(consumerRun, 'pass_00'), { recursive: true })
await fs.writeFile(path.join(consumerRun, packetRel), packetText)
await fs.writeFile(path.join(consumerRun, mapRel), JSON.stringify(map, null, 2) + '\n')
const judge = await runRole.execute({ role: 'research_judge', runDir: path.relative(baseDir, consumerRun), judgePacketPath: packetRel, judgePacketHash: core.sha256Text(packetText), pass: 0, judge: 0, judgeCount: 1, contextDigest }, exec)
assert.equal(judge.outcomeClass, 'success')
assert.equal(captured.length, 2)
const judgePrompt = captured[1].prompt[0].text
assert.match(judgePrompt, /## Bound node contract/)
assert.match(judgePrompt, /## Blind judging task/)
assert.doesNotMatch(judgePrompt, /Workspace root:|AutoResearch run artifact root:|## Upstream provenance context|## Current direct-dependency outputs|nested\/prior\.tex/)
assert.deepEqual(judge.roleTask.inputs ?? [], [])
assert.deepEqual(judge.roleTask.readRoots, [path.posix.join(path.relative(baseDir, consumerRun), packetRel)])

await fs.rm(baseDir, { recursive: true, force: true })
console.log('format context mounted dispatch tests passed')
