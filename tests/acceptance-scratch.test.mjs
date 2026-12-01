// Acceptance lifecycle integrity (docs/preset-issues.md §6, §8.2, §10.1,
// §10.2, §10.3).
//
// §6 — the acceptance verification build runs in the owned scratch directory
// and NEVER overwrites the run-directory artifacts the coordinator accepted:
// `finalBuild` binds the run-directory bytes, `verificationBuild` records the
// tool's own (necessarily different) build. Proven with the real latexmk on a
// bound run: coordinator bytes are byte-identical before/after acceptance.
// §8.2 — the returned receipt is the complete record: the full 64-hex receipt
// hash and every digest equal the on-disk acceptance.json (no truncation).
// §10.1 — a strict build gets exactly ONE retry when it exits 12 and the
// source declares a bibliography; a second nonzero exit fails closed, -f is
// never used, and the retried codes are recorded. Covered by a deterministic
// fake subprocess (12→0 recovery and 12→12) plus real-latexmk tests.
// §10.2 — an empty contract-declared category produces no per-item drift
// warnings (the scan is recorded once as derivedDeclared); a non-empty
// declared category still warns on change.
// §10.3 — node_transition has no `receipt` object parameter and cannot put a
// non-canonical field on the journal node.
//
// Imports the SOURCE modules (not the generated bundles) so the regressions
// run before `npm run build:preset`.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawn as nodeSpawn } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { plan as canonicalPlan, node as canonicalNode, criterion } from './helpers/canonical-fixtures.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const core = await import(pathToFileURL(path.join(root, 'src', 'autoresearch-core.mjs')).href)
const { default: orchestrator, createLibraries: lib } = await import(pathToFileURL(path.join(root, 'src', 'research-orchestrator.mjs')).href)

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex')
const hashBytes = async (file) => sha256(await fs.readFile(file))
const isHex64 = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
const NOW = '2026-01-01T00:00:00.000Z'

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

// ── shared in-process harness (same shape the other acceptance tests use) ──
function makeFileService(baseDir) {
  return {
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
      try {
        return (await fs.readdir(target, { withFileTypes: true })).map((entry) => ({ name: entry.name, type: entry.isDirectory() ? 'directory' : 'file', dir: entry.isDirectory() }))
      } catch { return [] }
    },
    async readJson(target) { try { return JSON.parse(await fs.readFile(target, 'utf8')) } catch { return undefined } },
    async writeJson(target, value) { await fs.mkdir(path.dirname(target), { recursive: true }); await fs.writeFile(target, JSON.stringify(value, null, 2) + '\n') },
    async ensureDir(target) { await fs.mkdir(target, { recursive: true }) },
    async removeTree(target) { await fs.rm(target, { recursive: true, force: true }) },
    async copy(source, destination) { await fs.mkdir(path.dirname(destination), { recursive: true }); await fs.copyFile(source, destination) },
  }
}

