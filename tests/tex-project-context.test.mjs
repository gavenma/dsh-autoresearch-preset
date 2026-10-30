// Project-context file management + early LaTeX compilation regressions.
//
// The defect class this pins (the "every node has its own file tree" pain):
// every TeX compile used to resolve relative paths against the node's private
// run directory, so nodes had to mirror the project's LaTeX tree (assets,
// fragments, bibliography) into their run dir and the final assembly had to
// mirror it again. This suite drives the ONE project-context model:
//   - references resolve from the run dir -> sibling node run dirs -> workspace
//     root, with differing copies reported as conflicts (never silently picked);
//   - validation compiles in an owned scratch overlay and never mirrors anything
//     into the run directory (no preview.tex/preview.pdf spoor);
//   - content nodes are validated structurally (no per-node compile), style is
//     proven up front by the style probe, and the assembled master compiles
//     once at the end;
//   - TeX projects expose as many master .tex deliverables as needed, each
//     exposed exactly once (duplicate paths and diagnostic collisions fail);
//   - project_status exposes a single tracked inventory of the document files.
// Runs against the built generation, with the real TeX toolchain on this host.
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn as nodeSpawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { pathToFileURL, fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(await fs.readFile(path.join(root, 'tools', 'build-manifest.json'), 'utf8'))
const core = await import(pathToFileURL(path.join(root, manifest.entries.core)).href)
const { default: orchestrator, createLibraries: lib } = await import(pathToFileURL(path.join(root, manifest.entries.orchestrator)).href)
const helpers = lib.helpers
const { plan: fixturePlan, node: fixtureNode, criterion } = await import(pathToFileURL(path.join(root, 'tests', 'helpers', 'canonical-fixtures.mjs')).href)

const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
const TEMPLATE = '\\documentclass{article}\n\\usepackage{graphicx}\n\\begin{document}\nTEMPLATE PLACEHOLDER\n\\end{document}\n'

let baseDir
const subprocessCalls = []
function makeRealSubprocess() {
  const find = (name) => {
    if (name.includes('/')) {
      try { fsSyncAccess(name); return name } catch { return null }
    }
    for (const dir of String(process.env.PATH ?? '').split(':')) {
      if (!dir) continue
      const candidate = path.join(dir, name)
      try { fsSyncAccess(candidate); return candidate } catch {}
    }
    return null
  }
  return {
    async resolveExecutable(name) {
      const found = find(name)
      if (!found) throw new Error('Executable not resolvable: ' + name)
      return found
    },
    spawn({ argv, cwd }) {
      subprocessCalls.push(argv.join(' '))
      const child = nodeSpawn(argv[0], argv.slice(1), { cwd: cwd ?? baseDir })
      const out = []
      const err = []
      child.stdout.on('data', (data) => out.push(data))
      child.stderr.on('data', (data) => err.push(data))
      const done = new Promise((resolve) => {
        child.on('close', (code) => resolve({ exitCode: code ?? 1 }))
        child.on('error', () => resolve({ exitCode: 127 }))
      })
      return {
        done,
        collected: {
          stdout: { readFrom: async () => ({ text: Buffer.concat(out).toString('utf8'), truncated: false }) },
          stderr: { readFrom: async () => ({ text: Buffer.concat(err).toString('utf8'), truncated: false }) },
        },
      }
    },
  }
}
function fsSyncAccess(file) {
  const fsSync = requireLike()
  fsSync.accessSync(file, fsSync.constants.X_OK)
}
function requireLike() {
  // eslint-disable-next-line no-undef
  return process.getBuiltinModule('node:fs')
}

function makeFops(dir) {
  const resolve = (p, options = {}) => (path.isAbsolute(String(p)) ? path.normalize(String(p)) : path.resolve(options.cwd ?? dir, String(p)))
  return {
    async resolve(p, options = {}) { return resolve(p, options) },
    async exists(p) { try { return (await fs.stat(resolve(p))) !== undefined } catch { return false } },
    async readText(p) { return await fs.readFile(resolve(p), 'utf8') },
    async writeText(p, content) { await fs.mkdir(path.dirname(resolve(p)), { recursive: true }); await fs.writeFile(resolve(p), content) },
    async writeJson(p, value) { await this.writeText(p, JSON.stringify(value, null, 2) + '\n') },
    async readJson(p) { try { return JSON.parse(await this.readText(p)) } catch { return undefined } },
    async readBytes(p) { return new Uint8Array(await fs.readFile(resolve(p))) },
    async stat(p) { try { return await fs.stat(resolve(p)) } catch { return undefined } },
    async lstat(p) {
      try {
        const info = await fs.lstat(resolve(p))
        return { type: info.isSymbolicLink() ? 'symlink' : (info.isDirectory() ? 'directory' : 'file') }
      } catch { return undefined }
    },
    async listDir(p) {
      try {
        return (await fs.readdir(resolve(p), { withFileTypes: true }))
          .map((entry) => ({ name: entry.name, dir: entry.isDirectory() }))
          .sort((left, right) => (left.name < right.name ? -1 : 1))
      } catch { return [] }
    },
    async ensureDir(p) { await fs.mkdir(resolve(p), { recursive: true }) },
    async removeTree(p) { await fs.rm(resolve(p), { recursive: true, force: true }) },
    async copy(source, destination) { await fs.mkdir(path.dirname(resolve(destination)), { recursive: true }); await fs.copyFile(resolve(source), resolve(destination)) },
    async remove(p) { await fs.rm(resolve(p), { force: true }) },
  }
}

async function write(rel, content) {
  const abs = path.join(baseDir, rel)
  await fs.mkdir(path.dirname(abs), { recursive: true })
  await fs.writeFile(abs, content)
  return abs
}

async function walk(dir) {
  let entries = []
  try { entries = await fs.readdir(dir, { withFileTypes: true }) } catch { return [] }
  const out = []
  for (const entry of entries) {
    const abs = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...await walk(abs))
    else out.push(path.relative(dir, abs).split(path.sep).join('/'))
  }
  return out
}

