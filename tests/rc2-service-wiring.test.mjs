// RC2 service-wiring regressions.
//
// Each case pins a defect that the existing suite could not observe:
//   1. the credentials SERVICE was captured once in apply, so a preset row that
//      applied before the provider's async init finished reported the Linear key
//      as unset for the life of the mount (the reported failure);
//   2. the runner-failure / denial classification DSH hands over in
//      `sandbox.confine()` was extracted and dropped, so a runner that refused
//      its profile was reported as a broken command;
//   3. the truncation facts collected for a command's stdout were computed and
//      never read, so a tail could be parsed as a whole document;
//   4. the production filesystem contract is `{version,type,size}` (a directory
//      is `type:'directory'`, never `isDirectory()`), and binary reads go
//      through `readBytes(target, signal, maxBytes)`.
//
// Policy (AGENTS.md §5): this host has the RC2 installation, so every RC2-bound
// case fails loudly when it is absent instead of skipping.
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as adapters from '../src/harness-adapters.mjs'
import { findRc2Anchor } from './helpers/rc2-anchor.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(await fs.readFile(path.join(root, 'tools', 'build-manifest.json'), 'utf8'))
const { anchor, version, modules } = findRc2Anchor()
assert.match(version, /^0\.2\./, 'these tests run against the installed 0.2.x harness')

const linearBundle = await import(pathToFileURL(path.join(root, manifest.entries.linear)).href)
const orchestratorBundle = await import(pathToFileURL(path.join(root, manifest.entries.orchestrator)).href)
const NOT_SET = 'LINEAR_API_KEY is not set in the environment or credentials store'

// ── 1. the credentials seam is read at the OPERATION, not captured in apply ──
{
  // Absent at apply time, present (and counted) before the call — exactly the
  // ordering a racing preset row sees. Capturing the service in `apply` makes
  // this call report the key as unset and never touch the holder.
  let holder
  let resolveCalls = 0
  const registered = new Map()
  linearBundle.default.apply({
    get(name) {
      if (name === 'tools') return { register(definition) { registered.set(definition.name, definition) } }
      if (name === 'credentials') return holder
      if (name === 'subprocess') {
        return {
          async resolveExecutable(command) { return command },
          spawn() {
            return {
              done: Promise.resolve({ exitCode: 0 }),
              collected: {
                stdout: { readFrom: async () => ({ text: JSON.stringify({ statusCode: 401, bodyText: '', attempts: 1 }) }) },
                stderr: { readFrom: async () => ({ text: '' }) },
              },
            }
          },
        }
      }
      return undefined
    },
  })
  const whoami = registered.get('linear_whoami')
  assert.ok(whoami, 'the linear plugin must register linear_whoami')

  const exec = { agent: { session: { header: { delegationDepth: 0, cwd: root } } } }

  // (a) service never arrives: the documented, actionable posture is preserved.
  let absent
  try { absent = await whoami.execute({}, exec) } catch (error) { absent = { error: String(error?.message ?? error) } }
  assert.match(JSON.stringify(absent), /LINEAR_API_KEY is not set/, 'an absent credentials service must still produce the actionable error')
  assert.equal(resolveCalls, 0)

  // (b) service arrives after apply: the call must reach it.
  holder = { async resolve(ref) { resolveCalls += 1; return ref === 'LINEAR_API_KEY' ? { value: 'probe-token', source: 'file' } : undefined } }
  let outcome
  try { outcome = await whoami.execute({}, exec) } catch (error) { outcome = { error: String(error?.message ?? error) } }
  assert.equal(resolveCalls, 1, 'the credentials seam must be resolved once per operation')
  assert.doesNotMatch(JSON.stringify(outcome), /LINEAR_API_KEY is not set/, 'a credentials service that arrives after apply must be honoured')
}