function makeRealSubprocess(calls = []) {
  return {
    async resolveExecutable(name) {
      const found = findExecutable(name)
      if (!found) throw new Error('Executable not resolvable: ' + name)
      return found
    },
    spawn({ argv, cwd, env }) {
      calls.push({ argv: [...argv], cwd })
      const child = nodeSpawn(argv[0], argv.slice(1), { cwd: cwd ?? process.cwd(), env: env ? { ...process.env, ...env } : process.env })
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
}

// ══════════════════════════════════════════════════════════════════════════
// §10.1 — strictTexBuild exit-12 retry (deterministic fake subprocess)
// ══════════════════════════════════════════════════════════════════════════
function fakeStrictDirFs() {
  // Minimal confined fs for calling lib.helpers.strictTexBuild directly.
  return {
    async exists(target) { try { await fs.access(target); return true } catch { return false } },
    async readText(target) { return await fs.readFile(target, 'utf8') },
    async readJson(target) { try { return JSON.parse(await fs.readFile(target, 'utf8')) } catch { return undefined } },
    async writeJson(target, value) { await fs.mkdir(path.dirname(target), { recursive: true }); await fs.writeFile(target, JSON.stringify(value)) },
    async writeText(target, value) { await fs.mkdir(path.dirname(target), { recursive: true }); await fs.writeFile(target, value) },
    async ensureDir(target) { await fs.mkdir(target, { recursive: true }) },
    async removeTree(target) { await fs.rm(target, { recursive: true, force: true }) },
    async copy(source, destination) { await fs.mkdir(path.dirname(destination), { recursive: true }); await fs.copyFile(source, destination) },
    async listDir(target) { try { return await fs.readdir(target) } catch { return [] } },
  }
}

function fakeCompilingSubprocess({ exitCodes, outdirWrites }) {
  const calls = []
  const scripted = [...exitCodes]
  return {
    calls,
    async resolveExecutable(name) { return '/fake/bin/' + name },
    spawn({ argv, cwd }) {
      calls.push({ argv: [...argv], cwd })
      const outDir = argv.find((arg) => String(arg).startsWith('-outdir='))?.slice('-outdir='.length)
      assert.ok(outDir, 'the strict build must compile into the owned scratch dir')
      const exitCode = scripted.length > 1 ? scripted.shift() : scripted[0]
      const done = (async () => {
        // A real compiler leaves log/fls behind even on an error exit.
        const writes = outdirWrites[Math.min(calls.length - 1, outdirWrites.length - 1)]
        for (const [name, content] of Object.entries(writes ?? {})) await fs.writeFile(path.join(outDir, name), content)
        return { exitCode }
      })()
      return {
        done,
        collected: {
          stdout: { readFrom: async () => ({ text: '' }) },
          stderr: { readFrom: async () => ({ text: exitCode === 0 ? '' : '! BibTeX unsettled aux.\nl.1 \\bibliography\n' }) },
        },
      }
    },
  }
}

const retryDir = await makeTemp('autoresearch-exit12-')
const retryFs = fakeStrictDirFs()
{
  // (a) bibtex churn: first attempt exit 12, second clean → ONE retry, recorded.
  const churnDir = path.join(retryDir, 'churn')
  await write(churnDir, 'final.tex', '\\documentclass{article}\n\\begin{document}\nSee \\cite{x}.\n\\bibliography{refs}\n\\end{document}\n')
  const churn = fakeCompilingSubprocess({
    exitCodes: [12, 0],
    outdirWrites: [
      { 'final.log': 'first log', 'final.fls': 'INPUT refs.bib\n' },
      { 'final.log': 'second log', 'final.fls': 'INPUT refs.bib\n', 'final.pdf': '%PDF clean' },
    ],
  })
  const build = await lib.helpers.strictTexBuild(retryFs, churn, retryDir, churnDir, 'final.tex')
  assert.equal(build.clean, true, 'the retried clean build passes')
  assert.equal(build.exitCode, 0)
  assert.deepEqual(build.retriedExitCodes, [12], 'the retry is recorded as the retried exit code')
  assert.equal(churn.calls.length, 2, 'exactly one bounded retry')
  assert.deepEqual(churn.calls[0].argv, churn.calls[1].argv, 'the retry re-runs the exact same command')
  assert.ok(!churn.calls[1].argv.includes('-f'), 'the retry never adds -f')
  assert.equal(build.materializedPdf, false, 'a verification build does not materialize its PDF by default')
  assert.equal(await fs.access(path.join(churnDir, 'final.pdf')).then(() => true).catch(() => false), false, 'the run directory is untouched by the verification build')

  // (b) a second nonzero exit still fails closed.
  const failDir = path.join(retryDir, 'double-fail')
  await write(failDir, 'final.tex', '\\documentclass{article}\n\\begin{document}\n\\bibliography{refs}\n\\end{document}\n')
  const doubleFail = fakeCompilingSubprocess({
    exitCodes: [12, 12],
    outdirWrites: [
      { 'final.log': 'first log', 'final.fls': 'INPUT refs.bib\n' },
      { 'final.log': 'second log', 'final.fls': 'INPUT refs.bib\n' },
    ],
  })
  const failed = await lib.helpers.strictTexBuild(retryFs, doubleFail, retryDir, failDir, 'final.tex')
  assert.equal(failed.clean, false, 'a second nonzero exit fails closed')
  assert.equal(failed.exitCode, 12)
  assert.deepEqual(failed.retriedExitCodes, [12], 'the single retry is recorded even though it failed')
  assert.equal(doubleFail.calls.length, 2, 'exactly one retry, never a loop')

  // (c) exit 12 WITHOUT a bibliography declaration is not the churn case: no retry.
  const plainDir = path.join(retryDir, 'no-bib')
  await write(plainDir, 'final.tex', '\\documentclass{article}\n\\begin{document}\nHello \\undefinedcmd.\n\\end{document}\n')
  const plain = fakeCompilingSubprocess({
    exitCodes: [12, 12],
    outdirWrites: [{ 'final.log': 'log', 'final.fls': 'INPUT final.tex\n' }],
  })
  const plainFailed = await lib.helpers.strictTexBuild(retryFs, plain, retryDir, plainDir, 'final.tex')
  assert.equal(plainFailed.clean, false)
  assert.deepEqual(plainFailed.retriedExitCodes, [], 'a non-bibtex exit 12 is not retried')
  assert.equal(plain.calls.length, 1)

  // (d) explicit materialization is what the preview renderer asks for.
  const materializeDir = path.join(retryDir, 'materialize')
  await write(materializeDir, 'final.tex', '\\documentclass{article}\n\\begin{document}\nHi.\n\\end{document}\n')
  const materialize = fakeCompilingSubprocess({
    exitCodes: [0],
    outdirWrites: [{ 'final.log': 'log', 'final.fls': 'INPUT final.tex\n', 'final.pdf': '%PDF materialize' }],
  })
  const materialized = await lib.helpers.strictTexBuild(retryFs, materialize, retryDir, materializeDir, 'final.tex', { materializePdf: true })
  assert.equal(materialized.clean, true)
  assert.equal(materialized.materializedPdf, true, 'the explicit caller gets the PDF in the run dir')
  assert.equal(await fs.readFile(path.join(materializeDir, 'final.pdf'), 'utf8'), '%PDF materialize')
}

// ══════════════════════════════════════════════════════════════════════════
// §10.1 — real latexmk: genuine errors fail closed after the bounded retry,
// a clean build does not retry, and -f is never used.
// ══════════════════════════════════════════════════════════════════════════
{
  const realDir = await makeTemp('autoresearch-exit12-real-')
  const realFs = fakeStrictDirFs()
  const realCalls = []
  const realSubprocess = makeRealSubprocess(realCalls)

  // (a) genuinely broken document WITH a bibliography: first latexmk run exits
  // 12, the one retry also exits 12 → fail closed, no false pass.
  await write(realDir, 'bad.tex', '\\documentclass{article}\n\\begin{document}\nHello \\undefinedcommandhere.\n\\bibliography{refs}\n\\end{document}\n')
  await write(realDir, 'refs.bib', '@article{knuth, author={Donald Knuth}, title={Literate Programming}, journal={The Computer Journal}, year={1984}}\n')
  const broken = await lib.helpers.strictTexBuild(realFs, realSubprocess, realDir, realDir, 'bad.tex')
  assert.equal(broken.clean, false, 'a genuinely broken build cannot pass')
  assert.equal(broken.exitCode, 12)
  assert.deepEqual(broken.retriedExitCodes, [12], 'the bounded retry is recorded in the build record')
  assert.equal(realCalls.length, 2, 'real latexmk: exactly one retry on exit 12')
  for (const call of realCalls) assert.ok(!call.argv.includes('-f'), 'never uses -f')

  // (b) a clean document is not retried and records no retry.
  realCalls.length = 0
  await write(realDir, 'good.tex', '\\documentclass{article}\n\\begin{document}\nClean build.\n\\end{document}\n')
  const good = await lib.helpers.strictTexBuild(realFs, realSubprocess, realDir, realDir, 'good.tex')
  assert.equal(good.clean, true, 'real latexmk clean build must pass: ' + JSON.stringify(good.firstError))
  assert.deepEqual(good.retriedExitCodes, [], 'a clean first build is never retried')
  assert.equal(realCalls.length, 1)
  assert.equal(good.materializedPdf, false)
  assert.equal(await fs.access(path.join(realDir, 'good.pdf')).then(() => true).catch(() => false), false, 'the verification build leaves no product in the source dir')
}

// ══════════════════════════════════════════════════════════════════════════
// Mounted run: §6 acceptance build must not overwrite accepted artifacts,
// §8.2 complete digests, §10.2 drift noise, §10.3 node_transition receipt.
// ══════════════════════════════════════════════════════════════════════════
const baseDir = await makeTemp('autoresearch-acceptance-scratch-')
const fileService = makeFileService(baseDir)
const registered = new Map()
orchestrator.apply({
  get(name) {
    if (name === 'fs') return fileService
    if (name === 'subprocess') return makeRealSubprocess([])
    if (name === 'tools') return { register(definition) { registered.set(definition.name, definition) } }
    return undefined
  },
})
const exec = { agent: { session: { header: { cwd: baseDir, delegationDepth: 0 } } } }
const initRun = registered.get('autoresearch_init_run')
const recordAcceptance = registered.get('autoresearch_record_acceptance')
const texCheck = registered.get('autoresearch_tex_check')
const nodeTransition = registered.get('autoresearch_node_transition')
const renderPreview = registered.get('autoresearch_render_preview')
assert.ok(initRun && recordAcceptance && texCheck && nodeTransition, 'the mounted source registers the lifecycle tools')

{
  const projectId = 'scratch-acc'
  const plan = canonicalPlan({
    projectId,
    projectName: 'Scratch acceptance',
    revision: 1,
    approvedAt: NOW,
    projectContract: {
      goal: 'Prove the verification build never overwrites the accepted artifact.',
      deliverables: ['final.tex', 'final.pdf'],
      acceptance: [criterion('PROJECT-01', 'Complete.')],
      test: '',
      wordBudget: null,
      rebuildable: true,
      diagnosticMappings: [],
    },
    nodes: [
      canonicalNode({
        id: 'integration',
        kind: 'integration',
        roles: ['research_integration_editor', 'research_integration_verifier'],
        expectedOutcome: 'Final.',
        acceptance: [criterion('INT-01', 'Final.')],
        outputContract: { artifactPath: 'final.tex', texMode: 'standalone' },
      }),
    ],
  })
  assert.equal(core.validatePlan(plan).ok, true, 'fixture plan must validate: ' + core.validatePlan(plan).errors?.join('; '))
  const projectDir = path.join(baseDir, '.research-agent', 'projects', projectId)
  await write(projectDir, 'plan.json', JSON.stringify(plan, null, 2) + '\n')
  const state = lib.projectstate.emptyState(plan, 'local')
  await write(projectDir, 'state.json', JSON.stringify(state, null, 2) + '\n')
  const init = await initRun.execute({ projectId, nodeId: 'integration', issueId: 'SCRATCH-INT', issueTitle: 'integration', sourceType: 'local' }, exec)
  assert.equal(init.unbound, false, 'the run must bind to the node contract')
  const runDirAbs = path.join(baseDir, init.runDir)

  const goodTex = '\\documentclass{article}\n\\usepackage{amsmath}\n\\begin{document}\n\\section{Main}\n\\input{context/section}\n\\end{document}\n'
  const brokenTex = '\\documentclass{article}\n\\begin{document}\nBroken \\undefinedcommandhere.\n\\bibliography{refs}\n\\end{document}\n'

  // §10.1 through the mounted tool: tex_check on a genuinely broken bib
  // document returns a failing build record WITH the single recorded retry.
  await write(runDirAbs, 'final.tex', brokenTex)
  await write(runDirAbs, 'refs.bib', '@article{knuth, author={Donald Knuth}, title={LP}, journal={CJ}, year={1984}}\n')
  const brokenCheck = await texCheck.execute({ runDir: init.runDir }, exec)
  assert.equal(brokenCheck.clean, false, 'the broken document fails tex_check')
  assert.equal(brokenCheck.exitCode, 12)
  assert.deepEqual(brokenCheck.retriedExitCodes, [12], 'the mounted tool records the bounded retry')

  // Exercise the supported build route with a transitive, workspace-local input.
  await write(runDirAbs, 'final.tex', goodTex)
  await write(baseDir, 'context/section.tex', '\\input{context/paragraph}\n')
  await write(baseDir, 'context/paragraph.tex', 'The value is $x^2$.\n')
  const firstPreview = await renderPreview.execute({ runDir: init.runDir }, exec)
  assert.equal(firstPreview.ok, true)
  assert.equal(firstPreview.reusedBuild, false)
  assert.equal((await renderPreview.execute({ runDir: init.runDir }, exec)).reusedBuild, true)
  const review = () => recordAcceptance.execute({ runDir: init.runDir, criteria: [{ id: 'INT-01', result: 'PASS' }] }, exec)
  await write(baseDir, 'context/paragraph.tex', 'The value is $x^3$.\n')
  await assert.rejects(review, /TeX build input changed: context\/paragraph\.tex/)
  const secondPreview = await renderPreview.execute({ runDir: init.runDir }, exec)
  assert.equal(secondPreview.reusedBuild, false)
  assert.notEqual(secondPreview.pdfHash, firstPreview.pdfHash)
  await write(runDirAbs, 'final.tex', goodTex.replace('{Main}', '{Updated}'))
  await assert.rejects(review, /TeX build input changed: final\.tex/)
  const thirdPreview = await renderPreview.execute({ runDir: init.runDir }, exec)
  assert.equal(thirdPreview.reusedBuild, false)
  assert.notEqual(thirdPreview.pdfHash, secondPreview.pdfHash)

  const before = {
    pdf: await hashBytes(path.join(runDirAbs, 'final.pdf')),
    record: await hashBytes(path.join(runDirAbs, 'final.autoresearch-build.json')),
    fls: await hashBytes(path.join(runDirAbs, 'final.fls')),
    source: await hashBytes(path.join(runDirAbs, 'final.tex')),
  }

  const accepted = await recordAcceptance.execute({ runDir: init.runDir, criteria: [{ id: 'INT-01', result: 'PASS' }] }, exec)
  assert.equal(accepted.ok, true, 'acceptance must pass: ' + JSON.stringify(accepted.receipt?.warnings))
  const after = {
    pdf: await hashBytes(path.join(runDirAbs, 'final.pdf')),
    record: await hashBytes(path.join(runDirAbs, 'final.autoresearch-build.json')),
    fls: await hashBytes(path.join(runDirAbs, 'final.fls')),
    source: await hashBytes(path.join(runDirAbs, 'final.tex')),
  }
  assert.deepEqual(after, before, 'record_acceptance must not change any accepted run-directory artifact byte (issue §6)')
  assert.equal(await fs.access(path.join(runDirAbs, '.autoresearch-compiler')).then(() => true).catch(() => false), false, 'the scratch build dir is cleaned')

  const onDisk = JSON.parse(await fs.readFile(path.join(runDirAbs, 'acceptance.json'), 'utf8'))
  const receipt = accepted.receipt
  assert.deepEqual(receipt, onDisk, 'the tool returns the complete persisted receipt (issue §8.2)')

  const [build] = receipt.finalBuilds
  assert.equal(receipt.finalBuilds.length, 1)
  assert.deepEqual(build, thirdPreview.build)
  assert.equal(build.sourcePath, 'final.tex')
  assert.equal(build.inputs.find((input) => input.path === 'final.tex').hash, before.source)
  assert.equal(build.flsPath, 'final.fls')
  assert.equal(build.flsHash, before.fls, 'finalBuild.flsHash is the coordinator recorder files hash')
  assert.equal(build.pdfPath, 'final.pdf')
  assert.equal(build.pdfHash, before.pdf, 'finalBuild.pdfHash is the coordinator PDF hash, not the verifier output')
  // … and verificationBuild separately records the tool's own scratch build.
  assert.ok(receipt.verificationBuild, 'the receipt carries a verificationBuild record')
  assert.equal(receipt.verificationBuild.exitCode, 0)
  assert.equal(receipt.verificationBuild.pdfHash, receipt.tex.pdfHash, 'verificationBuild.pdfHash is the scratch build output')
  assert.equal(receipt.verificationBuild.sourceDateEpoch, build.sourceDateEpoch)
  assert.equal(receipt.verificationBuild.retriedExitCodes, undefined, 'a clean first build retries nothing')

  // §8.2: every primary digest in the returned record is complete and equal
  // to the persisted value — no truncated identifier anywhere.
  const fullDigests = {
    receiptHash: receipt.receiptHash,
    outputHash: receipt.outputHash,
    'artifact.sha256': receipt.artifact.sha256,
    'finalBuild.sourceHash': build.inputs.find((input) => input.path === 'final.tex').hash,
    'finalBuild.flsHash': build.flsHash,
    'finalBuild.pdfHash': build.pdfHash,
    'verificationBuild.logHash': receipt.verificationBuild.logHash,
    'verificationBuild.flsHash': receipt.verificationBuild.flsHash,
    'verificationBuild.pdfHash': receipt.verificationBuild.pdfHash,
  }
  for (const [label, value] of Object.entries(fullDigests)) assert.ok(isHex64(value), label + ' must be a complete 64-hex digest, got ' + JSON.stringify(value))
  assert.equal(receipt.receiptHash, onDisk.receiptHash, 'the primary receipt hash is the on-disk value')
  assert.ok(isHex64(receipt.artifact.sha256) && receipt.artifact.sha256 === before.source)

  // finalize's rebuildable re-hash semantics still hold against the receipt.
  const specs = ['final.tex', 'final.pdf'].map((entry) => core.parseDeliverableSpec(entry))
  assert.ok(specs.every((spec) => spec.ok), 'deliverable specs parse')
  const publishSet = await lib.helpers.computePublishSet({
    fops: fileService,
    baseDir,
    runDirAbs,
    nodeRunDirs: [],
    isTex: true,
    deliverableSpecs: specs,
    rebuildable: true,
    diagnosticMappings: [],
    acceptance: receipt,
  })
  assert.equal(publishSet.ok, true, 'rebuildable publish set must pass against the receipt: ' + publishSet.errors?.join('; '))
  assert.equal(publishSet.entries.find((entry) => entry.destinationPath === 'final.pdf')?.hash, before.pdf)
  assert.equal(publishSet.entries.find((entry) => entry.destinationPath === 'context/paragraph.tex')?.sourcePath, 'context/paragraph.tex')

  // §10.2: rebuilding through tex_check with an EMPTY declared list records
  // the derived list once and emits no per-item drift noise.
  const quietCheck = await texCheck.execute({ runDir: init.runDir }, exec)
  assert.equal(quietCheck.clean, true, 'clean build under tex_check')
  assert.deepEqual(quietCheck.warnings, [], 'an empty contract declared list produces no drift warnings')
  assert.ok(quietCheck.derivedDeclared?.packages?.includes('amsmath'), 'the scanner-derived declared list is recorded once: ' + JSON.stringify(quietCheck.derivedDeclared))
  // §8.2: tex_check's own build record also carries complete digests.
  for (const key of ['logHash', 'flsHash', 'pdfHash']) assert.ok(isHex64(quietCheck[key]), 'tex_check.' + key + ' must be a complete 64-hex digest, got ' + JSON.stringify(quietCheck[key]))
  // A non-empty declared category still warns when it changes.
  const driftCheck = await texCheck.execute({
    runDir: init.runDir,
    declared: { packages: ['ghostpkg'], macros: [], inputs: [], graphics: [], bibliographies: [] },
  }, exec)
  assert.equal(driftCheck.clean, true, 'drift is a warning, never a failure')
  assert.equal(driftCheck.warnings.length, 2, 'only the non-empty package category drifts: ' + JSON.stringify(driftCheck.warnings))
  assert.ok(driftCheck.warnings.every((warning) => warning.includes('package')), 'empty categories stay quiet: ' + JSON.stringify(driftCheck.warnings))
  assert.ok(driftCheck.warnings.some((warning) => warning.includes('amsmath')), 'used-but-not-declared package warns')
  assert.ok(driftCheck.warnings.some((warning) => warning.includes('ghostpkg')), 'declared-but-unused package warns')

  // §10.3: node_transition no longer accepts a receipt object, and even a
  // caller that passes one cannot write a non-canonical journal field.
  const transitions = await nodeTransition.execute({ projectId, nodeId: 'integration', transition: 'claim', receipt: { acceptanceHash: 'deadbeef', evil: true } }, exec)
  assert.equal(transitions.ok, true, 'the claim transition still succeeds')
  const journal = JSON.parse(await fs.readFile(path.join(projectDir, 'state.json'), 'utf8'))
  assert.equal(Object.hasOwn(journal.nodes.integration, 'receipt'), false, 'node_transition must not write a receipt object onto the journal node')
  assert.ok(Array.isArray(journal.nodes.integration.receipts), 'the canonical receipts string array stays the journal field')
  assert.equal(core.validateRecord(journal).ok, true, 'the journal stays canonical after node_transition: ' + core.validateRecord(journal).errors?.join('; '))
  const nodeTransitionSchema = core.generateToolSchemas().autoresearch_node_transition
  assert.equal(Object.hasOwn(nodeTransitionSchema.properties, 'receipt'), false, 'the generated tool schema has no receipt parameter')
  assert.equal(Object.hasOwn(core.TOOL_SCHEMA_OPEN_PATH_ALLOWLIST, 'autoresearch_node_transition.receipt'), false, 'the open-object allowlist entry is gone with the parameter')
  assert.match(nodeTransition.description ?? '', /autoresearch_close_node/, 'the tool description points to the completion entry point')

  // …and a post-acceptance change of the accepted PDF is still detected by
  // the rebuildable re-hash (finalize semantics are unchanged by the split).
  const coordinatorPdfBytes = await fs.readFile(path.join(runDirAbs, 'final.pdf'))
  await write(runDirAbs, 'final.pdf', Buffer.from('%PDF tampered after acceptance\n'))
  const staleSet = await lib.helpers.computePublishSet({
    fops: fileService,
    baseDir,
    runDirAbs,
    nodeRunDirs: [],
    isTex: true,
    deliverableSpecs: specs,
    rebuildable: true,
    diagnosticMappings: [],
    acceptance: receipt,
  })
  assert.equal(staleSet.ok, false, 'a changed accepted artifact must fail rebuildable re-hash')
  assert.ok(staleSet.errors.some((entry) => entry.includes('finalBuild record is stale: pdfPath final.pdf')), 'the stale re-hash names the pdf: ' + staleSet.errors.join('; '))
  await write(runDirAbs, 'final.pdf', coordinatorPdfBytes)
  assert.equal(await hashBytes(path.join(runDirAbs, 'final.pdf')), before.pdf, 'the accepted PDF bytes are restorable (the stale check above compared exactly these bytes)')
}

for (const dir of tempRoots) await fs.rm(dir, { recursive: true, force: true })
console.log('acceptance-scratch tests passed')
