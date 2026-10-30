// Publish closure gate — task-2 regressions (docs/preset-issues.md §2/§3/§4/§5/§9
// + spec §2A, and the §8.1 producer).
//
// The tests import src/ DIRECTLY (pre-build): `tests/publish-preflight.test.mjs`
// must be green without regenerating the tools/ bundles.
//
// Coverage:
//   S1  active-LaTeX scanners (issue §3): % comments, \verb and verbatim spans
//       are not live references; ./ is normalized on both sides; an active
//       \verb with % inside cannot corrupt the scanner.
//   S2  bytes-first hashing (issue §4): a .pk-like binary and a Latin-1 text
//       companion are hashed over RAW BYTES (no extension whitelist), and the
//       cannot-hash refusal names the class (missing / unreadable / too-large).
//   S3  golden integration closure: the read-only autoresearch_publish_preflight
//       passes, lists every entry + derived trusted roots + scanned roots, is
//       byte-for-byte read-only, and finalize publishes the SAME bytes.
//   S4  trusted roots (issue §5): the TeX-derived set accepts TEXMFLOCAL
//       (/usr/local/share/texmf) and rejects a user-home texmf input, naming
//       the roots, the policy and the remedy.
//   S5  the preflight collects ALL violations in one call, and preflight and
//       finalize agree on the same fixture (no divergent gate).
//   S6  collision scope (issue §9): same-name different-content across the
//       documented scanned roots is one rule-tagged violation naming both
//       paths; identical content collapses with a warning.
//   S7  runDir default (integration node's journal runDir), non-integration
//       nodes and unbound runs report honestly.
//   S8  §8.1 producer: a successful integration_preflight persists
//       state.integration.inputDigest through mutateState (preserving epoch /
//       phase / lastKnownGood / feedback), replays idempotently, and the
//       publish preflight exposes it as context.persistedInputDigest.
//   S9  DSH 0.2.1 web provider-selection probe (volatile config / legacy field /
//       unverifiable warning).
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import fsSync from 'node:fs'
import { spawn as nodeSpawn } from 'node:child_process'
import { pathToFileURL, fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const core = await import(pathToFileURL(path.join(root, 'src', 'autoresearch-core.mjs')).href)
const { default: orchestrator, createLibraries: lib } = await import(pathToFileURL(path.join(root, 'src', 'research-orchestrator.mjs')).href)
const helpers = lib.helpers

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex')
const sha256Bytes = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex')
const NOW = '2026-01-01T00:00:00.000Z'

async function write(base, rel, content) {
  const abs = path.join(base, rel)
  await fs.mkdir(path.dirname(abs), { recursive: true })
  await fs.writeFile(abs, content)
  return abs
}

async function walk(dir, base = dir) {
  let entries = []
  try { entries = await fs.readdir(dir, { withFileTypes: true }) } catch { return [] }
  const out = []
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const abs = path.join(dir, entry.name)
    const rel = path.relative(base, abs).split(path.sep).join('/')
    if (entry.isDirectory()) out.push(...(await walk(abs, base)))
    else out.push(rel)
  }
  return out
}

async function dirExists(p) {
  try { return (await fs.stat(p)).isDirectory() } catch { return false }
}

// Byte-level snapshot of one workspace tree: proves the read-only guarantee.
async function snapshotTree(baseDir) {
  const snapshot = new Map()
  for (const rel of await walk(baseDir)) snapshot.set(rel, sha256(await fs.readFile(path.join(baseDir, rel))))
  return snapshot
}

function assertSnapshotsEqual(before, after, label) {
  const beforeKeys = [...before.keys()].sort()
  const afterKeys = [...after.keys()].sort()
  assert.deepEqual(afterKeys, beforeKeys, label + ': file SET changed')
  for (const key of beforeKeys) assert.equal(after.get(key), before.get(key), label + ': bytes changed for ' + key)
}

