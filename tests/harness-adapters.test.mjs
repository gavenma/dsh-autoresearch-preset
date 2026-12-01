// Per-invocation harness adapter regression.
//
// The defects these pin (DSH 0.2.0-rc.2 interfaces):
//   1. `sandboxPolicy.resolve()` without a session silently returns the
//      DEPLOYMENT default, so a child tool call that omits its session is fenced
//      by the wrong workspace root / mode.
//   2. `sandbox.confine` prepares an argv ASYNCHRONOUSLY while
//      `subprocess.spawn` is synchronous and enforces no policy itself, so
//      argument-based coordinator commands can escape the session boundary.
//   3. Collected output keeps the TAIL; a caller that never inspects the loss
//      flag can validate a truncated stream as if it were complete.
//
// The confinement cases run against the real installed sandbox provider, because
// a mock that "accepts" a policy proves nothing about enforcement.
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { findDshAnchor } from './helpers/dsh-anchor.mjs'
import * as adapters from '../src/harness-adapters.mjs'

// ── 1. policy resolution: the session is what selects the boundary ─────────
{
  const session = { id: 'session-1', header: { cwd: '/tmp/session-workspace' } }
  const seen = []
  const sandboxPolicy = { resolve: (request) => { seen.push(request); return { mode: 'read-only', workspaceRoot: request.session?.header?.cwd ?? '/deployment' } } }
  const resolve = adapters.policyResolver(sandboxPolicy, session)
  assert.deepEqual(resolve(), { mode: 'read-only', workspaceRoot: '/tmp/session-workspace' })
  assert.equal(seen.length, 1)
  assert.equal(seen[0].session, session, 'the resolver must pass the real session, never a bare call')

  // No policy service composed: the documented unwrapped SDK posture.
  assert.equal(adapters.policyResolver(undefined, session)(), null)

  // A getter is the race-free shape: it is read at EVERY use, so a policy that
  // arrives after the consuming row applied is honoured instead of being pinned
  // as absent (which would silently drop enforcement).
  let live
  let reads = 0
  const viaGetter = adapters.policyResolver(() => { reads += 1; return live }, session)
  assert.equal(viaGetter(), null, 'no policy service yet reads as the unwrapped posture')
  live = sandboxPolicy
  assert.deepEqual(viaGetter(), { mode: 'read-only', workspaceRoot: '/tmp/session-workspace' })
  assert.equal(reads, 2, 'the getter must be consulted per resolution, never captured once')
}

// ── 2. confinement decisions ───────────────────────────────────────────────
{
  // No policy: nothing to enforce, command runs as-is.
  const plain = await adapters.confineArgv({ sandbox: undefined, argv: ['/bin/echo', 'x'], policy: null })
  assert.deepEqual(plain.argv, ['/bin/echo', 'x'])
  assert.equal(plain.confined, false)

  // danger-full-access is the host's own unfenced mode.
  const full = await adapters.confineArgv({ sandbox: undefined, argv: ['/bin/echo', 'x'], policy: { mode: 'danger-full-access', workspaceRoot: '/tmp' } })
  assert.equal(full.confined, false)

  // A confining mode with NO sandbox provider is a refusal, not a downgrade.
  await assert.rejects(
    () => adapters.confineArgv({ sandbox: undefined, argv: ['/bin/echo', 'x'], policy: { mode: 'workspace-write', workspaceRoot: '/tmp' } }),
    (error) => {
      assert.equal(error.code, 'SANDBOX_UNAVAILABLE')
      assert.match(error.message, /refusing to run/)
      return true
    },
  )

  // A provider that claims confinement but hands back no wrapped argv must be
  // refused: running the plain command while reporting confinement is the
  // silent downgrade this seam exists to prevent.
  await assert.rejects(
    () => adapters.confineArgv({
      sandbox: { async confine() { return { enforcement: 'full', denialSignatures: [], runnerFailureRules: [] } } },
      argv: ['/bin/echo', 'x'],
      policy: { mode: 'workspace-write', workspaceRoot: '/tmp' },
    }),
    (error) => {
      assert.equal(error.code, 'SANDBOX_UNAVAILABLE')
      assert.match(error.message, /no confined argv/)
      return true
    },
  )
}

