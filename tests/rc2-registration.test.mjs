// RC2 registration/admission regression: the installed preset must actually
// MOUNT on the tested DSH line (0.2.1, currently 0.2.1-rc.5).
//
// The defect this pins: 0.2.0 registers a preset ONLY through an
// `@deepseek-ai/dsh-agent-preset` row supplied by a profile BUNDLE layer. The
// pre-0.2.0 installer copied files into `.agent-presets/` and nothing mounted.
// A file-hash check cannot detect that, so this test drives the real
// app-boot/profile/resolution/registry path against the exact installed DSH.
//
// It also pins the 0.2.1 row shape: `toolFilter`/`backgroundMode` were removed
// from `@deepseek-ai/dsh-tool-subagent`, and the two AutoResearch rows now
// share an isolated group realm for the `autoresearchLinear` service.
//
// Policy (AGENTS.md §5): this host has the tested installation, so the test
// fails loudly when it is absent instead of skipping.
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { findRc2Anchor } from './helpers/rc2-anchor.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const { anchor, version: anchorVersion, modules } = findRc2Anchor()
const appBoot = await import(pathToFileURL(path.join(modules, 'dsh-app-boot', 'lib', 'index.js')).href)
assert.match(anchorVersion, /^0\.2\.1/, 'the anchor must be the tested 0.2.1 harness, got ' + anchorVersion)

// ── install into a throwaway target and inspect the registration surface ────
const work = await fs.mkdtemp(path.join(os.tmpdir(), 'autoresearch-rc2-registration-'))
const installTarget = path.join(work, 'preset', 'research')
const run = (args) => {
  const result = spawnSync(process.execPath, [path.join(root, 'scripts', 'install-preset.mjs'), ...args], { cwd: root, encoding: 'utf8' })
  assert.equal(result.status, 0, 'installer failed: ' + (result.stderr || '').trim())
  return result
}