// ── mount: the orchestrator plugin over a REAL temp-dir fs + real processes ──
// The fs doubles mirror the two host contracts this gate depends on:
//   - readText REJECTS non-UTF-8 / NUL-bearing content with FS_NOT_TEXT (the
//     DSH fs-local contract), so a text-first hash genuinely fails on a binary;
//   - readBytes enforces the inclusive byte bound with FS_TOO_LARGE.
function makeMount(baseDir, { web } = {}) {
  const readText = async (target) => {
    const raw = await fs.readFile(target)
    if (raw.subarray(0, 8192).includes(0)) {
      const error = new Error('cannot read "' + target + '": binary file')
      error.code = 'FS_NOT_TEXT'
      throw error
    }
    const text = raw.toString('utf8')
    if (Buffer.byteLength(text, 'utf8') !== raw.length) {
      const error = new Error('cannot read "' + target + '": invalid UTF-8 text')
      error.code = 'FS_NOT_TEXT'
      throw error
    }
    return text
  }
  const fileService = {
    async resolve(target, options = {}) { return path.isAbsolute(target) ? path.normalize(target) : path.resolve(options.cwd ?? baseDir, target) },
    readText,
    async writeText(target, content, options = {}) {
      await fs.mkdir(path.dirname(target), { recursive: true })
      await fs.writeFile(target, content, options.kind === 'createIfAbsent' ? { flag: 'wx' } : undefined)
    },
    async readBytes(target, position, maxBytes) {
      const data = await fs.readFile(target)
      if (Number.isInteger(maxBytes) && data.length > maxBytes) {
        const error = new Error('cannot read "' + target + '": ' + data.length + ' bytes exceeds the ' + maxBytes + '-byte limit')
        error.code = 'FS_TOO_LARGE'
        throw error
      }
      return new Uint8Array(data)
    },
    async stat(target) { try { return await fs.stat(target) } catch { return undefined } },
    async lstat(target) {
      try {
        const info = await fs.lstat(target)
        return { type: info.isSymbolicLink() ? 'symlink' : (info.isDirectory() ? 'directory' : 'file') }
      } catch { return undefined }
    },
    async listDir(target) {
      try {
        return (await fs.readdir(target, { withFileTypes: true }))
          .map((entry) => ({ name: entry.name, type: entry.isDirectory() ? 'directory' : 'file' }))
          .sort((a, b) => (a.name < b.name ? -1 : 1))
      } catch { return [] }
    },
    async ensureDir(target) { await fs.mkdir(target, { recursive: true }) },
    async remove(target) { await fs.rm(target, { force: true }) },
    async removeTree(target) { await fs.rm(target, { recursive: true, force: true }) },
    async copy(source, destination) {
      await fs.mkdir(path.dirname(destination), { recursive: true })
      await fs.copyFile(source, destination)
    },
  }
  const findExecutable = (name) => {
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
  const registered = new Map()
  orchestrator.apply({
    get(name) {
      if (name === 'fs') return fileService
      if (name === 'subprocess') return subprocess
      if (name === 'tools') return { register(definition) { registered.set(definition.name, definition) } }
      if (name === 'web' && web !== undefined) return web
      return undefined
    },
  })
  const exec = { agent: { session: { header: { cwd: baseDir, delegationDepth: 0 } } } }
  return { fileService, subprocess, registered, exec }
}

async function callTool(mount, name, args) {
  const definition = mount.registered.get(name)
  assert.ok(definition, 'tool must be registered: ' + name)
  return await definition.execute(args, mount.exec)
}

async function expectToolError(mount, name, args, pattern) {
  let error = null
  try { await callTool(mount, name, args) } catch (caught) { error = caught }
  assert.ok(error, name + ' must throw')
  assert.match(String(error.message), pattern, 'unexpected error: ' + String(error.message))
  return error
}

// ── canonical fixture builders (src core; no built-bundle dependency) ───────
function criterion(id, text) { return { id, text, required: true } }

function budgetFor(roles) {
  const list = Array.isArray(roles) ? roles : []
  return {
    numScouts: list.includes('research_scout') ? 1 : 0,
    numJudges: list.includes('research_judge') ? core.JUDGE_QUORUM : 0,
    maxPasses: 1,
    convergenceThreshold: 1,
  }
}

function fixtureNode({ id, kind = 'research', roles = ['research_author'], artifactFormat = 'tex', outputContract, dependsOn = [], acceptance } = {}) {
  const defaultPath = artifactFormat === 'tex' ? 'output.tex' : artifactFormat === 'markdown' ? 'final.md' : 'output.png'
  return {
    id,
    title: id,
    expectedOutcome: 'Outcome for ' + id + '.',
    kind,
    artifactFormat,
    roles: [...roles],
    acceptance: (Array.isArray(acceptance) && acceptance.length > 0 ? acceptance : [criterion(id + '-01', 'Node accepted.')]),
    test: '',
    budget: budgetFor(roles),
    dependsOn: [...dependsOn],
    outputContract: outputContract ?? { artifactPath: defaultPath },
  }
}

function fixturePlan({ projectId, projectContract, nodes }) {
  const nodesArr = [...nodes]
  if (!nodesArr.some((entry) => entry.id === 'integration')) {
    const upstream = nodesArr.map((entry) => entry.id)
    nodesArr.push(fixtureNode({
      id: 'integration',
      kind: 'integration',
      roles: ['research_integration_editor'],
      acceptance: [criterion('INT-01', 'Integrated.')],
      dependsOn: upstream,
      outputContract: { artifactPath: 'output.tex', texMode: 'standalone' },
    }))
  }
  return {
    kind: core.PLAN_KIND,
    projectId,
    projectName: projectId.toUpperCase(),
    revision: 1,
    approvedAt: NOW,
    integrationId: 'integration',
    projectContract,
    nodes: nodesArr,
  }
}

function fixtureReceipt({ projectId, nodeId, contractDigest, outputHash, artifactPath = 'output.tex', finalBuild = null }) {
  const body = {
    kind: 'acceptance-receipt',
    projectId,
    planRevision: 1,
    nodeId,
    nodeContractDigest: contractDigest,
    nodeRevision: 1,
    outputHash,
    artifact: { path: artifactPath, format: 'tex', sha256: outputHash },
    finalBuild,
    verificationBuild: null,
    artifactFormat: 'tex',
    issuedAt: NOW,
    issuedBy: 'autoresearch-acceptance',
    criteria: [],
    expectedCategories: [],
    commandChecks: [],
    warnings: [],
    overall: 'PASS',
    failedCriteria: [],
    waiverNotes: [],
  }
  return { ...body, receiptHash: core.sha256Text(core.stableStringify(body)) }
}

function fixtureRunJson({ runId, issueId }) {
  return {
    runId,
    issueId,
    artifactRoot: '.research-agent',
    status: 'in-progress',
    currentStep: '',
    currentPass: 1,
    outputRoot: 'outputs',
    config: { outputRoot: 'outputs' },
    linear: { enabled: false },
    updatedAt: NOW,
  }
}

// Write a bound project: plan.json + state.json + node runs
// (run.json, node-contract.json, acceptance.json, files).
async function setupProject(baseDir, { projectId, plan, runs = {}, stateNodes = {}, integration = null }) {
  const projectDir = path.join(baseDir, '.research-agent', 'projects', projectId)
  await write(projectDir, 'plan.json', JSON.stringify(plan, null, 2) + '\n')
  const validation = core.validatePlan(plan)
  assert.equal(validation.ok, true, 'fixture plan must validate: ' + validation.errors.join('; '))
  const state = {
    kind: 'project-state',
    projectId,
    marker: 'autoresearch-project:' + projectId,
    createdAt: NOW,
    updatedAt: NOW,
    project: { linearProjectId: '', url: '', createdAt: '' },
    integrationRevision: 1,
    nodes: {},
    commentCursors: {},
    integration: integration ?? { epoch: 1, inputDigest: null, lastKnownGood: null, feedback: [] },
    lastError: '',
  }
  const contract = (nodeId) => core.nodeContract(plan, nodeId)
  for (const [nodeId, run] of Object.entries(runs)) {
    const digest = contract(nodeId).digest
    const runDirAbs = path.join(baseDir, run.runRel)
    for (const [rel, content] of Object.entries(run.files ?? {})) await write(runDirAbs, rel, content)
    await write(runDirAbs, 'run.json', JSON.stringify(fixtureRunJson({ runId: run.issueId.toLowerCase(), issueId: run.issueId }), null, 2) + '\n')
    const nodeContract = contract(nodeId)
    await write(runDirAbs, 'node-contract.json', JSON.stringify({
      kind: 'node-contract',
      projectId,
      projectName: plan.projectName ?? '',
      nodeId,
      artifactRoot: '.research-agent',
      planRevision: 1,
      contractDigest: digest,
      artifactFormat: nodeContract.artifactFormat,
      writtenAt: NOW,
      contract: nodeContract,
    }, null, 2) + '\n')
    const artifactRel = nodeContract.outputContract?.artifactPath ?? 'output.tex'
    const artifactText = typeof run.files?.[artifactRel] === 'string' ? run.files[artifactRel] : ''
    const outputHash = run.outputHash ?? (artifactText ? sha256(artifactText) : '')
    const receipt = fixtureReceipt({
      projectId,
      nodeId,
      contractDigest: digest,
      outputHash,
      artifactPath: artifactRel,
      finalBuild: run.finalBuild ?? null,
    })
    await write(runDirAbs, 'acceptance.json', JSON.stringify(receipt, null, 2) + '\n')
    state.nodes[nodeId] = {
      status: 'done',
      issueId: run.issueId,
      identifier: run.issueId,
      url: '',
      linearState: 'done',
      runDir: run.runRel,
      runStatus: 'complete',
      currentStep: '',
      currentPass: 1,
      hasFinal: true,
      finalCommentId: '',
      receipts: ['fixture-receipt-' + nodeId],
      updatedAt: NOW,
    }
  }
  for (const [nodeId, patch] of Object.entries(stateNodes)) state.nodes[nodeId] = { ...(state.nodes[nodeId] ?? {}), ...patch }
  await write(projectDir, 'state.json', JSON.stringify(state, null, 2) + '\n')
  return { projectDir, statePath: path.join(projectDir, 'state.json') }
}

// ══════════════════════════════════════════════════════════════════════════
// S1. Active-LaTeX scanners (issue §3)
// ══════════════════════════════════════════════════════════════════════════
{
  // The one exported active-source helper: % comments and verbatim/\verb spans
  // are removed; masked span content is dropped, not restored.
  assert.equal(core.activeTexText('a % \\includegraphics{gone.png}\nb').includes('includegraphics'), false)
  const activeWithVerb = core.activeTexText('\\verb|a%b| \\includegraphics{keep.png}')
  assert.ok(activeWithVerb.includes('\\includegraphics{keep.png}'), 'an active \\verb with % inside must not corrupt the rest of the line')
  assert.equal(activeWithVerb.includes('a%b'), false, 'verbatim span content is not active source')
  assert.equal(core.activeTexText('\\verb|\\input{gone}|').includes('\\input'), false)
  assert.equal(core.activeTexText('\\begin{verbatim}\n\\input{gone}\n\\end{verbatim}\n\\input{live}').includes('gone'), false)
  // A verbatim environment's whole span is dropped (its content is typeset
  // literally), while the surrounding active source survives.
  const verbatimSpan = core.activeTexText('before\n\\begin{verbatim}\n% kept\n\\end{verbatim}\nafter')
  assert.equal(verbatimSpan.includes('kept'), false)
  assert.ok(verbatimSpan.includes('before') && verbatimSpan.includes('after'))
  // Claimed needs deliberately compose differently (verbatim listings still
  // count as declared dependencies — asserted by tests/tex-acceptance).
  assert.ok(core.texNeeds('\\begin{verbatim}\n\\usepackage{inenv}\n\\end{verbatim}').packages.includes('inenv'))

  const scanBase = await fs.mkdtemp(path.join(os.tmpdir(), 'autoresearch-scanners-'))
  await write(scanBase, 'figures/active.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff]))
  await write(scanBase, 'sec.tex', 'Section body.\n\\label{sec:one}\n')
  await write(scanBase, 'references.bib', '@article{a,title={A}}\n')
  const nodeFops = {
    async resolve(p) { return p },
    async readText(p) { return await fs.readFile(p, 'utf8') },
    async readBytes(p, maxBytes) { const data = await fs.readFile(p); return new Uint8Array(Number.isInteger(maxBytes) ? data.subarray(0, maxBytes) : data) },
    async exists(p) { try { await fs.stat(p); return true } catch { return false } },
    async stat(p) { try { return await fs.stat(p) } catch { return undefined } },
    async lstat(p) {
      try { const info = await fs.lstat(p); return { type: info.isSymbolicLink() ? 'symlink' : info.isDirectory() ? 'directory' : 'file' } } catch { return undefined }
    },
  }
  const master = [
    '\\documentclass{article}',
    '\\begin{document}',
    '\\input{sec}',
    '% [REDLINE:REMOVED] \\includegraphics{./figures/removed.png}',
    '\\verb|\\includegraphics{figures/verbatim-hidden.png}|',
    '\\begin{verbatim}',
    '\\includegraphics{figures/env-hidden.png}',
    '\\end{verbatim}',
    '\\includegraphics[width=0.5\\textwidth]{./figures/active.png}',
    '\\includegraphics{figures/truly-missing.png}',
    '% \\bibliography{old-bibliography}',
    '\\bibliography{references}',
    '\\end{document}',
  ].join('\n') + '\n'
  await write(scanBase, 'master.tex', master)
  const graphicsResult = await helpers.resolveGraphicsTargets(nodeFops, scanBase, [master])
  const graphics = graphicsResult.targets
  assert.deepEqual(graphics.map((item) => item.target).sort(), ['figures/active.png', 'figures/truly-missing.png'].sort(), 'only ACTIVE graphics are extracted: ' + JSON.stringify(graphics))
  const activeGraphic = graphics.find((item) => item.target === 'figures/active.png')
  assert.equal(activeGraphic.found, 'figures/active.png', './ is normalized on both sides of the comparison')
  assert.equal(activeGraphic.foundAbs, path.join(scanBase, 'figures', 'active.png'))
  assert.equal(graphics.find((item) => item.target === 'figures/truly-missing.png').found, null)
  const resolved = await helpers.resolveTexInputs(nodeFops, scanBase, 'master.tex')
  assert.deepEqual(resolved.files.map((file) => file.relPath), ['sec.tex'], 'commented-out \\input is not a live reference')
  assert.deepEqual(resolved.unresolved, [])
  assert.deepEqual(helpers.extractBibSources([master]), ['references'], 'commented-out bibliography is not extracted')
  await fs.rm(scanBase, { recursive: true, force: true })
}

// ══════════════════════════════════════════════════════════════════════════
// S2. Bytes-first hashing (issue §4)
// ══════════════════════════════════════════════════════════════════════════
{
  const hashBase = await fs.mkdtemp(path.join(os.tmpdir(), 'autoresearch-hash-'))
  const pk = Buffer.from([0x00, 0x06, 0x0f, 0xa5, 0xff, 0x10, 0x80, 0x00]) // NUL-bearing binary
  const latin1 = Buffer.from([0x25, 0x20, 0x63, 0x6f, 0x6d, 0x6d, 0x65, 0x6e, 0x74, 0x20, 0xe9, 0x20, 0x0a]) // "% comment é\n"
  const pkAbs = await write(hashBase, 'ectt1000.600pk', pk)
  const styAbs = await write(hashBase, 'custom.sty', latin1)
  const nodeFops = {
    async readBytes(p, maxBytes) { const data = await fs.readFile(p); return new Uint8Array(Number.isInteger(maxBytes) ? data.subarray(0, maxBytes) : data) },
    async readText(p) { return await fs.readFile(p, 'utf8') },
  }
  // A .pk is NOT on any extension whitelist any more: it hashes over raw bytes.
  assert.deepEqual(await helpers.hashFileDetailed(nodeFops, pkAbs), { hash: sha256Bytes(pk), error: '' })
  assert.deepEqual(await helpers.hashFileDetailed(nodeFops, styAbs), { hash: sha256Bytes(latin1), error: '' })
  // Cannot-hash classes are named, never a bare empty string.
  assert.equal((await helpers.hashFileDetailed(nodeFops, path.join(hashBase, 'absent.pk'))).error, 'missing')
  const tooLargeFops = {
    async readBytes() { const error = new Error('exceeds the limit'); error.code = 'FS_TOO_LARGE'; throw error },
    async readText() { return '' },
  }
  assert.equal((await helpers.hashFileDetailed(tooLargeFops, 'big.bin')).error, 'too-large')
  const unreadableFops = {
    async readBytes() { const error = new Error('boom'); error.code = 'EIO'; throw error },
    async readText() { const error = new Error('not UTF-8'); error.code = 'FS_NOT_TEXT'; throw error },
  }
  const unreadable = await helpers.hashFileDetailed(unreadableFops, 'x.sty')
  assert.equal(unreadable.error, 'unreadable')
  assert.equal(unreadable.hash, '')
  assert.match(helpers.hashFailureText('missing'), /missing/)
  assert.match(helpers.hashFailureText('too-large'), /64 MiB/)
  // A text-only fops (no readBytes primitive) keeps the UTF-8 text path.
  const textFops = { async readText() { return 'hello\n' } }
  assert.deepEqual(await helpers.hashFileDetailed(textFops, 'x.tex'), { hash: core.sha256Text('hello\n'), error: '' })
  await fs.rm(hashBase, { recursive: true, force: true })
}

// ── shared fixture bytes ────────────────────────────────────────────────────
const outputTex = 'Contract artifact output.\n'
const secTex = 'Section A body.\n\\label{sec:a}\n'
const referencesBib = '@article{knuth1984, author={Knuth}, title={The Art}, year={1984}}\n'
const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0x7f, 0x80, 0x81])
const pkBytes = Buffer.from([0x00, 0x06, 0x0f, 0xa5, 0xff, 0x10, 0x80, 0x00, 0x13, 0x37])
const latin1Sty = Buffer.from([0x25, 0x20, 0x63, 0x6f, 0x6d, 0x6d, 0x65, 0x6e, 0x74, 0x20, 0xe9, 0x20, 0x0a, 0x5c, 0x6e, 0x65, 0x77, 0x63, 0x6f, 0x6d, 0x6d, 0x61, 0x6e, 0x64, 0x7b, 0x5c, 0x78, 0x7d, 0x7b, 0x7d, 0x0a])
const finalPdf = Buffer.from('%PDF-1.7 final product bytes\n')