const contractFor = (overrides = {}) => ({
  kind: 'research',
  artifactFormat: 'tex',
  outputContract: { artifactPath: 'output.tex', texMode: 'fragment' },
  verification: { templatePath: 'template.tex' },
  ...overrides,
})

// ── 1. Content-node validation resolves the PROJECT tree (no mirroring) ─────
{
  baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'autoresearch-tex-context-'))
  const runDir = path.join(baseDir, '.research-agent', 'runs', 'T1')
  const fops = makeFops(baseDir)
  const subprocess = makeRealSubprocess()
  await write('template.tex', TEMPLATE)
  await write('figures/fig.png', PNG_1X1)
  await write('shared.tex', 'Shared project section text.\n')
  await write(path.join('.research-agent', 'runs', 'T1', 'output.tex'), '\\input{shared}\n\\includegraphics{figures/fig}\n')
  const record = await helpers.validateNodeTex(fops, subprocess, baseDir, runDir, contractFor(), { compile: true })
  assert.equal(record.clean, true, 'project-context build must succeed: ' + JSON.stringify(record.errors ?? record.firstError))
  assert.equal(record.buildRoot, 'project-overlay')
  const staged = record.projectContext.staged.map((entry) => entry.path).sort()
  assert.deepEqual(staged, ['figures/fig.png', 'shared.tex'], 'workspace files are resolved from the project view: ' + JSON.stringify(staged))
  assert.equal(record.overlayCleaned, true, 'the compile overlay is removed')
  assert.deepEqual((await walk(runDir)).sort(), ['output.tex'], 'the run dir is evidence only: no mirrored tree, no preview.tex/pdf')
  await fs.rm(baseDir, { recursive: true, force: true })
}

// ── 2. A sibling node run dir is part of the same project view ─────────────
{
  baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'autoresearch-tex-sibling-'))
  const runDir = path.join(baseDir, '.research-agent', 'runs', 'T2-A')
  const sibling = path.join(baseDir, '.research-agent', 'runs', 'T2-B')
  const fops = makeFops(baseDir)
  const subprocess = makeRealSubprocess()
  await write('template.tex', TEMPLATE)
  await write(path.join('.research-agent', 'runs', 'T2-B', 'part.tex'), 'Sibling fragment text.\n')
  await write(path.join('.research-agent', 'runs', 'T2-A', 'output.tex'), '\\input{part}\n')
  const withoutSibling = await helpers.validateNodeTex(fops, subprocess, baseDir, runDir, contractFor(), { compile: false })
  assert.ok((withoutSibling.errors ?? []).length > 0, 'without the sibling root the reference is reported missing')
  const withSibling = await helpers.validateNodeTex(fops, subprocess, baseDir, runDir, contractFor(), { compile: true, sourceRoots: [sibling] })
  assert.equal(withSibling.clean, true, 'the sibling node run dir resolves the fragment: ' + JSON.stringify(withSibling.errors ?? withSibling.firstError))
  await fs.rm(baseDir, { recursive: true, force: true })
}

