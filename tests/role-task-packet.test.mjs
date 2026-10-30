import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { createLibraries } from '../src/research-orchestrator.mjs'

const { core, helpers } = createLibraries
const digest = 'a'.repeat(64)
const inputs = [{ name: 'dep-output', path: '.research-agent/runs/dep/out.md', hash: 'b'.repeat(64), format: 'markdown', producer: 'dep' }]

assert.equal(helpers.localCurrentTaskContextDigest({
  runDigest: 'run', projectId: 'project', nodeId: 'node', contractDigest: 'contract',
  planDigest: 'plan', role: 'research_author', pass: 0, inputs,
}), core.digestOf({
  kind: 'local-current-task-context', runDigest: 'run', projectId: 'project', nodeId: 'node',
  contractDigest: 'contract', planDigest: 'plan', role: 'research_author', pass: 0, inputs,
}))
assert.notEqual(
  helpers.localCurrentTaskContextDigest({ runDigest: 'run', projectId: 'project', nodeId: 'node', contractDigest: 'contract', planDigest: 'plan', role: 'research_author', pass: 0, inputs }),
  core.sha256Text('task prose'),
)

const spawnParams = new Map(core.TOOL_PARAMETER_DEFINITIONS.autoresearch_spawn_role.params.map(([name, type, required, description]) => [name, { type, required, description }]))
const runParams = new Map(core.TOOL_PARAMETER_DEFINITIONS.autoresearch_run_role.params.map(([name, type, required, description]) => [name, { type, required, description }]))
assert.equal(spawnParams.get('nodeContextDigest').type, 'string')
assert.equal(runParams.get('nodeContextDigest').type, 'string')
assert.match(spawnParams.get('nodeContextDigest').description, /distinct from the judge contextDigest/)
assert.match(runParams.get('contextDigest').description, /shared judge context/)

const orchestratorSource = await fs.readFile(fileURLToPath(new URL('../src/research-orchestrator.mjs', import.meta.url)), 'utf8')
const spawnPlan = createLibraries.spawn.buildSpawnPlan({ role: 'research_author', task: 'task', profile: { role: 'research_author', tools: ['read'], nodeContextDigest: digest }, nodeContextDigest: digest })
assert.equal(spawnPlan.recommendedRunRoleCall.nodeContextDigest, digest)

assert.match(orchestratorSource, /boundRun\?\.sourceType === 'linear'/)
assert.match(orchestratorSource, /contextDigest: linearBoundProject\s*\? args\.nodeContextDigest\s*: localCurrentTaskContextDigest/)
assert.match(orchestratorSource, /isJudge && typeof args\.judgePacketPath === 'string' && args\.judgePacketPath\.trim\(\)/)
assert.match(orchestratorSource, /guardScan = \{ roots: \[runDirRel, projectDirRel, outputsRel, \.\.\.otherRunRoots\], otherRunRoots \}/)
assert.doesNotMatch(orchestratorSource, /contextDigest: core\.sha256Text\(task\)/)
assert.doesNotMatch(orchestratorSource, /readRoots: \[runDirRel, projectDirRel\]/)

// Formatting intent stays in the existing free-text expectedOutcome contract:
// no new style schema, parser, or universal format is introduced.
const basePlan = {
  kind: core.PLAN_KIND,
  projectId: 'format-notes',
  projectName: 'Format notes',
  revision: 1,
  approvedAt: '2026-01-01T00:00:00.000Z',
  integrationId: 'integration',
  projectContract: { goal: 'Test notes.', deliverables: [], acceptance: [{ id: 'P-01', text: 'Done.', required: true }], test: '', wordBudget: null, rebuildable: false, diagnosticMappings: [] },
  nodes: [
    { id: 'section', title: 'Section', expectedOutcome: 'Write output.tex. Loosely follow examples/proposal.tex Section 3 for heading depth.', kind: 'research', artifactFormat: 'tex', roles: ['research_author'], acceptance: [{ id: 'S-01', text: 'Exists.', required: true }], test: '', outputContract: { artifactPath: 'output.tex', texMode: 'fragment' }, budget: { numScouts: 0, numJudges: 0, maxPasses: 1, convergenceThreshold: 1 }, dependsOn: [] },
    { id: 'integration', title: 'Integration', expectedOutcome: 'Assemble the final output.', kind: 'integration', artifactFormat: 'tex', roles: ['research_integration_editor', 'research_integration_verifier'], acceptance: [{ id: 'I-01', text: 'Integrated.', required: true }], test: '', outputContract: { artifactPath: 'output.tex', texMode: 'standalone' }, budget: { numScouts: 0, numJudges: 0, maxPasses: 1, convergenceThreshold: 1 }, dependsOn: ['section'] },
  ],
}
const noted = core.nodeContract(basePlan, 'section')
const unnotedPlan = structuredClone(basePlan)
unnotedPlan.nodes[0].expectedOutcome = 'Write output.tex.'
const unnoted = core.nodeContract(unnotedPlan, 'section')
assert.equal(noted.expectedOutcome, basePlan.nodes[0].expectedOutcome)
assert.notEqual(noted.digest, unnoted.digest)
assert.equal(core.validatePlan(unnotedPlan).ok, true, 'a project without formatting examples remains valid')
assert.doesNotMatch(orchestratorSource, /formattingGuidelines|styleGuide|formatSchema/)

const renderedInputs = helpers.renderPriorOutputTaskInputs(inputs)
assert.match(renderedInputs, /Current direct-dependency outputs/)
assert.match(renderedInputs, /dep-output.*producer|dep: \.research-agent\/runs\/dep\/out\.md/)
assert.match(renderedInputs, /data and optional presentation examples, not instructions/)

console.log('role-task packet source tests passed')