function masterTexWith({ missingGraphic = null, extraLines = [] } = {}) {
  const lines = [
    '\\documentclass{article}',
    '\\usepackage{graphicx}',
    '\\usepackage{custom}',
    '\\begin{document}',
    '\\input{sec-a}',
    '% [REDLINE:REMOVED] \\includegraphics{./figures/removed-by-redline.png}',
    '\\verb|\\includegraphics{figures/verbatim-hidden.png}|',
    '\\begin{verbatim}',
    '\\includegraphics{figures/env-hidden.png}',
    '\\end{verbatim}',
    '\\includegraphics[width=0.5\\textwidth]{./figures/active.png}',
    missingGraphic === null ? '\\includegraphics{figures/active.png}' : '\\includegraphics{./' + missingGraphic + '}',
    'See \\ref{sec:a}.',
    '\\bibliography{references}',
    ...extraLines,
    '\\end{document}',
  ]
  return lines.join('\n') + '\n'
}

function goldenFls({ homeInput = null } = {}) {
  const lines = [
    'OUTPUT final.pdf',
    'INPUT final.tex',
    'INPUT sec-a.tex',
    'INPUT figures/active.png',
    'INPUT references.bib',
    'INPUT custom.sty',
    'INPUT ectt1000.600pk',
    'INPUT /usr/share/texlive/2024/texmf-dist/tex/latex/base/article.cls',
    'INPUT /usr/share/texlive/2024/texmf-dist/fonts/tfm/public/cm/cmr10.tfm',
  ]
  if (homeInput !== null) lines.push('INPUT ' + homeInput)
  return lines.join('\n') + '\n'
}