// ── 2. runner failure / denial / ordinary failure are distinguished ─────────
{
  const bwrap = {
    runnerFailureRules: [{ fatalSignatures: ['bwrap:'] }],
    denialSignatures: ['Read-only file system'],
  }
  assert.equal(adapters.classifyCommandFailure(0, 'anything', bwrap), null, 'a zero exit is never a failure')
  assert.equal(adapters.classifyCommandFailure(1, 'bwrap: setting up uid map failed', bwrap).kind, 'runner')
  assert.equal(adapters.classifyCommandFailure(1, 'Read-only file system', bwrap).kind, 'denied')
  assert.equal(adapters.classifyCommandFailure(1, 'mkdir: cannot create directory', bwrap).kind, 'command')

  // Order matters: the exit-code gate is applied before the fatal match.
  const gated = { runnerFailureRules: [{ allowedExitCodes: [2], fatalSignatures: ['bwrap:'] }], denialSignatures: [] }
  assert.equal(adapters.classifyCommandFailure(1, 'bwrap: nope', gated).kind, 'command', 'an exit outside allowedExitCodes is not a runner failure')
  assert.equal(adapters.classifyCommandFailure(2, 'bwrap: nope', gated).kind, 'runner')

  // Order matters: informational lines are removed by exact line equality first.
  const informational = {
    runnerFailureRules: [{ fatalSignatures: ['bwrap:'], informationalLines: ['bwrap: sandbox ready'] }],
    denialSignatures: [],
  }
  assert.equal(adapters.classifyCommandFailure(1, 'bwrap: sandbox ready', informational).kind, 'command', 'an informational line is not fatal evidence')

  // Matching is case-insensitive, and denials use this backend's dialect only.
  assert.equal(adapters.classifyCommandFailure(1, 'BWRAP: nope', bwrap).kind, 'runner')
  assert.equal(adapters.classifyCommandFailure(1, 'Operation not permitted', bwrap).kind, 'command', 'an undeclared dialect is not a denial')

  // A SIGNAL-terminated process (exit code null) is neither a runner failure nor
  // a denial: both rule sets gate on a numeric non-zero exit.
  assert.equal(adapters.classifyCommandFailure(null, 'bwrap: nope', bwrap).kind, 'command')
  assert.equal(adapters.classifyCommandFailure(null, 'Read-only file system', bwrap).kind, 'command')

  // Informational exclusion is case-insensitive and survives CRLF stderr.
  assert.equal(adapters.classifyCommandFailure(1, 'bwrap: sandbox ready\r\n', informational).kind, 'command')
  assert.equal(adapters.classifyCommandFailure(1, 'BWRAP: Sandbox Ready', informational).kind, 'command')

  // The formatter names the distinction, and leaves ordinary failures as before.
  assert.match(adapters.describeCommandFailure({ failure: { kind: 'runner', detail: 'bwrap: x' }, stderr: 'bwrap: x' }, 'mkdir failed for /w/x'), /runner refused its profile/)
  assert.match(adapters.describeCommandFailure({ failure: { kind: 'denied', detail: 'Read-only file system' }, stderr: 'Read-only file system' }, 'mkdir failed for /w/x'), /policy denied/)
  assert.equal(adapters.describeCommandFailure({ failure: { kind: 'command', detail: null }, stderr: 'boom' }, 'mkdir failed for /w/x'), 'mkdir failed for /w/x: boom')
}

// ── 3. collected-output loss reaches the caller under one name ──────────────
{
  const result = await adapters.runPolicyCommand({
    subprocess: {
      spawn() {
        return {
          done: Promise.resolve({ exitCode: 0 }),
          collected: {
            stdout: { readFrom: async () => ({ text: '{"ok":1}', lossy: true }) },
            stderr: { readFrom: async () => ({ text: '' }) },
          },
        }
      },
    },
    argv: ['/bin/true'],
    cwd: root,
  })
  assert.equal(result.truncated, true, 'the confined runner must report stdout loss')
  assert.equal(result.stdoutTruncated, true, 'the confined runner must carry the raw runner\'s key as well')
  assert.equal(result.failure, null)
}