try {
  run([installTarget, '--clean-target'])
  const installed = JSON.parse(await fs.readFile(path.join(installTarget, 'package.json'), 'utf8'))
  assert.equal(installed.dsh?.bundle?.patch, './cordis.patch.yml', 'the installed directory must be a bundle package')
  // The tested runtime is informational metadata; the hard requirement is the
  // install-time compatibility gate (measured: DSH admission evaluates version
  // ranges with includePrerelease, so no range can certify the tested surface).
  assert.equal(installed.dsh?.testedDsh, '0.2.1-rc.5', 'the bundle must declare the DSH line its surface was verified against')
  assert.equal(installed.peerDependencies?.['@deepseek-ai/dsh'], undefined,
    'the brittle prerelease peer pin must stay out of the bundle; the compat gate is the real requirement')

  const patch = await fs.readFile(path.join(installTarget, 'cordis.patch.yml'), 'utf8')
  assert.match(patch, /@deepseek-ai\/dsh-agent-preset|preset-research/, 'the bundle patch must insert the preset declaration row')
  assert.match(patch, /name:\s*\.\/tools\/preset-declare\.mjs/, 'the declaration row must be anchored inside the bundle')

  // Every child the declaration would mount must exist on disk: the generated
  // declaration lives outside the composition file, so a missing asset is
  // exactly the failure admission alone would not catch.
  const declare = await fs.readFile(path.join(installTarget, 'tools', 'preset-declare.mjs'), 'utf8')
  assert.match(declare, /agentPresets\.register/, 'the declaration must register through the registry service')
  assert.match(declare, /new URL\("\.\.\/", import\.meta\.url\)\.href/, 'child names must resolve against the bundle root')
  const manifest = JSON.parse(await fs.readFile(path.join(installTarget, 'tools', 'build-manifest.json'), 'utf8'))
  for (const rel of [manifest.entries.orchestrator, manifest.entries.linear, manifest.entries.core]) {
    await fs.access(path.join(installTarget, rel))
  }
  for (const rel of ['roles', 'skills', 'config.default.json']) {
    await fs.access(path.join(installTarget, rel))
  }

  // ── reinstall preserves the deployment config byte-for-byte ───────────────
  const configBefore = await fs.readFile(path.join(installTarget, 'config.default.json'))
  run([installTarget, '--clean-target'])
  assert.deepEqual(await fs.readFile(path.join(installTarget, 'config.default.json')), configBefore,
    'a reinstall must not rewrite the deployment configuration')

  // ── the real RC2 boot: profile layer -> declaration -> registry mount ─────
  const home = path.join(work, 'home')
  const profileDir = path.join(home, 'profiles', 'presetcheck')
  await fs.mkdir(path.join(profileDir, 'node_modules'), { recursive: true })
  await fs.symlink(installTarget, path.join(profileDir, 'node_modules', 'dsh-autoresearch-preset'))
  await fs.writeFile(path.join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-presetcheck',
    private: true,
    dependencies: { 'dsh-autoresearch-preset': 'link:' + installTarget },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'dsh-autoresearch-preset'] } },
  }, null, 2) + '\n')
  await fs.writeFile(path.join(profileDir, 'cordis.yml'), '[]\n')

  const profile = appBoot.loadProfileDirectory('presetcheck', profileDir, anchor)
  assert.deepEqual(profile.skippedBundles, [], 'the bundle layer must load, not be skipped')
  const bundleLayer = profile.layers.find((layer) => layer.packageName === 'dsh-autoresearch-preset')
  assert.ok(bundleLayer, 'the profile must compose the AutoResearch bundle layer')
  const installedReal = await fs.realpath(installTarget)
  const layerReal = await fs.realpath(bundleLayer.packageDir)
  assert.equal(layerReal, installedReal, 'the layer must resolve to the installed bundle directory')

  const resolution = await appBoot.createRuntimeResolution({ installAnchor: anchor, profile })
  const layers = [...profile.layers.flatMap((layer) => layer.patches), ...profile.patches]
  // The two HOST rows the shipped web profile supplies and this preset consumes:
  // the preset registry itself, and the delegation model-selection settings row.
  const hostRows = [
    { id: 'agent-preset-registry', name: '@deepseek-ai/dsh-agent-preset-registry', config: { default: 'standard' } },
    { id: 'subagent-model-selection-settings', name: '@deepseek-ai/dsh-tool-subagent/model-selection-settings' },
  ]
  const ctx = await appBoot.boot('presetcheck', path.join(profileDir, 'cordis.yml'), [{ insert: hostRows }, ...layers],
    async (hostCtx) => { await hostCtx.plugin(appBoot.PluginPackages, { resolution }) },
    pathToFileURL(anchor).href)
  try {
    const roster = await ctx.agentPresets.list()
    const research = roster.find((row) => row.id === 'research')
    assert.ok(research, 'the research preset must be registered: ' + JSON.stringify(roster))
    assert.equal(research.broken, undefined, 'the preset must MOUNT cleanly: ' + String(research.broken))
    assert.equal(research.name, 'AutoResearch Project Mode')

    // `broken === undefined` only proves the rows are active: a row whose plugin
    // captured an undefined host service still mounts "healthy". Bind the claim
    // to the registered tools, read through the preset's own scope. The scope
    // also sees host-plane tools, so assert the preset's generated name set from
    // the installed core rather than a bare count — a tool added to the core
    // without its row registering leaves the row "healthy" but the tool absent,
    // and a hard-coded count silently goes stale either way.
    const scope = await ctx.agentPresets.acquireScope('research')
    try {
      const tools = ctx.get('tools')
      assert.ok(tools !== undefined, 'the host tools registry must be present')
      const coreBundle = await import(pathToFileURL(path.join(installTarget, manifest.entries.core)).href)
      const expected = Object.keys(coreBundle.generateToolSchemas())
      // The tested line's complete registration surface: the 62 pre-existing
      // tools plus autoresearch_publish_preflight and autoresearch_close_node.
      assert.equal(expected.length, 65, 'the core must generate all 65 tool schemas')
      const missing = expected.filter((name) => tools.get(name, scope.key) === undefined)
      assert.deepEqual(missing, [], 'the mounted preset must register every generated tool')
      // The two tools added by the repair workstreams are part of the 65, and
      // each must be reachable through the preset's own scope.
      for (const name of ['autoresearch_publish_preflight', 'autoresearch_close_node']) {
        assert.ok(tools.get(name, scope.key) !== undefined, 'the mounted preset must register ' + name)
      }
      for (const name of ['autoresearch_dependency_preflight', 'autoresearch_run_role', 'linear_whoami', 'linear_get_node_context']) {
        assert.ok(tools.get(name, scope.key) !== undefined, 'the mounted preset must register ' + name)
      }
    } finally {
      await scope[Symbol.asyncDispose]()
    }
  } finally {
    await ctx.fiber.dispose()
  }

  console.log('RC2 registration/admission tests passed against ' + anchorVersion + ' at ' + anchor)
} finally {
  await fs.rm(work, { recursive: true, force: true })
}
