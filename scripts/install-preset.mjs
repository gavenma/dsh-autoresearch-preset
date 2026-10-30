#!/usr/bin/env node
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// Identity hashing must not depend on locale. `localeCompare` collates by
// language rules (punctuation weight, case folding) whose implementation varies
// with the ICU data shipped by the Node release, so the same tree could hash to
// a different generation on Node 20 than on Node 24 — silently re-identifying
// the build and stranding the previous generation's bundles. Compare by UTF-16
// code unit instead: total, locale-free, and identical everywhere.
const byCodeUnit = (left, right) => (left < right ? -1 : left > right ? 1 : 0)

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
// Flags that consume the next argument, so their value is never the destination.
const valueFlags = new Set(['--register', '--dsh'])
const destination = argv.find((arg, index) => !arg.startsWith('-') && !valueFlags.has(argv[index - 1]))
const replaceConfig = argv.includes('--replace-config')
const cleanTarget = argv.includes('--clean-target')
const forceAccept = argv.includes('--force-accept')
// `--register <profile>` (repeatable): add this bundle to a DSH profile through
// the supported `dsh plugin` path. Omitted means copy-only, and the run says so.
const registerProfiles = []
for (let index = 0; index < argv.length; index += 1) {
  if (argv[index] === '--register') {
    const name = argv[index + 1]
    if (!name || name.startsWith('-')) {
      console.error('--register needs a profile name (for example: --register web)')
      process.exit(2)
    }
    registerProfiles.push(name)
    index += 1
  }
}
// `--dsh <path>`: installed DSH tree handed to the compatibility gate when it is
// not discoverable through DSH_INSTALL_ANCHOR, PATH, or the npx cache.
const dshOptionIndex = argv.indexOf('--dsh')
const dshOption = dshOptionIndex >= 0 ? argv[dshOptionIndex + 1] : null
if (dshOptionIndex >= 0 && (!dshOption || dshOption.startsWith('-'))) {
  console.error('--dsh needs the path of an installed @deepseek-ai/dsh package.json or tree')
  process.exit(2)
}

if (!destination) {
  console.error('Usage: node scripts/install-preset.mjs <DSH_HOME/.agent-presets/research> [--replace-config] [--clean-target] [--register <profile>]... [--force-accept] [--dsh <path>]')
  process.exit(2)
}

// ── compatibility gate: refuse BEFORE touching the target ───────────────────
// Copying files always succeeds; the preset breaks at MOUNT time when the
// installed DSH changed a plugin Config schema or service surface under us. The
// gate validates this checkout's composition + generated artifacts against the
// installed tree's own declarations and fails closed. It runs before --clean-target
// so a refused install cannot destroy a working deployment. --force-accept is
// the explicit override, recorded in the receipt.
const gateScript = path.join(root, 'scripts', 'verify-dsh-compat.mjs')
const gateArgs = [gateScript, '--json']
if (dshOption) gateArgs.push('--dsh', dshOption)
const gateRun = spawnSync(process.execPath, gateArgs, { cwd: root, encoding: 'utf8' })
let compatReport = null
try {
  compatReport = JSON.parse(gateRun.stdout)
} catch { /* a crashed gate is reported through its stderr below */ }
const compatOk = gateRun.status === 0 && compatReport?.ok === true
if (!compatOk && !forceAccept) {
  console.error('DSH compatibility check FAILED against ' + (compatReport?.dshVersion ?? 'an unresolved DSH installation') + ' — refusing to install this preset.')
  const failures = Array.isArray(compatReport?.failures) && compatReport.failures.length > 0
    ? compatReport.failures
    : [{ check: 'gate', row: null, key: null, expected: 'a completed compatibility report', actual: (gateRun.stderr || gateRun.stdout || 'the compatibility gate produced no report').trim().slice(0, 4000) }]
  for (const failure of failures) {
    console.error('  - ' + [failure.check, failure.row === null || failure.row === undefined ? null : 'row=' + failure.row, failure.key === null || failure.key === undefined ? null : 'key=' + failure.key, 'expected=' + JSON.stringify(failure.expected), 'actual=' + JSON.stringify(failure.actual)].filter(Boolean).join(' '))
  }
  console.error('Fix the incompatibilities above, or re-run with --force-accept to install anyway (recorded in install-receipt.json).')
  process.exit(1)
}
if (!compatOk) {
  console.warn('--force-accept: installing despite a failed DSH compatibility check; '
    + (compatReport?.failures?.length ?? 0) + ' incompatibility(ies) recorded in install-receipt.json.')
}

