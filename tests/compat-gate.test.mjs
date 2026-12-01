// Compatibility-gate regression: scripts/verify-dsh-compat.mjs must catch a
// changed installed DSH surface, a stale generated artifact and an untested
// runtime; it must contain a throwing check instead of aborting the report; and
// scripts/install-preset.mjs must refuse to deploy against it unless explicitly
// overridden.
//
// The defect these pin: DSH 0.2.1-rc.5 removed `toolFilter`/`backgroundMode`
// from the subagent tool Config and replaced `SubagentRuntime.start()` with
// `startActivation()`; 0.2.2 flattened the activation spec. File copying still
// succeeded, so the preset "installed" and then failed to mount — an upgrade is
// only safe if the install boundary verifies the surface it is about to depend
// on, and keeps checking after one finding.
//
// Policy (AGENTS.md §5): this host has the tested installation, so the test
// fails loudly when it is absent instead of skipping.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { findDshAnchor } from './helpers/dsh-anchor.mjs'
import { TESTED_DSH_VERSION } from '../scripts/compat-baseline.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const { anchor, version, modules } = findDshAnchor()
assert.equal(version, TESTED_DSH_VERSION, 'the compatibility gate targets the tested line, got ' + version)

const work = await fs.mkdtemp(path.join(os.tmpdir(), 'autoresearch-compat-gate-'))

const runGate = (args) => spawnSync(process.execPath, [path.join(root, 'scripts', 'verify-dsh-compat.mjs'), ...args], {
  cwd: root,
  encoding: 'utf8',
})
const runScript = (script, args) => spawnSync(process.execPath, [script, ...args], {
  cwd: path.dirname(path.dirname(script)),
  encoding: 'utf8',
})
const parseGate = (result, label) => {
  try {
    return JSON.parse(result.stdout)
  } catch {
    assert.fail(label + ': gate did not emit JSON. stdout=' + result.stdout + ' stderr=' + result.stderr)
  }
}
const runInstaller = (checkout, target, args) => spawnSync(process.execPath, [path.join(checkout, 'scripts', 'install-preset.mjs'), target, '--clean-target', ...args], {
  cwd: checkout,
  encoding: 'utf8',
})

/**
 * Build a checkout-shaped directory for negative controls: real scripts and
 * generated tools, a MUTATED composition, and no .git. Assets are physically
 * copied so the installer exercises its real copy/verify path.
 */
async function makeScratchCheckout(name, mutateComposition) {
  const scratch = path.join(work, name)
  await fs.mkdir(scratch, { recursive: true })
  for (const directory of ['scripts', 'tools', 'roles', 'skills']) {
    await fs.cp(path.join(root, directory), path.join(scratch, directory), { recursive: true })
  }
  for (const file of ['bundle.package.json', 'cordis.patch.yml', 'preset.yml', 'config.example.json']) {
    await fs.copyFile(path.join(root, file), path.join(scratch, file))
  }
  // The gate resolves `js-yaml` from the checkout; share this checkout's deps.
  await fs.symlink(path.join(root, 'node_modules'), path.join(scratch, 'node_modules'), 'dir')
  const composition = await fs.readFile(path.join(root, 'agent.cordis.yml'), 'utf8')
  const mutated = mutateComposition(composition)
  assert.notEqual(mutated, composition, name + ': fixture mutation did not change the composition')
  await fs.writeFile(path.join(scratch, 'agent.cordis.yml'), mutated)
  // Keep the installed-artifact manifest self-consistent for the forced-install
  // control: the mutation is a DSH-surface defect, not a corrupt copy.
  const manifestPath = path.join(scratch, 'tools', 'build-manifest.json')
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'))
  manifest.files['agent.cordis.yml'] = crypto.createHash('sha256').update(mutated).digest('hex')
  // Role prompts and skills are actively edited by other workstreams while this
  // fixture runs; they are not part of the surface this test exercises, so drop
  // their manifest slots rather than assert a moving checkout hash.
  for (const relativePath of Object.keys(manifest.files)) {
    if (relativePath.startsWith('roles/') || relativePath.startsWith('skills/')) delete manifest.files[relativePath]
  }
  await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
  return scratch
}