// ── 4. a truncated manifest tail is named, never parsed ─────────────────────
{
  const lossySubprocess = {
    async resolveExecutable(command) { return command },
    spawn() {
      return {
        done: Promise.resolve({ exitCode: 0 }),
        collected: {
          stdout: { readFrom: async () => ({ text: '{"generation":"trunc', lossy: true }) },
          stderr: { readFrom: async () => ({ text: '' }) },
        },
      }
    },
  }
  for (const [label, bundle, probeName] of [
    ['orchestrator', orchestratorBundle, 'build-probe'],
    ['linear', linearBundle, 'linear-build-probe'],
  ]) {
    const probe = await bundle.createLibraries.helpers.runBuildProbe(lossySubprocess, root)
    assert.equal(probe.probeName, probeName, label)
    assert.equal(probe.graphMatches, false, label + ': a truncated manifest cannot match the graph')
    assert.match(String(probe.mismatches.join(' ')), /truncated/, label + ': the mismatch must name the truncation, not "invalid JSON"')
  }
}

// ── 5. the real filesystem contract the guards are built on ────────────────
{
  const { Context } = await import(pathToFileURL(path.join(modules, 'cordis', 'lib', 'index.js')).href)
  const { default: LocalFileSystem } = await import(pathToFileURL(path.join(modules, 'dsh-fs-local', 'lib', 'index.js')).href)
  const ctx = new Context()
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'autoresearch-fs-shape-'))
  try {
    await ctx.plugin(LocalFileSystem, { cwd: root })
    const dirTarget = await ctx.fs.resolve('src', { cwd: root })
    const dirInfo = await ctx.fs.stat(dirTarget)
    assert.equal(dirInfo.type, 'directory', 'a directory is type:directory')
    assert.equal(typeof dirInfo.isDirectory, 'undefined', 'FsInfo carries no isDirectory() method')

    const binary = path.join(tmp, 'evidence.pdf')
    const bytes = [0x25, 0x50, 0x44, 0x46, 0x00, 0x01]
    await fs.writeFile(binary, Buffer.from(bytes))
    const binaryTarget = await ctx.fs.resolve(binary)
    await assert.rejects(() => ctx.fs.readText(binaryTarget), /binary|FS_NOT_TEXT/i, 'readText must refuse binary content')
    assert.deepEqual([...await ctx.fs.readBytes(binaryTarget, undefined, 1024)], bytes, 'binary evidence must be readable through readBytes')
    await assert.rejects(() => ctx.fs.readBytes(binaryTarget, 1024), 'the middle positional is the signal: a two-argument call must not silently work')
  } finally {
    await ctx.fiber.dispose()
    await fs.rm(tmp, { recursive: true, force: true })
  }
}

// ── 6. the source carries no dead isDirectory() guard and wires the formatter ─
{
  const orchestrator = await fs.readFile(path.join(root, 'src/research-orchestrator.mjs'), 'utf8')
  const linear = await fs.readFile(path.join(root, 'src/linear.mjs'), 'utf8')
  assert.doesNotMatch(orchestrator, /statInfo\.isDirectory\s*\(/, 'the dead FsInfo.isDirectory() guards must be gone')
  assert.match(orchestrator, /describeCommandFailure\(result, 'mkdir failed for '/, 'the orchestrator must route command failures through the classifier formatter')
  assert.match(linear, /describeCommandFailure\(result, 'mkdir failed for '/, 'the linear facet must route command failures through the classifier formatter')
  assert.match(linear, /fs\.readBytes\(await targetOf\(p\), undefined, maxBytes\)/, 'the linear fops must map its (path, maxBytes) shape onto readBytes(target, signal, maxBytes)')
}

console.log('RC2 service-wiring tests passed against ' + version + ' at ' + anchor)