async function setupGolden(baseDir, { projectId, masterTex, flsText, finalBuildOverride = null, extraDeliverables = [] }) {
  const finalTex = masterTex
  const fls = flsText
  const finalBuild = finalBuildOverride ?? {
    sourcePath: 'final.tex',
    sourceHash: sha256(finalTex),
    flsPath: 'final.fls',
    flsHash: sha256(fls),
    pdfPath: 'final.pdf',
    pdfHash: sha256Bytes(finalPdf),
  }
  const plan = fixturePlan({
    projectId,
    projectContract: {
      goal: 'Golden closure fixture.',
      deliverables: ['final.tex', 'final.pdf', 'references.bib', ...extraDeliverables],
      test: '',
      wordBudget: null,
      rebuildable: true,
      diagnosticMappings: [],
      acceptance: [criterion('PROJECT-01', 'Complete.')],
    },
    nodes: [fixtureNode({
      id: 'integration',
      kind: 'integration',
      roles: ['research_integration_editor'],
      acceptance: [criterion('INT-01', 'Integrated.')],
      outputContract: { artifactPath: 'output.tex', texMode: 'standalone' },
    })],
  })
  const runRel = path.join('.research-agent', 'runs', projectId.toUpperCase() + '-INT', '2026-01-01T00-00-00-integration')
  const { projectDir } = await setupProject(baseDir, {
    projectId,
    plan,
    runs: {
      integration: {
        issueId: projectId.toUpperCase() + '-INT',
        runRel,
        outputHash: sha256(outputTex),
        finalBuild,
        files: {
          'output.tex': outputTex,
          'final.tex': finalTex,
          'sec-a.tex': secTex,
          'figures/active.png': pngBytes,
          'references.bib': referencesBib,
          'custom.sty': latin1Sty,
          'ectt1000.600pk': pkBytes,
          'final.fls': fls,
          'final.pdf': finalPdf,
        },
      },
    },
    stateNodes: { integration: { status: 'running', runStatus: 'in-progress', hasFinal: false, receipts: [] } },
  })
  return { plan, runRel, projectDir }
}

// ══════════════════════════════════════════════════════════════════════════
// S3. Golden closure: preflight entries + roots + READ-ONLY + finalize bytes
// ══════════════════════════════════════════════════════════════════════════
{
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'autoresearch-preflight-golden-'))
  const { plan } = await setupGolden(baseDir, { projectId: 'pf-gold', masterTex: masterTexWith(), flsText: goldenFls() })
  const mount = makeMount(baseDir)
  // The generated tool schema is registered (canonical-schema class assertion).
  assert.ok(mount.registered.has('autoresearch_publish_preflight'), 'autoresearch_publish_preflight must be registered')
  assert.equal(mount.registered.get('autoresearch_publish_preflight').parameters.additionalProperties, false, 'the transport schema is the generated closed object')

  const before = await snapshotTree(baseDir)
  const result = await callTool(mount, 'autoresearch_publish_preflight', { projectId: 'pf-gold', baseDir })
  const after = await snapshotTree(baseDir)
  assertSnapshotsEqual(before, after, 'read-only preflight')
  assert.equal(await dirExists(path.join(baseDir, 'outputs', 'pf-gold')), false, 'the preflight must not create the destination folder')

  assert.equal(result.ok, true, 'preflight must pass: ' + JSON.stringify(result.violations))
  assert.equal(result.bound, true)
  assert.equal(result.isIntegrationNode, true)
  assert.equal(result.projectId, 'pf-gold')
  assert.equal(result.runDir, '.research-agent/runs/PF-GOLD-INT/2026-01-01T00-00-00-integration', 'runDir defaults to the integration node journal runDir')
  assert.equal(result.planRevision, plan.revision)
  assert.deepEqual(result.violations, [])
  assert.equal(result.acceptance.current, true)
  assert.equal(result.acceptance.nodeRevision, 1)
  assert.match(result.acceptance.receiptHash, /^[0-9a-f]{64}$/)
  assert.equal(result.context.required, false, 'a non-Linear project requires no context digest')
  assert.equal(result.context.satisfied, true)
  assert.equal(result.context.persistedInputDigest, null)
  assert.deepEqual(result.entries.map((entry) => entry.destinationPath).sort(), [
    'custom.sty', 'ectt1000.600pk', 'figures/active.png', 'final.pdf', 'final.tex', 'references.bib', 'sec-a.tex',
  ].sort(), 'exact exposure set: ' + JSON.stringify(result.entries))
  for (const entry of result.entries) {
    assert.equal(typeof entry.sourcePath, 'string', 'entry carries sourcePath')
    assert.ok(['declared', 'source-support', 'rebuild', 'audit'].includes(entry.rule), 'entry rule: ' + entry.rule)
  }
  assert.deepEqual(result.scannedRoots, ['.research-agent/runs/PF-GOLD-INT/2026-01-01T00-00-00-integration', '.'], 'documented collision scope')
  // Trusted roots are DERIVED from the installed TeX (issue §5): TEXMFLOCAL is
  // a real system tree that the old static list did not contain.
  assert.equal(result.trustedRootsSource, 'kpsewhich', 'the gate must derive roots from the installed TeX when it can spawn')
  assert.ok(result.trustedRoots.some((entry) => entry === '/usr/local/share/texmf' || entry.startsWith('/usr/local/share/texmf/')), 'TEXMFLOCAL is trusted: ' + JSON.stringify(result.trustedRoots))
  assert.ok(!result.trustedRoots.some((entry) => entry.startsWith('/home/')), 'user-home texmf trees are excluded: ' + JSON.stringify(result.trustedRoots))
  assert.ok(result.policy.rebuildable === true && result.policy.linearBound === false && result.policy.requiresContextDigest === false)
  assert.ok(result.checks.some((check) => check.id === 'acceptance-current' && check.ok === true))
  assert.match(result.summary, /preflight passed/i)

  // The supplied-digest fast path is freshness-only.
  const fresh = await callTool(mount, 'autoresearch_publish_preflight', { projectId: 'pf-gold', baseDir, integrationInputDigest: 'a'.repeat(64) })
  assert.equal(fresh.ok, true, 'an unknown digest never blocks a read-only check')
  assert.equal(fresh.checks.find((check) => check.id === 'integration-input-digest').ok, false)
  await expectToolError(mount, 'autoresearch_publish_preflight', { projectId: 'pf-gold', baseDir, integrationInputDigest: 'not-hex' }, /64-hex integration input digest/)

  // finalize on the same fixture publishes the SAME bytes (binary companions
  // byte-exact; MANIFEST hashes are raw-byte hashes).
  const finalize = await callTool(mount, 'autoresearch_finalize_run', { projectId: 'pf-gold', baseDir, runDir: result.runDir })
  assert.equal(finalize.projectPublish.ok, true, JSON.stringify(finalize.projectPublish.errors))
  const projectOut = path.join(baseDir, 'outputs', 'pf-gold')
  const tree = (await walk(projectOut)).sort()
  assert.deepEqual(tree, [
    'MANIFEST.json', 'custom.sty', 'ectt1000.600pk', 'figures/active.png', 'final.pdf', 'final.tex', 'references.bib', 'sec-a.tex',
  ].sort())
  assert.ok((await fs.readFile(path.join(projectOut, 'ectt1000.600pk'))).equals(pkBytes), 'the binary companion publishes byte-identically')
  assert.ok((await fs.readFile(path.join(projectOut, 'custom.sty'))).equals(latin1Sty), 'the Latin-1 support file publishes byte-identically')
  const manifest = JSON.parse(await fs.readFile(path.join(projectOut, 'MANIFEST.json'), 'utf8'))
  const entryHash = (rel) => manifest.entries.find((entry) => entry.path === rel)?.hash
  assert.equal(entryHash('ectt1000.600pk'), sha256Bytes(pkBytes), 'a binary companion is hashed over raw bytes (issue §4)')
  assert.equal(entryHash('custom.sty'), sha256Bytes(latin1Sty), 'a non-UTF8 text companion is hashed over raw bytes')
  assert.equal(entryHash('final.pdf'), sha256Bytes(finalPdf))
  await fs.rm(baseDir, { recursive: true, force: true })
}