// ── 3. Content nodes never compile; missing references still fail early ────
{
  baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'autoresearch-tex-static-'))
  const runDir = path.join(baseDir, '.research-agent', 'runs', 'T3')
  const fops = makeFops(baseDir)
  const subprocess = makeRealSubprocess()
  await write('template.tex', TEMPLATE)
  await write(path.join('.research-agent', 'runs', 'T3', 'output.tex'), 'Body with \\input{nowhere}.\n')
  subprocessCalls.length = 0
  const missing = await helpers.validateNodeTex(fops, subprocess, baseDir, runDir, contractFor(), { compile: false })
  assert.equal(missing.staticOnly, true)
  assert.equal(missing.compiled, false, 'a content node is not compiled')
  assert.equal(subprocessCalls.length, 0, 'no compiler is invoked for a content node')
  assert.match((missing.errors ?? []).join(' '), /missing local input "nowhere"/)
  assert.ok(recordHasFix(missing), 'the missing input names the remedy')
  await fs.rm(baseDir, { recursive: true, force: true })
}
function recordHasFix(record) {
  return (record.errors ?? []).some((entry) => String(entry).includes('no per-node copy is needed'))
}

// ── 4. Same relative path with different content is a named conflict ───────
{
  baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'autoresearch-tex-conflict-'))
  const runDir = path.join(baseDir, '.research-agent', 'runs', 'T4')
  const fops = makeFops(baseDir)
  const subprocess = makeRealSubprocess()
  await write('template.tex', TEMPLATE)
  await write('shared.tex', 'WORKSPACE VERSION\n')
  await write(path.join('.research-agent', 'runs', 'T4', 'shared.tex'), 'RUN-DIR VERSION\n')
  await write(path.join('.research-agent', 'runs', 'T4', 'output.tex'), '\\input{shared}\n')
  const record = await helpers.validateNodeTex(fops, subprocess, baseDir, runDir, contractFor(), { compile: false })
  const message = (record.errors ?? []).join(' ')
  assert.match(message, /conflicting local input "shared\.tex"/, 'the conflict is named: ' + message)
  assert.match(message, /runs[\\/]T4[\\/]shared\.tex/, 'the run-dir copy is named: ' + message)
  assert.ok(message.includes('shared.tex') && message.split('shared.tex').length >= 3, 'both copies are named: ' + message)
  await fs.rm(baseDir, { recursive: true, force: true })
}

// ── 5. Early style probe: good style passes, broken style blocks the start ─
{
  baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'autoresearch-tex-style-'))
  const fops = makeFops(baseDir)
  const subprocess = makeRealSubprocess()
  await write('template.tex', TEMPLATE)
  const good = await helpers.texStyleProbe(fops, subprocess, baseDir, { templatePaths: ['template.tex'], artifactRoot: '.research-agent' })
  assert.equal(good.ok, true, 'a compiling template passes: ' + JSON.stringify(good.findings))
  assert.ok(good.probes.some((probe) => probe.compiled === true))
  const broken = await helpers.texStyleProbe(fops, subprocess, baseDir, { templatePaths: ['missing-template.tex'], artifactRoot: '.research-agent' })
  assert.equal(broken.ok, false, 'a missing/broken style blocks the project start')
  assert.ok(broken.findings.some((finding) => finding.severity === 'blocker' && /ask the user/i.test(finding.remediation)), 'the blocker tells the coordinator to ask the user: ' + JSON.stringify(broken.findings))
  assert.match(broken.instruction, /ask_user_question/)
  await fs.rm(baseDir, { recursive: true, force: true })
}