const target = path.resolve(destination)
const installedConfigPath = path.join(target, 'config.default.json')
const hadExistingConfig = fs.existsSync(installedConfigPath)
const preservedConfig = hadExistingConfig ? fs.readFileSync(installedConfigPath) : null
if (cleanTarget) {
  const home = path.resolve(process.env.HOME ?? '/')
  if (target === path.parse(target).root || target === home || target === root || root.startsWith(target + path.sep)) throw new Error('refusing unsafe --clean-target destination: ' + target)
  fs.rmSync(target, { recursive: true, force: true })
}
fs.mkdirSync(target, { recursive: true })
if (cleanTarget && preservedConfig && !replaceConfig) fs.writeFileSync(installedConfigPath, preservedConfig)

// Only runtime assets are installed: the composition, preset metadata, role
// prompts, skills, and the generated tools/ tree. Development and
// documentation files — src/, tests/, briefs/, docs/, scripts/, package.json,
// README/license/notice files, VCS/CI metadata — are never copied into a
// mounted preset. The config file is deliberately NOT in this list: see the
// "config: never touched unless instructed" block below.
const runtimeAssets = ['agent.cordis.yml', 'preset.yml', 'cordis.patch.yml', 'roles', 'skills', 'tools']
for (const relativePath of runtimeAssets) {
  const source = path.join(root, relativePath)
  if (!fs.existsSync(source)) {
    console.warn(`Skipping missing runtime asset: ${relativePath}`)
    continue
  }
  fs.cpSync(source, path.join(target, relativePath), { recursive: true, force: true, errorOnExist: false })
}

// The bundle's own package manifest. `dsh.bundle.patch` is what makes this
// directory a profile patch layer; without it the profile resolves no bundle.
// It is generated by the build (bundle.package.json) and installed under the
// name a Node package actually reads.
const bundlePackageSource = path.join(root, 'bundle.package.json')
if (!fs.existsSync(bundlePackageSource)) {
  throw new Error('bundle.package.json is missing: run `npm run build:preset` before installing.')
}
fs.copyFileSync(bundlePackageSource, path.join(target, 'package.json'))

// ── config: never touched unless instructed ─────────────────────────────────
// A config.default.json that already exists at the target is left
// byte-for-byte untouched — no merging, no overwriting, no key backfill.
// Re-installing after a code update therefore cannot change a working
// deployment's configuration. The only way the installer writes that file
// is the explicit --replace-config flag, which resets the target config to
// this checkout's local config.default.json — the single source of truth for
// deployment model routing (gitignored, never committed). A checkout without
// one falls back to the committed public template config.example.json. The
// single exception that needs no instruction: a first install into a target
// that has no config yet receives config.default.json (local, or seeded from
// the example), because a mounted preset cannot run without one.
// The installer never rewrites the repository itself.

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'))
const sha256File = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
const repoConfigPath = fs.existsSync(path.join(root, 'config.default.json'))
  ? path.join(root, 'config.default.json')
  : path.join(root, 'config.example.json')

if (hadExistingConfig && replaceConfig) {
  fs.copyFileSync(repoConfigPath, installedConfigPath)
  console.log('--replace-config: reset the existing config.default.json to this checkout\'s config (local config.default.json, or the config.example.json template).')
} else if (!hadExistingConfig) {
  fs.copyFileSync(repoConfigPath, installedConfigPath)
  console.log('Installed config.default.json (seeded from the checkout\'s local config, or config.example.json; the target had no config yet).')
}
if (hadExistingConfig && !replaceConfig) {
  console.log('config.default.json already exists at the target — left untouched. '
    + 'Use --replace-config to reset it to this checkout\'s config (local config.default.json, or the config.example.json template).')
}