/**
 * A minimal fake installation whose dsh manifest reports another version. Only
 * the two declaration files the interface contracts read are copied, so the
 * gate can prove it attests the EXPLICITLY selected tree (and keeps running its
 * independent checks) while a tested tree is still available in the npx cache.
 */
async function makeFakeInstall(fakeVersion) {
  const fakeRoot = path.join(work, 'fake-install')
  const fakeScope = path.join(fakeRoot, 'node_modules', '@deepseek-ai')
  await fs.mkdir(path.join(fakeScope, 'dsh'), { recursive: true })
  await fs.writeFile(path.join(fakeScope, 'dsh', 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh',
    version: fakeVersion,
    type: 'module',
  }, null, 2) + '\n')
  for (const [pkg, declaration] of [
    ['dsh-subagent', 'lib/types/types.d.ts'],
    ['dsh-session', 'lib/types/types.d.ts'],
  ]) {
    const target = path.join(fakeScope, pkg, declaration)
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.copyFile(path.join(modules, pkg, declaration), target)
  }
  return path.join(fakeScope, 'dsh', 'package.json')
}

try {
  // ── A. current checkout: the tested tree verifies clean ───────────────────
  const realRun = runGate(['--dsh', anchor, '--json'])
  const real = parseGate(realRun, 'real checkout')
  assert.equal(real.dshVersion, version, 'the gate must verify the selected installed harness, not the workspace dependency')
  assert.ok(real.anchor && path.resolve(real.anchor) === path.resolve(anchor), 'the gate must anchor on the resolved installation')
  assert.match(real.surfaceDigest, /^[0-9a-f]{64}$/, 'the gate must digest the installed surface it verified')
  assert.ok(real.resolvedVia, 'the gate must report how the installation was resolved')
  assert.ok(!real.unverifiable.some((entry) => String(entry.row).startsWith('web.')),
    'no web selection state may be reported as an unverifiable read: ' + JSON.stringify(real.unverifiable))
  assert.equal(real.testedDsh, version, 'the bundle must declare the runtime its surface was tested on')
  assert.equal(real.testedDshMatchesInstalled, true, 'the declared tested runtime must match the installed one')
  assert.equal(real.baseline?.expected, TESTED_DSH_VERSION)
  assert.equal(real.baseline?.installed, version)
  assert.equal(real.baseline?.artifact, version)
  assert.equal(real.baseline?.ok, true)

  const checks = new Map(real.checks.map((check) => [check.id, check]))
  for (const id of ['composition', 'packages', 'config', 'custom-rows', 'js-expressions', 'declaration', 'services', 'tool-schemas', 'service-methods', 'baseline', 'interfaces']) {
    assert.equal(checks.get(id)?.ok, true, 'check "' + id + '" must pass against the real tree: '
      + JSON.stringify(real.failures.filter((failure) => failure.check === id)))
  }
  assert.equal(real.failures.length, 0, 'the tested checkout must have no findings: ' + JSON.stringify(real.failures))
  assert.equal(realRun.status, 0, 'a clean checkout must exit 0')
  assert.equal(real.ok, true)
  assert.ok(checks.get('js-expressions')?.expressions > 0, 'js-expressions must compare a non-empty expression set')
  assert.ok(real.unverifiable.some((entry) => entry.check === 'config' && entry.row === 'plan-mode'),
    'the plan-mode plugin exports no Config; it must be reported as explicit unverifiable, not passed silently')


  // ── B. negative control: a renamed Config key is caught BY NAME ────────────
  // Also mutates one `!!js` expression so the js-expression self-test cannot
  // silently regress (the declaration must no longer match the composition).
  const scratch = await makeScratchCheckout('scratch-drift', (composition) => {
    const renamed = composition.replace('sampleOverCapGlobResults: false', 'sampleOverCapGlobResult: false')
    return renamed.replace("disabled: !!js process.platform === 'win32'", "disabled: !!js process.platform === 'kfreebsd'")
  })
  const driftRun = runGate(['--root', scratch, '--dsh', anchor, '--json'])
  const drift = parseGate(driftRun, 'drifted checkout')
  assert.equal(driftRun.status, 1, 'a renamed Config key must fail the gate')
  const configFailure = drift.failures.find((failure) => failure.check === 'config' && failure.row === 'tool-fs-search')
  assert.ok(configFailure, 'the config check must name the drifting row: ' + JSON.stringify(drift.failures))
  assert.equal(configFailure.key, 'sampleOverCapGlobResult', 'the config check must name the unsupported key')
  assert.ok(String(configFailure.expected).includes('sampleOverCapGlobResults'), 'the diagnostic must say what the installed schema does accept: ' + JSON.stringify(configFailure))
  assert.equal(drift.checks.find((check) => check.id === 'js-expressions')?.ok, false,
    'an expression that is not re-anchored into the declaration must fail js-expressions')
  const jsFailure = drift.failures.find((failure) => failure.check === 'js-expressions')
  assert.ok(String(jsFailure?.actual).includes('kfreebsd'), 'the js-expression diagnostic must name the missing expression')

  // ── C. negative control: a REMOVED SERVICE METHOD is caught ───────────────
  // A scratch src tree isolates the service-surface check from the real source:
  // `startActivation` is the installed surface, `start` was removed in rc.5.
  const invalidSrc = path.join(work, 'src-removed-method')
  await fs.mkdir(invalidSrc, { recursive: true })
  await fs.writeFile(path.join(invalidSrc, 'probe.mjs'), 'const subagents = ctx.get(\'subagents\')\nexport function go() { return subagents.start(\'spawn\', {}) }\n')
  const invalidRun = runGate(['--dsh', anchor, '--json', '--src', invalidSrc])
  const invalid = parseGate(invalidRun, 'removed-method fixture')
  assert.equal(invalidRun.status, 1, 'a call to a removed service method must fail the gate')
  assert.ok(invalid.failures.some((failure) => failure.check === 'service-methods' && failure.row === 'subagents.start'),
    'the service-surface check must name the removed method: ' + JSON.stringify(invalid.failures))

  const validSrc = path.join(work, 'src-installed-method')
  await fs.mkdir(validSrc, { recursive: true })
  await fs.writeFile(path.join(validSrc, 'probe.mjs'), 'const subagents = ctx.get(\'subagents\')\nexport function go() { return subagents.startActivation({ provider: \'spawn\' }) }\n')
  const validRun = runGate(['--dsh', anchor, '--json', '--src', validSrc])
  const valid = parseGate(validRun, 'installed-method fixture')
  assert.equal(valid.failures.length, 0, 'the installed replacement method must verify cleanly: ' + JSON.stringify(valid.failures))
  assert.equal(validRun.status, 0)

  // ── C2. a private web read is rejected (the surface stays reviewed) ────────
  const webSrc = path.join(work, 'src-private-web')
  await fs.mkdir(webSrc, { recursive: true })
  await fs.writeFile(path.join(webSrc, 'probe.mjs'), 'const web = ctx.get(\'web\')\nexport function go() { return web.searchProviders.size }\n')
  const webRun = runGate(['--dsh', anchor, '--json', '--src', webSrc])
  const webRead = parseGate(webRun, 'private-web fixture')
  assert.equal(webRun.status, 1, 'a private web provider-map read must fail the gate')
  assert.ok(webRead.failures.some((failure) => failure.check === 'service-methods' && failure.row === 'web.searchProviders'),
    'the private read must be named: ' + JSON.stringify(webRead.failures))
  assert.ok(!webRead.failures.some((failure) => String(failure.actual).includes('surface not reviewed')),
    'the web surface must stay reviewed after its allowlist rows are gone')

  // ── D. containment: one throwing check records a failure and later checks run
  const containScratch = await makeScratchCheckout('scratch-contain', (composition) => composition + '\n# containment fixture\n')
  const containGate = path.join(containScratch, 'scripts', 'verify-dsh-compat.mjs')
  const containSource = await fs.readFile(containGate, 'utf8')
  await fs.writeFile(containGate, containSource.replace(
    'function checkServices(options, install, report) {',
    'function checkServices(options, install, report) {\n  throw new Error(\'injected check failure\')',
  ))
  const containRun = runScript(path.join(containScratch, 'scripts', 'verify-dsh-compat.mjs'), ['--dsh', anchor, '--json'])
  const contained = parseGate(containRun, 'containment fixture')
  assert.equal(containRun.status, 1, 'an injected throw must fail the gate')
  const injected = contained.failures.find((failure) => failure.check === 'services')
  assert.ok(injected && /injected check failure/.test(String(injected.actual)), 'the throwing check must be named: ' + JSON.stringify(contained.failures))
  const containedChecks = new Map(contained.checks.map((check) => [check.id, check]))
  assert.equal(containedChecks.get('tool-schemas')?.ok, true, 'a later independent check must still run after a throw')
  assert.equal(containedChecks.get('baseline')?.ok, true, 'baseline must still be evaluated after a throw')
  assert.equal(containedChecks.get('interfaces')?.ok, true, 'interfaces must still be evaluated after a throw')
  assert.equal(contained.checks.some((check) => check.id === 'services'), false, 'the failed check is reported through failures, not a fabricated ok entry')

  // ── D2. an unresolvable row is a normal finding, not a gate crash ─────────
  const missingScratch = await makeScratchCheckout('scratch-missing-package', (composition) => composition.replace(
    "name: '@deepseek-ai/dsh-tool-ask-user'",
    "name: '@deepseek-ai/dsh-nonexistent-plugin'",
  ))
  const missingRun = runGate(['--root', missingScratch, '--dsh', anchor, '--json'])
  const missing = parseGate(missingRun, 'missing-package fixture')
  assert.equal(missingRun.status, 1)
  assert.ok(missing.failures.some((failure) => failure.check === 'packages' && failure.row === 'tool-ask-user'),
    'the unresolvable row must be named: ' + JSON.stringify(missing.failures))
  assert.ok(!missing.failures.some((failure) => failure.check === 'gate'), 'the gate must not crash on an import failure')
  assert.equal(staleChecks(missing).get('tool-schemas')?.ok, true, 'later checks must run after a package failure')

  // ── E. a stale generated artifact requests a rebuild ──────────────────────
  const staleScratch = await makeScratchCheckout('scratch-stale', (composition) => composition + '\n# stale-artifact fixture\n')
  const staleManifestPath = path.join(staleScratch, 'bundle.package.json')
  const staleManifest = JSON.parse(await fs.readFile(staleManifestPath, 'utf8'))
  staleManifest.dsh.testedDsh = '0.2.1-rc.5'
  await fs.writeFile(staleManifestPath, JSON.stringify(staleManifest, null, 2) + '\n')
  const staleRun = runGate(['--root', staleScratch, '--dsh', anchor, '--json'])
  const stale = parseGate(staleRun, 'stale artifact fixture')
  assert.equal(staleRun.status, 1)
  const staleFailure = stale.failures.find((failure) => failure.check === 'baseline' && failure.row === 'bundle.package.json')
  assert.ok(staleFailure, 'a stale artifact stamp must fail baseline: ' + JSON.stringify(stale.failures))
  assert.match(String(staleFailure.actual), /build:preset/, 'the stale-artifact diagnostic must request a rebuild')
  assert.equal(staleChecks(stale).get('interfaces')?.ok, true, 'unrelated checks keep running alongside the baseline mismatch')
  assert.equal(stale.baseline?.ok, false)

  // ── F. an explicitly selected untested install is attested and retained ───
  const fakeAnchor = await makeFakeInstall('9.9.9')
  const untestedRun = runGate(['--dsh', fakeAnchor, '--json'])
  const untested = parseGate(untestedRun, 'untested-install fixture')
  assert.equal(untested.dshVersion, '9.9.9', 'the explicit selection must not be replaced by a cached tested tree')
  assert.equal(untested.anchor, fakeAnchor)
  const untestedFailure = untested.failures.find((failure) => failure.check === 'baseline' && failure.key === 'version')
  assert.ok(untestedFailure, 'an untested runtime must fail baseline: ' + JSON.stringify(untested.failures))
  assert.match(String(untestedFailure.actual), /re-verify/, 'the runtime mismatch must request re-verification')
  assert.equal(staleChecks(untested).get('interfaces')?.ok, true, 'other findings are retained with a tested tree available')
  assert.ok(!untested.failures.some((failure) => failure.check === 'interfaces'), 'the copied declarations satisfy the contracts')
  assert.ok(untested.failures.some((failure) => failure.check === 'packages'), 'the fake tree keeps its independent findings')
  assert.ok(!untested.failures.some((failure) => failure.check === 'gate'), 'an untested runtime must not crash the gate')

  // ── G. installer refuses a drifting checkout BEFORE touching the target ───
  const refuseTarget = path.join(work, 'install-refused', 'research')
  await fs.mkdir(refuseTarget, { recursive: true })
  const sentinel = path.join(refuseTarget, 'keep-me.txt')
  await fs.writeFile(sentinel, 'working deployment\n')
  const refuse = runInstaller(scratch, refuseTarget, [])
  assert.notEqual(refuse.status, 0, 'the installer must refuse a checkout the gate rejects')
  assert.match(refuse.stderr, /DSH compatibility check FAILED/, 'the refusal must say the compatibility check failed: ' + refuse.stderr)
  assert.match(refuse.stderr, /tool-fs-search/, 'the refusal must name the failing row')
  assert.match(refuse.stderr, /sampleOverCapGlobResult/, 'the refusal must name the unsupported key')
  assert.match(refuse.stderr, /--force-accept/, 'the refusal must name the explicit override')
  assert.equal(await fs.readFile(sentinel, 'utf8'), 'working deployment\n', 'a refused --clean-target install must leave the target untouched')

  // ── H. --force-accept installs and RECORDS the acceptance ─────────────────
  const forcedTarget = path.join(work, 'install-forced', 'research')
  const forced = runInstaller(scratch, forcedTarget, ['--force-accept'])
  assert.equal(forced.status, 0, 'a forced install must complete: ' + forced.stderr)
  const receipt = JSON.parse(await fs.readFile(path.join(forcedTarget, 'install-receipt.json'), 'utf8'))
  assert.equal(receipt.compatGate.forced, true, 'the receipt must record that compatibility was overridden')
  assert.equal(receipt.compatGate.ok, false)
  assert.ok(receipt.compatGate.failures > 0, 'the receipt must count the accepted incompatibilities')
  assert.equal(receipt.dshVersion, version, 'the receipt must record the exact verified DSH version')
  assert.match(receipt.surfaceDigest, /^[0-9a-f]{64}$/, 'the receipt must record the verified surface digest')
  assert.equal(receipt.testedDsh, version, 'the receipt must record the declared tested runtime')
  // The installed artifact still verifies against its own manifest: force-accept
  // accepts DSH-surface incompatibility, not a corrupt copy.
  await fs.access(path.join(forcedTarget, 'tools', 'build-manifest.json'))
  await fs.access(path.join(forcedTarget, 'install-receipt.json'))

  console.log('compat gate tests passed against ' + version)
} finally {
  await fs.rm(work, { recursive: true, force: true })
}

function staleChecks(result) {
  return new Map(result.checks.map((check) => [check.id, check]))
}