// ── 6. Unlimited masters, but every exposed file appears exactly once ─────
{
  const projectContract = (deliverables, diagnosticMappings = []) => ({
    goal: 'Central document set.',
    deliverables,
    acceptance: [criterion('PROJECT-01', 'Done.')],
    test: '',
    wordBudget: null,
    rebuildable: false,
    diagnosticMappings,
  })
  const section = fixtureNode({ id: 'section', kind: 'research', roles: ['research_author'], outputContract: { artifactPath: 'output.tex', texMode: 'fragment' } })
  const many = fixturePlan({
    projectId: 'many-masters',
    projectContract: projectContract(['main.tex', 'appendix.tex', 'supplement.tex', 'notes.tex', 'poster.tex', 'slides.tex', 'references.bib', 'final.pdf']),
    nodes: [section],
  })
  assert.equal(core.validatePlan(many).ok, true, 'deliverables are unlimited: ' + core.validatePlan(many).errors.join('; '))
  const duplicate = fixturePlan({ projectId: 'dup-master', projectContract: projectContract(['main.tex', 'main: main.tex']), nodes: [section] })
  const dupValidation = core.validatePlan(duplicate)
  assert.equal(dupValidation.ok, false, 'the same file cannot be exposed twice under different labels')
  assert.ok(dupValidation.errors.some((entry) => /duplicate path "main\.tex"/.test(entry)), dupValidation.errors.join('; '))
  const collision = fixturePlan({
    projectId: 'collision',
    projectContract: projectContract(['audit/report.tex'], [{ sourcePath: 'build-report.txt', destinationPath: 'audit/report.tex' }]),
    nodes: [section],
  })
  assert.equal(core.validatePlan(collision).ok, false, 'a diagnostic destination may not duplicate an exposed deliverable')
  assert.ok(core.validatePlan(collision).errors.some((entry) => /already exposed once/.test(entry)), core.validatePlan(collision).errors.join('; '))
  const mappingDup = fixturePlan({
    projectId: 'mapping-dup',
    projectContract: projectContract(['main.tex'], [
      { sourcePath: 'build-a.txt', destinationPath: 'audit/build.txt' },
      { sourcePath: 'build-b.txt', destinationPath: 'audit/build.txt' },
    ]),
    nodes: [section],
  })
  assert.equal(core.validatePlan(mappingDup).ok, false, 'two diagnostic mappings cannot publish to the same path')
  assert.ok(core.validatePlan(mappingDup).errors.some((entry) => /already exposed once/.test(entry)), core.validatePlan(mappingDup).errors.join('; '))
}