// The deployed manifest describes the effective runtime files. The installed
// config.default.json is intentionally mutable, so update only the manifest's
// config slot (the public config.example.json entry); generated entries and
// aggregate identity remain immutable build facts.
const installedManifestPath = path.join(target, 'tools', 'build-manifest.json')
if (fs.existsSync(installedManifestPath) && fs.existsSync(installedConfigPath)) {
  const deployedManifest = readJson(installedManifestPath)
  if (deployedManifest.files && Object.prototype.hasOwnProperty.call(deployedManifest.files, 'config.example.json')) {
    deployedManifest.files['config.example.json'] = sha256File(installedConfigPath)
    fs.writeFileSync(installedManifestPath, JSON.stringify(deployedManifest, null, 2) + '\n')
    console.log('Updated deployed manifest hash for the effective config.default.json.')
  }
}

const deployedManifest = readJson(installedManifestPath)
const deployedEntries = new Set(Object.values(deployedManifest.entries ?? {}).map((entry) => path.basename(entry)))
const installedTools = path.join(target, 'tools')
for (const name of fs.readdirSync(installedTools)) {
  if (/^(autoresearch-core|linear|research-orchestrator)-[0-9a-f]{12}\.mjs$/.test(name) && !deployedEntries.has(name)) {
    fs.rmSync(path.join(installedTools, name), { force: true })
  }
}
const mismatches = []
// Two manifest slots are installed under their runtime names: the public config
// template becomes the deployment's config.default.json, and the bundle package
// manifest becomes the directory's package.json.
const installedNameFor = (relativePath) => relativePath === 'config.example.json'
  ? 'config.default.json'
  : relativePath === 'bundle.package.json' ? 'package.json' : relativePath
for (const [relativePath, expectedHash] of Object.entries(deployedManifest.files ?? {})) {
  const probePath = installedNameFor(relativePath)
  const installedPath = path.join(target, probePath)
  if (!fs.existsSync(installedPath)) mismatches.push(relativePath + ': missing')
  else if (sha256File(installedPath) !== expectedHash) mismatches.push(relativePath + ': hash mismatch')
}
if (mismatches.length > 0) throw new Error('installed runtime verification failed: ' + mismatches.join('; '))
const aggregateHashes = Object.fromEntries((deployedManifest.aggregateScope ?? []).map((relativePath) => [relativePath, sha256File(path.join(target, relativePath))]))
const installedAggregateId = crypto.createHash('sha256').update(Object.entries(aggregateHashes).sort(([a], [b]) => byCodeUnit(a, b)).map(([relativePath, hash]) => relativePath + ':' + hash).join('\n')).digest('hex')
if (installedAggregateId !== deployedManifest.aggregateId) throw new Error('installed immutable aggregate mismatch: expected ' + deployedManifest.aggregateId + ', actual ' + installedAggregateId)
const installReceipt = {
  schemaVersion: 1,
  generation: deployedManifest.generation,
  aggregateId: deployedManifest.aggregateId,
  configSha256: sha256File(installedConfigPath),
  replaceConfig,
  cleanTarget,
  target,
  installedAt: new Date().toISOString(),
  verifiedFiles: Object.keys(deployedManifest.files ?? {}).length,
  // The exact installed runtime this artifact was verified against. surfaceDigest
  // is sha256 over the installed @deepseek-ai package name@version set, so a
  // later upgrade invalidates the receipt instead of silently aging.
  dshVersion: compatReport?.dshVersion ?? null,
  surfaceDigest: compatReport?.surfaceDigest ?? null,
  testedDsh: compatReport?.testedDsh ?? null,
  compatGate: {
    ok: compatOk,
    forced: !compatOk,
    failures: Array.isArray(compatReport?.failures) ? compatReport.failures.length : null,
    unverifiable: Array.isArray(compatReport?.unverifiable) ? compatReport.unverifiable.length : null,
  },
}
fs.writeFileSync(path.join(target, 'install-receipt.json'), JSON.stringify(installReceipt, null, 2) + '\n')