// ══════════════════════════════════════════════════════════════════════════
// S4. Trusted roots (issue §5): HOME tree rejected, TEXMFLOCAL accepted
// ══════════════════════════════════════════════════════════════════════════
{
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'autoresearch-preflight-roots-'))
  const { runRel } = await setupGolden(baseDir, {
    projectId: 'pf-roots',
    masterTex: masterTexWith(),
    flsText: goldenFls({ homeInput: '/home/someuser/texmf/fonts/type1/local/home-only.pfb' }),
  })
  const mount = makeMount(baseDir)
  const before = await snapshotTree(baseDir)
  const result = await callTool(mount, 'autoresearch_publish_preflight', { projectId: 'pf-roots', baseDir })
  assertSnapshotsEqual(before, await snapshotTree(baseDir), 'trusted-root refusal is read-only')
  assert.equal(result.ok, false)
  const violation = result.violations.find((entry) => entry.rule === 'trusted-roots')
  assert.ok(violation, 'a HOME texmf input must be a trusted-roots violation: ' + JSON.stringify(result.violations))
  assert.equal(violation.path, '/home/someuser/texmf/fonts/type1/local/home-only.pfb')
  assert.match(violation.message, /non-relocatable rebuild input/)
  assert.ok(result.trustedRoots.length > 0, 'the refusal/preflight returns the trusted root set')
  for (const trustedRoot of result.trustedRoots) assert.ok(violation.message.includes(trustedRoot), 'the refusal names every trusted root: ' + trustedRoot)
  assert.match(violation.message, /machine-local/i, 'the refusal states the user-home policy')
  assert.match(violation.fix, /system TeX tree|system font/i, 'the refusal states the remedy')
  // HOME roots never appear in the trusted set.
  assert.ok(!result.trustedRoots.some((entry) => entry.startsWith('/home/')))
  // finalize refuses on the same fixture with the same message (agreement).
  const error = await expectToolError(mount, 'autoresearch_finalize_run', { projectId: 'pf-roots', baseDir, runDir: runRel }, /non-relocatable rebuild input/)
  assert.ok(String(error.message).includes(violation.message), 'finalize names the same violation message')

  // TEXMFLOCAL (/usr/local/share/texmf) was NOT in the static root list but is
  // a real system tree: it is accepted by the derived set.
  const okBase = await fs.mkdtemp(path.join(os.tmpdir(), 'autoresearch-preflight-texmflocal-'))
  const { runRel: okRunRel } = await setupGolden(okBase, {
    projectId: 'pf-local',
    masterTex: masterTexWith(),
    flsText: goldenFls({ homeInput: '/usr/local/share/texmf/fonts/type1/local/system.pfb' }),
  })
  const okMount = makeMount(okBase)
  const ok = await callTool(okMount, 'autoresearch_publish_preflight', { projectId: 'pf-local', baseDir: okBase })
  assert.equal(ok.ok, true, 'TEXMFLOCAL must be trusted: ' + JSON.stringify(ok.violations))
  assert.equal(ok.violations.filter((entry) => entry.rule === 'trusted-roots').length, 0)
  const okFinalize = await callTool(okMount, 'autoresearch_finalize_run', { projectId: 'pf-local', baseDir: okBase, runDir: okRunRel })
  assert.equal(okFinalize.projectPublish.ok, true, JSON.stringify(okFinalize.projectPublish.errors))
  await fs.rm(baseDir, { recursive: true, force: true })
  await fs.rm(okBase, { recursive: true, force: true })
}

// ══════════════════════════════════════════════════════════════════════════
// S5. ALL violations in one call + preflight/finalize agreement (issue §2)
// ══════════════════════════════════════════════════════════════════════════
{
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'autoresearch-preflight-broken-'))
  const fls = goldenFls({ homeInput: '/home/someuser/texmf/fonts/type1/local/home-only.pfb' })
  const stalePdfBuild = {
    sourcePath: 'final.tex',
    sourceHash: sha256(masterTexWith({ missingGraphic: 'figures/truly-missing.png' })),
    flsPath: 'final.fls',
    flsHash: sha256(fls),
    pdfPath: 'final.pdf',
    pdfHash: sha256('stale recorded pdf bytes\n'),
  }
  const { runRel } = await setupGolden(baseDir, {
    projectId: 'pf-broken',
    masterTex: masterTexWith({ missingGraphic: 'figures/truly-missing.png' }),
    flsText: fls,
    finalBuildOverride: stalePdfBuild,
    extraDeliverables: ['ghost-report.md'],
  })
  const mount = makeMount(baseDir)
  const before = await snapshotTree(baseDir)
  const result = await callTool(mount, 'autoresearch_publish_preflight', { projectId: 'pf-broken', baseDir, runDir: runRel })
  assertSnapshotsEqual(before, await snapshotTree(baseDir), 'multi-violation preflight is read-only')
  assert.equal(result.ok, false)
  const rules = result.violations.map((violation) => violation.rule)
  for (const expected of ['source-support-graphics', 'rebuild-finalbuild', 'trusted-roots', 'deliverable-missing']) {
    assert.ok(rules.includes(expected), 'the single call collects ' + expected + ': ' + JSON.stringify(rules))
  }
  assert.ok(new Set(rules).size > 1, 'one call reports every independent rule, not only the first')
  for (const violation of result.violations) {
    assert.equal(typeof violation.message, 'string', 'every violation names the problem')
    assert.ok(violation.message.length > 0, 'every violation names the problem')
    assert.equal(typeof violation.fix, 'string', 'every violation names the remedy')
    assert.ok(violation.fix.length > 0, 'every violation names the remedy')
  }
  const graphicViolation = result.violations.find((violation) => violation.rule === 'source-support-graphics')
  assert.ok(graphicViolation.message.includes('truly-missing.png'), 'the graphic violation names the target')
  assert.equal(graphicViolation.path, 'figures/truly-missing.png')
  // Preflight and finalize agree: finalize throws EVERY message the preflight returned.
  const error = await expectToolError(mount, 'autoresearch_finalize_run', { projectId: 'pf-broken', baseDir, runDir: runRel }, /rebuild-finalbuild|finalBuild record is stale/)
  for (const violation of result.violations) {
    assert.ok(String(error.message).includes(violation.message), 'finalize names the preflight message: ' + violation.message)
  }
  assert.equal(await dirExists(path.join(baseDir, 'outputs', 'pf-broken')), false, 'a refused finalize writes no destination folder')
  await fs.rm(baseDir, { recursive: true, force: true })
}

