// Compatibility-gate regression: scripts/verify-dsh-compat.mjs must catch a
// changed installed DSH surface, and scripts/install-preset.mjs must refuse to
// deploy against it unless explicitly overridden.
//
// The defect these pin: DSH 0.2.1-rc.5 removed `toolFilter`/`backgroundMode`
// from the subagent tool Config and replaced `SubagentRuntime.start()` with
// `startActivation()`. File copying still succeeded, so the preset "installed"
// and then failed to mount — an upgrade is only safe if the install boundary
// verifies the surface it is about to depend on.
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
import { findRc2Anchor } from './helpers/rc2-anchor.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const { anchor, version } = findRc2Anchor()
assert.match(version, /^0\.2\.1/, 'the compatibility gate targets the tested 0.2.1 line, got ' + version)

const work = await fs.mkdtemp(path.join(os.tmpdir(), 'autoresearch-compat-gate-'))

const runGate = (args) => spawnSync(process.execPath, [path.join(root, 'scripts', 'verify-dsh-compat.mjs'), ...args], {
  cwd: root,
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

try {
  // ── A. current checkout: every check except the known pending source port ──
  // The gate fails closed on exactly the surface the source still calls; a
  // component landing its port flips this assertion green without editing it.
  const realRun = runGate(['--json'])
  const real = parseGate(realRun, 'real checkout')
  assert.equal(real.dshVersion, version, 'the gate must verify the installed harness, not the workspace dependency')
  assert.ok(real.anchor && path.resolve(real.anchor) === path.resolve(anchor), 'the gate must anchor on the resolved installation')
  assert.match(real.surfaceDigest, /^[0-9a-f]{64}$/, 'the gate must digest the installed surface it verified')
  assert.ok(real.resolvedVia, 'the gate must report how the installation was resolved')
  assert.equal(real.testedDsh, version, 'the bundle must declare the runtime its surface was tested on')
  assert.equal(real.testedDshMatchesInstalled, true, 'the declared tested runtime must match the installed one')

  const orchestratorSource = await fs.readFile(path.join(root, 'src', 'research-orchestrator.mjs'), 'utf8')
  const checks = new Map(real.checks.map((check) => [check.id, check]))
  for (const id of ['composition', 'packages', 'config', 'custom-rows', 'js-expressions', 'declaration', 'services', 'tool-schemas']) {
    assert.equal(checks.get(id)?.ok, true, 'check "' + id + '" must pass against the real tree: '
      + JSON.stringify(real.failures.filter((failure) => failure.check === id)))
  }
  // Coherence controls for the two bugs the Lead caught in review: the
  // declaration carries the SAME `!!js` expressions under its own marker, and
  // the shipped plan-mode row is an explicitly reviewed unverifiable config.
  assert.ok(checks.get('js-expressions')?.expressions > 0, 'js-expressions must compare a non-empty expression set')
  assert.ok(real.unverifiable.some((entry) => entry.check === 'config' && entry.row === 'plan-mode'),
    'the plan-mode plugin exports no Config; it must be reported as explicit unverifiable, not passed silently')
  // Runtime-private (not public) provider-map reads are reported explicitly
  // rather than certified — asserted only while the source still performs them.
  if (/\bweb\.searchProviders\b/.test(orchestratorSource)) {
    assert.ok(real.unverifiable.some((entry) => entry.check === 'service-methods' && entry.row === 'web.searchProviders'),
      'the runtime-private web provider map read must be stated explicitly')
  }

  // The currently-known pending drift: rc.5 removed `SubagentRuntime.start`;
  // the subagent-port workstream replaces the call. Derive the expectation from
  // the source so this assertion flips as soon as the port lands.
  const pendingFailures = []
  if (/subagents\.start\s*\(/.test(orchestratorSource)) pendingFailures.push('subagents.start')
  assert.deepEqual(real.failures.map((failure) => failure.row).sort(), pendingFailures.sort(),
    'the gate must flag exactly the removed service surface the source still calls: ' + JSON.stringify(real.failures))
  assert.equal(realRun.status, pendingFailures.length > 0 ? 1 : 0, 'the gate exit code must follow its findings')
  assert.equal(real.ok, pendingFailures.length === 0)
  if (pendingFailures.length > 0) assert.equal(checks.get('service-methods')?.ok, false)

  // ── B. negative control: a renamed Config key is caught BY NAME ────────────
  // Also mutates one `!!js` expression so the js-expression self-test cannot
  // silently regress (the declaration must no longer match the composition).
  const scratch = await makeScratchCheckout('scratch-drift', (composition) => {
    const renamed = composition.replace('sampleOverCapGlobResults: false', 'sampleOverCapGlobResult: false')
    return renamed.replace("disabled: !!js process.platform === 'win32'", "disabled: !!js process.platform === 'kfreebsd'")
  })
  const driftRun = runGate(['--root', scratch, '--json'])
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
  const invalidRun = runGate(['--json', '--src', invalidSrc])
  const invalid = parseGate(invalidRun, 'removed-method fixture')
  assert.equal(invalidRun.status, 1, 'a call to a removed service method must fail the gate')
  assert.ok(invalid.failures.some((failure) => failure.check === 'service-methods' && failure.row === 'subagents.start'),
    'the service-surface check must name the removed method: ' + JSON.stringify(invalid.failures))

  const validSrc = path.join(work, 'src-installed-method')
  await fs.mkdir(validSrc, { recursive: true })
  await fs.writeFile(path.join(validSrc, 'probe.mjs'), 'const subagents = ctx.get(\'subagents\')\nexport function go() { return subagents.startActivation({ provider: \'spawn\' }) }\n')
  const validRun = runGate(['--json', '--src', validSrc])
  const valid = parseGate(validRun, 'installed-method fixture')
  assert.equal(valid.failures.length, 0, 'the installed replacement method must verify cleanly: ' + JSON.stringify(valid.failures))
  assert.equal(validRun.status, 0)

  // ── D. installer refuses a drifting checkout BEFORE touching the target ───
  const refuseTarget = path.join(work, 'install-refused', 'research')
  const refuse = runInstaller(scratch, refuseTarget, [])
  assert.notEqual(refuse.status, 0, 'the installer must refuse a checkout the gate rejects')
  assert.match(refuse.stderr, /DSH compatibility check FAILED/, 'the refusal must say the compatibility check failed: ' + refuse.stderr)
  assert.match(refuse.stderr, /tool-fs-search/, 'the refusal must name the failing row')
  assert.match(refuse.stderr, /sampleOverCapGlobResult/, 'the refusal must name the unsupported key')
  assert.match(refuse.stderr, /--force-accept/, 'the refusal must name the explicit override')
  await assert.rejects(fs.access(refuseTarget), 'a refused install must not create or clean the target')

  // ── E. --force-accept installs and RECORDS the acceptance ─────────────────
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