// Advisory only: report role models outside the effective recognized list.
// Read-only — nothing here changes any file.
const finalConfig = readJson(installedConfigPath)
const recognized = new Set(finalConfig._recognizedModels ?? [])
const usedModels = []
for (const [role, profile] of Object.entries(finalConfig.roleProfiles ?? {})) {
  if (profile?.model) usedModels.push([role, profile.model])
  for (const fallback of profile?.modelFallbacks ?? []) {
    const model = typeof fallback === 'string' ? fallback : fallback?.model
    if (model) usedModels.push([role + ' (fallback)', model])
  }
}
for (const [role, model] of usedModels) {
  if (!recognized.has(model)) {
    console.warn(`Note: ${role} uses "${model}", which this version's recognized-model list does not include. `
      + 'The config is left exactly as-is; if intentional, keep it in config.default.json (this checkout\'s source of truth).')
  }
}

console.log(`Installed preset runtime assets into ${target}`)

// ── profile registration (RC2): the supported `dsh plugin` path ─────────────
// Copying a directory registers nothing on 0.2.0: a preset exists only when a
// profile composes an `@deepseek-ai/dsh-agent-preset` row, and that row arrives
// as a BUNDLE LAYER. The bundle layer is selected by the profile's
// `dsh.profile.bundles` list, which the shipped package manager owns. This runs
// the ordinary CLI rather than editing the profile manifest, so package
// resolution, the bundle list, and compatibility admission stay the harness's.
// A `link:` dependency keeps the installed directory authoritative, so a later
// reinstall updates the loaded code instead of leaving a stale hard-linked copy.
const bundlePackage = readJson(bundlePackageSource)
const bundleName = bundlePackage.name

function locateDshCli() {
  if (process.env.DSH_CLI) return process.env.DSH_CLI
  const probe = spawnSync('sh', ['-c', 'command -v dsh'], { encoding: 'utf8' })
  const found = probe.status === 0 ? probe.stdout.trim() : ''
  return found || null
}

const registeredProfiles = []
if (registerProfiles.length === 0) {
  console.log('Preset assets are NOT registered with any profile yet: re-run with --register <profile> '
    + '(for example --register web), because 0.2.0 mounts a preset only from a profile bundle layer.')
} else {
  const dshHome = process.env.DSH_HOME && process.env.DSH_HOME.trim()
    ? path.resolve(process.env.DSH_HOME)
    : path.join(os.homedir(), '.dsh')
  const cli = locateDshCli()
  if (!cli) {
    console.error('Cannot register: no `dsh` executable found on PATH. Set DSH_CLI to the dsh entry point, '
      + `or run manually: dsh plugin --profile <profile> add link:${target}`)
    process.exitCode = 1
  } else {
    for (const profileName of registerProfiles) {
      const profileDir = path.join(dshHome, 'profiles', profileName)
      const profileManifestPath = path.join(profileDir, 'package.json')
      if (!fs.existsSync(profileManifestPath)) {
        console.error(`Cannot register into profile "${profileName}": ${profileManifestPath} does not exist.`)
        process.exitCode = 1
        continue
      }
      const bundles = readJson(profileManifestPath).dsh?.profile?.bundles ?? []
      if (bundles.includes(bundleName)) {
        console.log(`Profile "${profileName}" already lists ${bundleName}; registration is current.`)
        registeredProfiles.push(profileName)
        continue
      }
      console.log(`Registering ${bundleName} into profile "${profileName}" (dsh plugin … add link:${target})`)
      const result = spawnSync(cli, ['plugin', '--profile', profileName, 'add', `link:${target}`], { encoding: 'utf8' })
      if (result.status !== 0) {
        console.error(`Registration into "${profileName}" failed (exit ${result.status}):\n${(result.stderr || '').trim()}`)
        if (result.error) console.error(String(result.error.message))
        process.exitCode = 1
        continue
      }
      const after = readJson(profileManifestPath).dsh?.profile?.bundles ?? []
      if (!after.includes(bundleName)) {
        console.error(`Registration into "${profileName}" finished but ${bundleName} is absent from dsh.profile.bundles.`)
        process.exitCode = 1
        continue
      }
      console.log(`Registered ${bundleName} as a bundle layer of profile "${profileName}".`)
      registeredProfiles.push(profileName)
    }
  }
}

console.log(registeredProfiles.length > 0
  ? `Installed and registered for profile(s): ${registeredProfiles.join(', ')}. `
    + 'An already-running DSH process keeps its current composition: start a new DSH process (or restart the app) '
    + 'so the preset is mounted, then create a new session.'
  : 'Start a new DSH session after installation so the preset generation is remounted.')