// ── 3. a cancelled invocation never starts work ─────────────────────────────
{
  const controller = new AbortController()
  controller.abort(new Error('caller cancelled'))
  await assert.rejects(
    () => adapters.runPolicyCommand({
      subprocess: { spawn() { throw new Error('must not spawn after abort') } },
      argv: ['/bin/echo', 'x'],
      cwd: '/tmp',
      signal: controller.signal,
    }),
    /caller cancelled/,
  )
}

// ── 4. real RC2 enforcement: the same command, two policies ────────────────
{
  const { anchor, version, modules } = findDshAnchor()
  assert.match(version, /^0\.2\./)
  const { Context } = await import(pathToFileURL(path.join(modules, 'cordis', 'lib', 'index.js')).href)
  const { LocalSandboxProvider } = await import(pathToFileURL(path.join(modules, 'dsh-sandbox-local', 'lib', 'index.js')).href)
  const { LocalSubprocessRuntime } = await import(pathToFileURL(path.join(modules, 'dsh-subprocess-local', 'lib', 'index.js')).href)

  const ctx = new Context()
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'autoresearch-adapters-'))
  const outside = path.join(os.tmpdir(), 'autoresearch-adapters-outside-' + process.pid + '.txt')
  try {
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(LocalSandboxProvider, {})
    const subprocess = ctx.subprocess
    const sandbox = ctx.sandbox

    // workspace-write: a write INSIDE the session root succeeds, and the file
    // really exists afterwards (the command ran, it was not merely admitted).
    const insideTarget = path.join(workspace, 'inside.txt')
    const inside = await adapters.runPolicyCommand({
      subprocess,
      sandbox,
      policy: { mode: 'workspace-write', workspaceRoot: workspace },
      argv: ['/bin/sh', '-c', 'printf ok > "$1"', 'sh', insideTarget],
      cwd: workspace,
      what: 'write-probe',
    })
    assert.equal(inside.exitCode, 0, inside.stderr)
    assert.equal(await fs.readFile(insideTarget, 'utf8'), 'ok')
    assert.equal(inside.enforcement, 'full', 'the host reported the enforcement it achieved')

    // read-only: the SAME command is denied, and no artifact appears.
    const denied = await adapters.runPolicyCommand({
      subprocess,
      sandbox,
      policy: { mode: 'read-only', workspaceRoot: workspace },
      argv: ['/bin/sh', '-c', 'printf no > "$1"', 'sh', outside],
      cwd: workspace,
      what: 'write-probe',
    })
    assert.notEqual(denied.exitCode, 0, 'a read-only policy must deny the write')
    // The wrap's own dialect must classify this as a DENIAL (confinement worked
    // and blocked the write), never as an ordinary command failure — the whole
    // point of carrying `denialSignatures`/`runnerFailureRules` through.
    assert.equal(denied.failure?.kind, 'denied', 'a confinement denial must be classified as a denial, got ' + JSON.stringify(denied.failure))
    assert.match(adapters.describeCommandFailure(denied, 'mkdir failed for ' + outside), /policy denied/)
    await assert.rejects(() => fs.readFile(outside, 'utf8'), 'the denied write must leave no artifact')

    // Binary staging: raw bytes survive the confined pipe byte-for-byte.
    const bytes = new Uint8Array([0, 1, 2, 250, 255, 10, 13, 0])
    const binaryTarget = path.join(workspace, 'binary.bin')
    await adapters.writeBytesConfined({
      subprocess,
      sandbox,
      policy: { mode: 'workspace-write', workspaceRoot: workspace },
      targetPath: binaryTarget,
      bytes,
      cwd: workspace,
    })
    const written = new Uint8Array(await fs.readFile(binaryTarget))
    assert.deepEqual([...written], [...bytes], 'staged bytes must be byte-exact, not text-decoded')
  } finally {
    await ctx.fiber.dispose()
    await fs.rm(workspace, { recursive: true, force: true })
    await fs.rm(outside, { force: true })
  }
}

// ── 5. loss is surfaced, never absorbed by a complete-looking text ─────────
{
  assert.deepEqual(await adapters.readCollected(undefined), { text: '', truncated: false, spillPath: null })
  const lossy = await adapters.readCollected({ readFrom: async () => ({ text: 'tail', lossy: true, spillPath: '/tmp/full' }) })
  assert.deepEqual(lossy, { text: 'tail', truncated: true, spillPath: '/tmp/full' })
}

console.log('harness adapter tests passed')