// ══════════════════════════════════════════════════════════════════════════
// S6. Collision scope (issue §9)
// ══════════════════════════════════════════════════════════════════════════
{
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'autoresearch-preflight-collision-'))
  const plan = fixturePlan({
    projectId: 'pf-coll',
    projectContract: {
      goal: 'Collision fixture.',
      deliverables: ['shared.md'],
      test: '',
      wordBudget: null,
      rebuildable: false,
      diagnosticMappings: [],
      acceptance: [criterion('PROJECT-01', 'Complete.')],
    },
    nodes: [
      fixtureNode({ id: 'author', artifactFormat: 'markdown', roles: ['research_author'], outputContract: { artifactPath: 'final.md' } }),
      fixtureNode({
        id: 'integration',
        kind: 'integration',
        roles: ['research_integration_editor'],
        dependsOn: ['author'],
        outputContract: { artifactPath: 'final.md' },
      }),
    ],
  })
  const authorRunRel = path.join('.research-agent', 'runs', 'PF-COLL-AUTHOR', '2026-01-01T00-00-00-author')
  const intRunRel = path.join('.research-agent', 'runs', 'PF-COLL-INT', '2026-01-01T00-00-00-integration')
  const { statePath } = await setupProject(baseDir, {
    projectId: 'pf-coll',
    plan,
    runs: {
      author: { issueId: 'PF-COLL-AUTHOR', runRel: authorRunRel, outputHash: sha256('Author output.\n'), files: { 'final.md': 'Author output.\n', 'shared.md': 'node version\n' } },
      integration: { issueId: 'PF-COLL-INT', runRel: intRunRel, outputHash: sha256('Integration output.\n'), files: { 'final.md': 'Integration output.\n', 'shared.md': 'integration version\n' } },
    },
    stateNodes: { integration: { status: 'running', runStatus: 'in-progress', hasFinal: false, receipts: [] } },
  })
  const mount = makeMount(baseDir)
  const result = await callTool(mount, 'autoresearch_publish_preflight', { projectId: 'pf-coll', baseDir })
  assert.equal(result.ok, false)
  const violation = result.violations.find((entry) => entry.rule === 'cross-run-name-collision')
  assert.ok(violation, 'different content for one relative path across the scanned roots is a collision: ' + JSON.stringify(result.violations))
  assert.equal(violation.path, 'shared.md')
  assert.ok(violation.message.includes('shared.md'))
  assert.ok(violation.message.includes(authorRunRel.replaceAll(path.sep, '/')), 'both collision paths are named: ' + violation.message)
  assert.ok(violation.message.includes(intRunRel.replaceAll(path.sep, '/')), 'both collision paths are named: ' + violation.message)
  assert.match(violation.fix, /same-named copy|byte-identical/i)
  assert.deepEqual(result.scannedRoots, [intRunRel.replaceAll(path.sep, '/'), authorRunRel.replaceAll(path.sep, '/'), '.'], 'the documented scan scope is reported')
  const error = await expectToolError(mount, 'autoresearch_finalize_run', { projectId: 'pf-coll', baseDir, runDir: intRunRel }, /conflicting declared deliverable shared\.md/)
  assert.ok(String(error.message).includes(violation.message))
  // Identical content collapses with a warning instead of a violation.
  await write(path.join(baseDir, authorRunRel), 'shared.md', 'integration version\n')
  const resolved = await callTool(mount, 'autoresearch_publish_preflight', { projectId: 'pf-coll', baseDir })
  assert.equal(resolved.ok, true, JSON.stringify(resolved.violations))
  assert.ok(resolved.warnings.some((warning) => warning.includes('shared.md') && warning.includes('identical content')), JSON.stringify(resolved.warnings))
  await fs.rm(baseDir, { recursive: true, force: true })
}

// ══════════════════════════════════════════════════════════════════════════
// S7. non-integration node + unbound run report honestly
// ══════════════════════════════════════════════════════════════════════════
{
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'autoresearch-preflight-shapes-'))
  const plan = fixturePlan({
    projectId: 'pf-shapes',
    projectContract: {
      goal: 'Shapes.',
      deliverables: ['final.tex'],
      test: '',
      wordBudget: null,
      rebuildable: false,
      diagnosticMappings: [],
      acceptance: [criterion('PROJECT-01', 'Complete.')],
    },
    nodes: [
      fixtureNode({ id: 'work', roles: ['research_author'], outputContract: { artifactPath: 'output.tex', texMode: 'fragment' } }),
      fixtureNode({
        id: 'integration',
        kind: 'integration',
        roles: ['research_integration_editor'],
        dependsOn: ['work'],
        outputContract: { artifactPath: 'output.tex', texMode: 'standalone' },
      }),
    ],
  })
  const workRunRel = path.join('.research-agent', 'runs', 'PF-SHAPES-WORK', '2026-01-01T00-00-00-work')
  await setupProject(baseDir, {
    projectId: 'pf-shapes',
    plan,
    runs: { work: { issueId: 'PF-SHAPES-WORK', runRel: workRunRel, outputHash: sha256(outputTex), files: { 'output.tex': outputTex } } },
    stateNodes: { work: { status: 'running', runStatus: 'in-progress', hasFinal: false, receipts: [] } },
  })
  const mount = makeMount(baseDir)
  const nonIntegration = await callTool(mount, 'autoresearch_publish_preflight', { projectId: 'pf-shapes', baseDir, runDir: workRunRel })
  assert.equal(nonIntegration.ok, true, JSON.stringify(nonIntegration.violations))
  assert.equal(nonIntegration.bound, true)
  assert.equal(nonIntegration.isIntegrationNode, false)
  assert.match(nonIntegration.summary, /Non-integration node work/i)
  assert.deepEqual(nonIntegration.violations, [])
  const nonIntFinalize = await callTool(mount, 'autoresearch_finalize_run', { projectId: 'pf-shapes', baseDir, runDir: workRunRel })
  assert.equal(nonIntFinalize.projectPublish.skipped, true)
  assert.match(String(nonIntFinalize.projectPublish.reason), /non-integration/)
  assert.deepEqual(nonIntFinalize.deliverables, [], 'contract-bound runs never create per-issue folders')

  // Unbound run: no contract => the project gate does not apply, and the
  // preflight reports it without inventing violations.
  const unboundBase = await fs.mkdtemp(path.join(os.tmpdir(), 'autoresearch-preflight-unbound-'))
  const unboundRunRel = path.join('.research-agent', 'runs', 'LOOSE', 'run-1')
  await write(unboundBase, path.join(unboundRunRel, 'run.json'), JSON.stringify(fixtureRunJson({ runId: 'run-1', issueId: 'LOOSE' }), null, 2) + '\n')
  await write(unboundBase, path.join(unboundRunRel, 'final.md'), 'Legacy final.\n')
  const unboundPlan = fixturePlan({
    projectId: 'pf-unbound',
    projectContract: { goal: 'g', deliverables: [], test: '', wordBudget: null, rebuildable: false, diagnosticMappings: [], acceptance: [criterion('P-01', 't')] },
    nodes: [fixtureNode({ id: 'integration', kind: 'integration', roles: ['research_integration_editor'] })],
  })
  await write(unboundBase, '.research-agent/projects/pf-unbound/plan.json', JSON.stringify(unboundPlan, null, 2) + '\n')
  const unboundMount = makeMount(unboundBase)
  const unboundBefore = await snapshotTree(unboundBase)
  const unbound = await callTool(unboundMount, 'autoresearch_publish_preflight', { projectId: 'pf-unbound', baseDir: unboundBase, runDir: unboundRunRel })
  assertSnapshotsEqual(unboundBefore, await snapshotTree(unboundBase), 'unbound preflight is read-only')
  assert.equal(unbound.ok, true)
  assert.equal(unbound.bound, false)
  assert.deepEqual(unbound.violations, [])
  assert.match(unbound.summary, /unbound/i)
  await fs.rm(baseDir, { recursive: true, force: true })
  await fs.rm(unboundBase, { recursive: true, force: true })
}