// ── 7. project_status exposes ONE tracked inventory (file appears once) ────
{
  baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'autoresearch-tex-sources-'))
  const section = fixtureNode({ id: 'section', kind: 'research', roles: ['research_author'], outputContract: { artifactPath: 'output.tex', texMode: 'fragment' }, verification: { texMode: 'fragment', templatePath: 'template.tex' } })
  const integration = fixtureNode({ id: 'integration', kind: 'integration', roles: ['research_integration_editor'], outputContract: { artifactPath: 'final.tex', texMode: 'standalone' }, dependsOn: ['section', 'extra'] })
  const extra = fixtureNode({ id: 'extra', kind: 'research', roles: ['research_author'], outputContract: { artifactPath: 'final.tex', texMode: 'standalone' }, dependsOn: ['section'] })
  await fs.writeFile(path.join(baseDir, 'template.tex'), '\\documentclass{article}\n\\begin{document}\nT\n\\end{document}\n')
  const plan = fixturePlan({
    projectId: 'sources-proj',
    projectContract: { goal: 'Track.', deliverables: ['final.tex', 'final.pdf'], acceptance: [criterion('PROJECT-01', 'Done.')], test: '', wordBudget: null, rebuildable: false, diagnosticMappings: [] },
    nodes: [section, integration, extra],
  })
  await fs.mkdir(path.join(baseDir, '.research-agent', 'runs', 'SEC'), { recursive: true })
  await fs.mkdir(path.join(baseDir, '.research-agent', 'runs', 'INT'), { recursive: true })
  await fs.writeFile(path.join(baseDir, '.research-agent', 'runs', 'SEC', 'output.tex'), 'Section body.\n')
  await fs.writeFile(path.join(baseDir, '.research-agent', 'runs', 'INT', 'final.tex'), 'Master body.\n')
  // integration and extra share the run dir/artifact, so both produce the SAME
  // duplicate reference: the inventory must record it once, not twice.
  const state = { nodes: { section: { runDir: '.research-agent/runs/SEC' }, integration: { runDir: '.research-agent/runs/INT' }, extra: { runDir: '.research-agent/runs/INT' } } }
  const view = await helpers.projectSourcesView(makeFops(baseDir), baseDir, plan, state, '.research-agent')
  const master = view.masterFiles.find((entry) => entry.path === 'final.tex')
  assert.equal(master.kind, 'master')
  assert.equal(master.found, true)
  assert.equal(master.source, '.research-agent/runs/INT/final.tex', 'the inventory names the file finalize would expose (integration run dir first)')
  assert.equal(view.conflicts.length, 0, 'one copy of each exposed file: no conflicts')
  const sectionRow = view.sections.find((entry) => entry.nodeId === 'section')
  assert.equal(sectionRow.found, true, 'the accepted section is tracked with its path/hash')
  assert.match(sectionRow.hash, /^[0-9a-f]{64}$/)
  assert.equal(view.sections.some((entry) => entry.nodeId === 'integration'), false, 'the integration master is tracked once as a deliverable, not again as a section')
  assert.equal(view.deduplicated.length, 1, 'identical duplicate references collapse to one deduplicated record')
  assert.equal(new Set(view.deduplicated.map((entry) => entry.path + '\u0000' + entry.trackedAs)).size, view.deduplicated.length, 'the deduplicated list itself is unique')
  assert.match(view.deduplicated[0].trackedAs, /runs\/INT\/final\.tex$/s)
  assert.equal(view.counts.sections, 1)
  assert.equal(view.templates.length, 1)
  assert.equal(view.templates[0].found, true, 'the declared template is tracked')
  assert.match(view.templates[0].hash, /^[0-9a-f]{64}$/, 'the declared template is tracked with its hash')
  assert.equal(view.counts.templates, 1)
  assert.equal(view.counts.deduplicated, 1)
  assert.equal(view.counts.tracked, view.masterFiles.length + view.templates.length + view.sections.length)
  const physicalSources = [...view.masterFiles, ...view.templates, ...view.sections].filter((entry) => entry.found).map((entry) => entry.source)
  assert.equal(new Set(physicalSources).size, physicalSources.length, 'no physical file is listed twice in the inventory')
  await fs.rm(baseDir, { recursive: true, force: true })
}
// ── 8. Inventory priority follows PLAN order, not journal insertion order ──
{
  baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'autoresearch-tex-order-'))
  const alpha = fixtureNode({ id: 'alpha', kind: 'research', roles: ['research_author'], outputContract: { artifactPath: 'shared.tex', texMode: 'fragment' } })
  const beta = fixtureNode({ id: 'beta', kind: 'research', roles: ['research_author'], outputContract: { artifactPath: 'shared.tex', texMode: 'fragment' } })
  const plan = fixturePlan({
    projectId: 'order-proj',
    projectContract: { goal: 'Order.', deliverables: ['shared.tex'], acceptance: [criterion('PROJECT-01', 'Done.')], test: '', wordBudget: null, rebuildable: false, diagnosticMappings: [] },
    nodes: [alpha, beta],
  })
  await fs.mkdir(path.join(baseDir, '.research-agent', 'runs', 'A'), { recursive: true })
  await fs.mkdir(path.join(baseDir, '.research-agent', 'runs', 'B'), { recursive: true })
  await fs.writeFile(path.join(baseDir, '.research-agent', 'runs', 'A', 'shared.tex'), 'A version.\n')
  await fs.writeFile(path.join(baseDir, '.research-agent', 'runs', 'B', 'shared.tex'), 'B version.\n')
  // Journal insertion order is the REVERSE of plan order (a replayed journal may
  // do this). The inventory must still PREFER the plan-order file, and because
  // the two copies differ it must report the conflict that finalize would refuse.
  const state = { nodes: { beta: { runDir: '.research-agent/runs/B' }, alpha: { runDir: '.research-agent/runs/A' } } }
  const view = await helpers.projectSourcesView(makeFops(baseDir), baseDir, plan, state, '.research-agent')
  const master = view.masterFiles.find((entry) => entry.path === 'shared.tex')
  assert.equal(master.found, true)
  assert.equal(master.source, '.research-agent/runs/A/shared.tex', 'plan order decides the preferred file, not journal insertion order')
  assert.equal(master.copies.length, 2, 'the inventory reports both copies')
  assert.equal(view.conflicts.length, 1, 'differing copies are a named conflict')
  assert.equal(view.conflicts[0].path, 'shared.tex')
  assert.ok(view.conflicts[0].sources.includes('.research-agent/runs/A/shared.tex') && view.conflicts[0].sources.includes('.research-agent/runs/B/shared.tex'), 'both conflicting copies are named: ' + JSON.stringify(view.conflicts[0].sources))
  assert.equal(view.counts.conflicts, 1)
  const betaSection = view.sections.find((entry) => entry.nodeId === 'beta')
  assert.equal(betaSection.source, '.research-agent/runs/B/shared.tex', 'a node section is resolved against its own run directory')
  await fs.rm(baseDir, { recursive: true, force: true })
}