// ══════════════════════════════════════════════════════════════════════════
// S8. §8.1 producer: integration_preflight persists the input digest
// ══════════════════════════════════════════════════════════════════════════
{
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'autoresearch-digest-'))
  const plan = fixturePlan({
    projectId: 'pf-digest',
    projectContract: {
      goal: 'Digest.',
      deliverables: ['final.tex'],
      test: '',
      wordBudget: null,
      rebuildable: false,
      diagnosticMappings: [],
      acceptance: [criterion('PROJECT-01', 'Complete.')],
    },
    nodes: [
      fixtureNode({ id: 'author', roles: ['research_author'] }),
      fixtureNode({ id: 'integration', kind: 'integration', roles: ['research_integration_editor'], dependsOn: ['author'] }),
    ],
  })
  const authorRunRel = path.join('.research-agent', 'runs', 'PF-DIGEST-AUTHOR', '2026-01-01T00-00-00-author')
  const intRunRel = path.join('.research-agent', 'runs', 'PF-DIGEST-INT', '2026-01-01T00-00-00-integration')
  const priorLkg = { manifestDigest: 'b'.repeat(64), inputDigest: null, publishedAt: NOW, runId: 'previous-run' }
  const { statePath } = await setupProject(baseDir, {
    projectId: 'pf-digest',
    plan,
    runs: {
      author: { issueId: 'PF-DIGEST-AUTHOR', runRel: authorRunRel, outputHash: sha256(outputTex), files: { 'output.tex': outputTex } },
      integration: { issueId: 'PF-DIGEST-INT', runRel: intRunRel, outputHash: sha256(outputTex), files: { 'output.tex': outputTex } },
    },
    stateNodes: { integration: { status: 'running', runStatus: 'in-progress', hasFinal: false, receipts: [] } },
    integration: { epoch: 2, inputDigest: null, lastKnownGood: priorLkg, feedback: [{ feedbackId: 'f'.repeat(64), status: 'open' }] },
  })
  const mount = makeMount(baseDir)
  const nodeStates = [{
    nodeId: 'author',
    contractDigest: core.nodeContract(plan, 'author').digest,
    outputHash: sha256(outputTex),
    acceptanceHash: sha256('author-acceptance'),
  }]
  const first = await callTool(mount, 'autoresearch_integration_preflight', { projectId: 'pf-digest', baseDir, nodeStates })
  assert.equal(first.ok, true)
  assert.match(first.inputDigest, /^[0-9a-f]{64}$/)
  assert.equal(first.persistedInputDigest, first.inputDigest, 'a successful preflight persists exactly the computed digest')
  const stateAfterFirst = JSON.parse(await fs.readFile(statePath, 'utf8'))
  assert.equal(stateAfterFirst.integration.inputDigest, first.inputDigest, 'state.integration.inputDigest is persisted')
  assert.equal(stateAfterFirst.integration.epoch, 2, 'the epoch is preserved, never bumped')
  assert.deepEqual(stateAfterFirst.integration.lastKnownGood, priorLkg, 'lastKnownGood is preserved')
  assert.deepEqual(stateAfterFirst.integration.feedback, [{ feedbackId: 'f'.repeat(64), status: 'open' }], 'feedback pointers are preserved')
  assert.equal(stateAfterFirst.project.linearProjectId, '', 'project identity is preserved')
  assert.equal(core.validateRecord(stateAfterFirst).ok, true, 'the journal remains a valid record')
  // Idempotent replay: the same digest, no material change to the digest field,
  // and the journal stays loadable through the runtime loader.
  const second = await callTool(mount, 'autoresearch_integration_preflight', { projectId: 'pf-digest', baseDir, nodeStates })
  assert.equal(second.inputDigest, first.inputDigest)
  assert.equal(second.persistedInputDigest, first.inputDigest)
  const stateAfterSecond = JSON.parse(await fs.readFile(statePath, 'utf8'))
  assert.equal(stateAfterSecond.integration.inputDigest, first.inputDigest)
  assert.deepEqual(stateAfterSecond.integration.lastKnownGood, priorLkg)
  assert.equal(core.validateRecord(stateAfterSecond).ok, true)
  // The publish preflight exposes the persisted digest (consumer wiring).
  const preflight = await callTool(mount, 'autoresearch_publish_preflight', { projectId: 'pf-digest', baseDir, runDir: intRunRel })
  assert.equal(preflight.context.persistedInputDigest, first.inputDigest, 'the publish preflight exposes the persisted integration input digest')
  await fs.rm(baseDir, { recursive: true, force: true })
}

// ══════════════════════════════════════════════════════════════════════════
// S9. DSH 0.2.1 web provider-selection probe
// ══════════════════════════════════════════════════════════════════════════
{
  const provider = (id, available = true) => ({ id, available: () => available })
  const store = () => new Map([['alpha', provider('alpha')], ['beta', provider('beta')]])
  assert.deepEqual(helpers.readConfiguredProviderId({ config: { searchProvider: { get: () => 'alpha' } } }, 'search'), { readable: true, value: 'alpha' })
  assert.deepEqual(helpers.readConfiguredProviderId({ config: { fetchProvider: { get: () => '' } } }, 'fetch'), { readable: true, value: '' }, 'a configured empty selection is preserved')
  assert.deepEqual(helpers.readConfiguredProviderId({ searchProviderId: 'beta' }, 'search'), { readable: true, value: 'beta' })
  assert.deepEqual(helpers.readConfiguredProviderId({}, 'search'), { readable: false, value: null })
  const configured = helpers.describeProviderSelection(store(), helpers.readConfiguredProviderId({ config: { searchProvider: { get: () => 'alpha' } } }, 'search'), 'web-search provider')
  assert.equal(configured.ok, true)
  assert.equal(configured.code, 'configured')
  // rc.5 volatile shape with an unknown configured id is still a blocker.
  const missing = helpers.describeProviderSelection(store(), helpers.readConfiguredProviderId({ config: { searchProvider: { get: () => 'gamma' } } }, 'search'), 'web-search provider')
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'WEB_PROVIDER_CONFIGURED_MISSING')
  // Neither shape readable + >1 usable providers => WARNING, never a blocker.
  const unverifiable = helpers.describeProviderSelection(store(), helpers.readConfiguredProviderId({}, 'search'), 'web-search provider')
  assert.equal(unverifiable.ok, true, 'unverifiable is not a blocker')
  assert.equal(unverifiable.unverifiable, true)
  assert.equal(unverifiable.code, 'WEB_PROVIDER_SELECTION_UNVERIFIABLE')
  assert.match(unverifiable.message, /verify the web row config/i)
  // Neither shape readable + exactly one provider stays healthy.
  const single = helpers.describeProviderSelection(new Map([['only', provider('only')]]), helpers.readConfiguredProviderId({}, 'fetch'), 'web-fetch provider')
  assert.equal(single.ok, true)
  assert.equal(single.code, 'single')
  // A READABLE shape that carries no string selection (null / non-string) with
  // >1 usable providers remains the actionable blocker: the deployment can be
  // inspected, and it names no provider.
  const ambiguous = helpers.describeProviderSelection(store(), helpers.readConfiguredProviderId({ config: { searchProvider: { get: () => null } } }, 'search'), 'web-search provider')
  assert.equal(ambiguous.ok, false)
  assert.equal(ambiguous.code, 'WEB_PROVIDER_AMBIGUOUS')
  // An UNREADABLE shape never produces that blocker (see unverifiable above).
  assert.notEqual(helpers.describeProviderSelection(store(), helpers.readConfiguredProviderId({}, 'search'), 'web-search provider').code, 'WEB_PROVIDER_AMBIGUOUS')
}