// ── 9. Sections resolve in their OWN run dir; journal-only nodes are skipped ─
{
  baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'autoresearch-tex-shadow-'))
  const alpha = fixtureNode({ id: 'alpha', kind: 'research', roles: ['research_author'], outputContract: { artifactPath: 'main.tex', texMode: 'fragment' } })
  const plan = fixturePlan({
    projectId: 'shadow-proj',
    projectContract: { goal: 'Shadow.', deliverables: ['obsolete-only.tex'], acceptance: [criterion('PROJECT-01', 'Done.')], test: '', wordBudget: null, rebuildable: false, diagnosticMappings: [] },
    nodes: [alpha],
  })
  await fs.mkdir(path.join(baseDir, '.research-agent', 'runs', 'A'), { recursive: true })
  await fs.mkdir(path.join(baseDir, '.research-agent', 'runs', 'O'), { recursive: true })
  await fs.mkdir(path.join(baseDir, '.research-agent', 'runs', 'I', 'runs', 'A'), { recursive: true })
  await fs.writeFile(path.join(baseDir, '.research-agent', 'runs', 'O', 'obsolete-only.tex'), 'only visible through an obsolete journal node.\n')
  await fs.writeFile(path.join(baseDir, '.research-agent', 'runs', 'A', 'main.tex'), 'alpha real section.\n')
  // A nested shadow with the SAME relative suffix: it must never hijack the hash.
  await fs.writeFile(path.join(baseDir, '.research-agent', 'runs', 'I', 'runs', 'A', 'main.tex'), 'nested shadow.\n')
  const state = {
    nodes: {
      alpha: { runDir: '.research-agent/runs/A' },
      integration: { runDir: '.research-agent/runs/I' },
      obsolete: { runDir: '.research-agent/runs/O' },
    },
  }
  const view = await helpers.projectSourcesView(makeFops(baseDir), baseDir, plan, state, '.research-agent')
  const alphaSection = view.sections.find((entry) => entry.nodeId === 'alpha')
  assert.equal(alphaSection.found, true)
  assert.equal(alphaSection.source, '.research-agent/runs/A/main.tex', 'the section is read from its owning run directory, not a nested shadow')
  assert.equal(alphaSection.hash, createHash('sha256').update(await fs.readFile(path.join(baseDir, '.research-agent/runs/A/main.tex'))).digest('hex'), 'the hash is the real section bytes, not the nested shadow')
  const obsoleteDeliverable = view.masterFiles.find((entry) => entry.path === 'obsolete-only.tex')
  assert.equal(obsoleteDeliverable.found, false, 'a file reachable only through an obsolete journal node is not exposed')
  assert.equal(view.sections.some((entry) => entry.nodeId === 'obsolete'), false, 'journal-only nodes are not part of the current plan inventory')
  assert.equal(view.counts.nodes, plan.nodes.length)
  await fs.rm(baseDir, { recursive: true, force: true })
}

console.log('project-context file management + early style tests passed for generation ' + manifest.generation)