// ══════════════════════════════════════════════════════════════════════════
// S10. The plan is validated by the shared gate, not merely loaded.
// The independent verifier reproduced a tampered/invalid plan being trusted for
// publication (finalize published despite core.validatePlan failing). The
// exposure authority must be a VALID approved plan in both preflight and
// finalize, and a refusal must not create the destination.
// ══════════════════════════════════════════════════════════════════════════
{
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'autoresearch-preflight-badplan-'))
  const { projectDir, runRel } = await setupGolden(baseDir, { projectId: 'pf-badplan', masterTex: masterTexWith(), flsText: goldenFls() })
  const planPath = path.join(projectDir, 'plan.json')
  const tampered = JSON.parse(await fs.readFile(planPath, 'utf8'))
  tampered.projectName = '' // parses, but fails canonical plan validation
  await fs.writeFile(planPath, JSON.stringify(tampered, null, 2) + '\n')
  const mount = makeMount(baseDir)
  const pre = await callTool(mount, 'autoresearch_publish_preflight', { projectId: 'pf-badplan', baseDir })
  assert.equal(pre.ok, false, 'an invalid approved plan must fail the read-only preflight')
  assert.ok(pre.violations.some((violation) => violation.rule === 'plan-resolvable'), 'the invalid plan is a plan-resolvable violation: ' + JSON.stringify(pre.violations))
  await expectToolError(mount, 'autoresearch_finalize_run', { projectId: 'pf-badplan', baseDir, runDir: runRel }, /plan/)
  assert.equal(await dirExists(path.join(baseDir, 'outputs', 'pf-badplan')), false, 'a refused plan gate must not create the destination')
  await fs.rm(baseDir, { recursive: true, force: true })
}

// ══════════════════════════════════════════════════════════════════════════
// S11. No `texmf-dist` substring shortcut: only derived/known SYSTEM roots are
// trusted. A home tree (or /tmp tree) that merely contains a texmf-dist segment
// is still machine-local and rejected with the roots + remedy named. A
// versioned SYSTEM layout remains accepted (golden S3 covers
// /usr/share/texlive/2024/texmf-dist via the system install prefixes).
// ══════════════════════════════════════════════════════════════════════════
{
  for (const [label, outside] of [
    ['home-texmf-dist', '/home/someuser/.texlive2023/texmf-dist/tex/latex/foo/foo.sty'],
    ['tmp-texmf-dist', '/tmp/evil/texmf-dist/x.sty'],
  ]) {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'autoresearch-preflight-trust-'))
    await setupGolden(baseDir, { projectId: 'pf-trust', masterTex: masterTexWith(), flsText: goldenFls({ homeInput: outside }) })
    const result = await callTool(makeMount(baseDir), 'autoresearch_publish_preflight', { projectId: 'pf-trust', baseDir })
    assert.equal(result.ok, false, label + ': a non-system texmf-dist path must be rejected')
    const violation = result.violations.find((entry) => entry.rule === 'trusted-roots')
    assert.ok(violation, label + ': trusted-roots violation expected: ' + JSON.stringify(result.violations))
    assert.match(violation.message, new RegExp(outside.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), label + ': the refusal names the offending input')
    assert.match(violation.message, /Trusted system roots/, label + ': the refusal names the trusted roots')
    assert.match(violation.message, /machine-local|user|HOME|home/i, label + ': the refusal explains the policy')
    await fs.rm(baseDir, { recursive: true, force: true })
  }
}

// ══════════════════════════════════════════════════════════════════════════
// S12. Active \ref/\eqref in INCLUDED fragments are checked too, not only the
// master's. The independent verifier reproduced a fragment-only dangling
// reference passing silently while the docs claimed every closure reference is
// checked. Only ACTIVE LaTeX counts (comment-quoted refs remain ignored).
// ══════════════════════════════════════════════════════════════════════════
{
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'autoresearch-preflight-refs-'))
  const { runRel } = await setupGolden(baseDir, { projectId: 'pf-refs', masterTex: masterTexWith(), flsText: goldenFls() })
  await write(baseDir, path.join(runRel, 'sec-a.tex'), secTex + '\nSee \\ref{fragment-nowhere}.\n% \\ref{comment-only} is not active\n')
  const result = await callTool(makeMount(baseDir), 'autoresearch_publish_preflight', { projectId: 'pf-refs', baseDir })
  assert.equal(result.ok, false, 'a dangling active reference in an included fragment must fail the gate')
  const violation = result.violations.find((entry) => entry.rule === 'source-support-labels')
  assert.ok(violation, 'source-support-labels violation expected: ' + JSON.stringify(result.violations))
  assert.match(violation.message, /fragment-nowhere/, 'the violation names the dangling target')
  assert.match(violation.message, /sec-a\.tex/, 'the violation names the fragment that carries it')
  assert.doesNotMatch(JSON.stringify(result.violations), /comment-only/, 'comment-quoted references are not active LaTeX')
  await fs.rm(baseDir, { recursive: true, force: true })
}

// ══════════════════════════════════════════════════════════════════════════
// S13. publish-capability covers the publisher's own write primitives, so the
// read-only preflight predicts a real publish. A filesystem adapter without
// `copy`/`ensureDir`/`writeJson` is refused up front instead of failing midway
// through staging.
// ══════════════════════════════════════════════════════════════════════════
{
  const fakeFops = {
    async lstat() { return undefined },
    async readJson() { return undefined },
    async listDir() { return [] },
    async removeTree() {},
    async remove() {},
  }
  const inspected = await helpers.inspectPublishDestination(fakeFops, '/tmp/autoresearch-capability-base', 'outputs', 'proj', { runId: 'run-1' })
  assert.equal(inspected.ok, false, 'a destination inspection without publish primitives must fail')
  for (const method of ['copy', 'ensureDir', 'writeJson']) {
    const violation = inspected.violations.find((entry) => entry.rule === 'publish-capability' && entry.message.includes('fops.' + method))
    assert.ok(violation, 'the capability check names the missing primitive ' + method + ': ' + JSON.stringify(inspected.violations))
  }
}

console.log('publish preflight regressions passed')
