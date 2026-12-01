// harness-adapters.mjs — the preset's ONE home for per-invocation DSH seams.
//
// Both AutoResearch facets (the orchestrator and the Linear adapter) perform
// coordinator-owned file mutations and spawn argument-based commands. These
// helpers keep that work bound to the CALLING SESSION and its sandbox policy
// instead of the deployment default. They are shared rather than duplicated so
// the two facets cannot drift into different policies.
//
// Measured DSH 0.2.2-rc.5 contracts this module is built on (the surfaces were
// already present in 0.2.0-rc.2 and are unchanged):
//  - `sandboxPolicy.resolve({ session })` is the only way to obtain a session's
//    mode and workspace root. Omitting `session` silently yields the deployment
//    fallback, which is the wrong boundary for a child tool call.
//  - The filesystem seam fences MUTATIONS only: `writeText(target, content,
//    expected, signal, policy)` and `editText(target, edit, expected, signal,
//    policy)`. Reads resolve and are never policy-scoped.
//  - `sandbox.confine(argv, policy, signal)` prepares an argv ASYNCHRONOUSLY;
//    `subprocess.spawn` is synchronous and enforces no policy by itself.
//  - `subprocess.spawn` rejects an already-aborted signal and requires a
//    positive `graceMs`, plus an explicit stdio mode per stream (an object with
//    `maxBytes` for collected output — the string `'ignore'` is not a valid
//    output mode).
//  - `graceMs` is termination/drain grace, NOT an execution deadline.
//
// This module is deliberately dependency-free and environment-agnostic: it only
// sequences the two host services it is handed.

/** Default drain/termination grace for preset-spawned commands. */
export const DEFAULT_GRACE_MS = 30000
/** Maximum in-memory stdout retained from one collected command. */
export const DEFAULT_MAX_STDOUT_BYTES = 4 * 1024 * 1024
/** Maximum in-memory stderr retained from one collected command. */
export const DEFAULT_MAX_STDERR_BYTES = 1024 * 1024

/**
 * Resolve the calling session's sandbox policy once per invocation.
 *
 * @param sandboxPolicy resolved `ctx.sandboxPolicy`, or a getter that resolves
 *   it at each use. A getter is the correct shape at a preset row: the row can
 *   be applied while a host provider's fiber is still initialising, and a
 *   service value captured then never becomes the live service — which here
 *   would silently downgrade every command to `enforcement: 'none'`.
 * @param session the calling agent's session (may be undefined).
 * @returns a function returning the resolved policy, or `null` when this
 *   deployment composes no policy service.
 */
export function policyResolver(sandboxPolicy, session) {
  return function resolvePolicy() {
    const service = typeof sandboxPolicy === 'function' ? sandboxPolicy() : sandboxPolicy
    if (service === undefined || service === null) return null
    if (typeof service.resolve !== 'function') return null
    return service.resolve(session === undefined ? {} : { session })
  }
}

/** Throw the caller's cancellation reason before starting work under it. */
export function assertNotAborted(signal) {
  if (signal === undefined || signal === null) return
  if (signal.aborted) {
    const reason = signal.reason instanceof Error ? signal.reason : new Error('aborted before command start')
    throw reason
  }
}

/**
 * Convert one argv into the argv that actually runs under `policy`.
 *
 * `danger-full-access` is delegated unfenced by the host, so no wrap is needed.
 * A policy that requires confinement with no usable provider is a hard refusal:
 * running the command unconfined while claiming the policy would be the exact
 * silent downgrade this seam exists to prevent.
 *
 * @returns `{ argv, enforcement, confined }`.
 * @throws when confinement is required but no sandbox provider is composed, or
 *   when the provider returns no confined argv (both `SANDBOX_UNAVAILABLE`).
 */
export async function confineArgv({ sandbox, argv, policy, signal, what = 'command' }) {
  const plain = [...argv]
  if (policy === undefined || policy === null) return { argv: plain, enforcement: 'none', confined: false }
  if (policy.mode === 'danger-full-access') return { argv: plain, enforcement: 'full', confined: false }
  if (sandbox === undefined || sandbox === null || typeof sandbox.confine !== 'function') {
    const error = new Error(`${what} requires the host sandbox service, but this composition mounts none; refusing to run "${plain[0]}" unconfined under ${policy.mode}.`)
    error.code = 'SANDBOX_UNAVAILABLE'
    throw error
  }
  assertNotAborted(signal)
  const confined = await sandbox.confine(plain, policy, signal)
  // A provider that reports confinement but hands back no wrapped argv would
  // make the caller run the ORIGINAL command while claiming confinement — the
  // silent downgrade this seam exists to prevent. Refuse instead.
  if (!Array.isArray(confined?.argv)) {
    const error = new Error(`${what} cannot run under ${policy.mode}: the sandbox provider returned no confined argv, and running "${plain[0]}" unwrapped while reporting confinement is not permitted.`)
    error.code = 'SANDBOX_UNAVAILABLE'
    throw error
  }
  return {
    argv: confined.argv,
    enforcement: typeof confined?.enforcement === 'string' ? confined.enforcement : 'unknown',
    denialSignatures: Array.isArray(confined?.denialSignatures) ? confined.denialSignatures : [],
    runnerFailureRules: Array.isArray(confined?.runnerFailureRules) ? confined.runnerFailureRules : [],
    confined: true,
  }
}

/**
 * Read one collected stream, surfacing loss instead of presenting a truncated
 * tail as the complete output.
 */
export async function readCollected(reader) {
  if (reader === undefined || typeof reader.readFrom !== 'function') return { text: '', truncated: false, spillPath: null }
  const value = await reader.readFrom(0)
  return {
    text: typeof value?.text === 'string' ? value.text : '',
    truncated: value?.truncated === true || value?.lossy === true,
    spillPath: typeof value?.spillPath === 'string' ? value.spillPath : null,
  }
}

/** The collected-output stdio shape DSH requires (an object, never `'ignore'`). */
export function collectedStdio({ maxStdoutBytes, maxStderrBytes } = {}) {
  return {
    stdin: 'ignore',
    stdout: { maxBytes: Number.isInteger(maxStdoutBytes) ? maxStdoutBytes : DEFAULT_MAX_STDOUT_BYTES },
    stderr: { maxBytes: Number.isInteger(maxStderrBytes) ? maxStderrBytes : DEFAULT_MAX_STDERR_BYTES },
  }
}

/**
 * Classify one non-zero exit against the active wrap's own evidence.
 *
 * The semantics are DSH's `classifyRunnerFailure`/`matchesSignature`,
 * implemented locally because these bundles import no host package (measured:
 * the installed bundle has no `node_modules`, so `@deepseek-ai/dsh-sandbox` is
 * unresolvable from it). Runner failure means the command NEVER RAN (the runner
 * refused its profile), denial means confinement worked and blocked a file
 * effect, and anything else is an ordinary command failure. Exit status alone
 * proves neither, and a SIGNAL-terminated process (exit code `null`) is neither
 * a runner failure nor a denial. Order per rule: the optional exit-code gate,
 * then informational lines excluded by case-insensitive exact full-line
 * equality, then a case-insensitive fatal substring within one remaining stderr
 * line; denials match the selected backend's dialect only, never a cross-backend
 * union.
 *
 * @param {number|null} exitCode settled exit code (`null` = signal).
 * @param {string} stderr collected stderr text.
 * @param {{runnerFailureRules?: unknown, denialSignatures?: unknown}} wrap the
 *   `confine()` result (or any object carrying those two fields).
 * @returns {{kind: 'runner'|'denied'|'command', detail: string|null}|null} the
 *   classification, or `null` for a zero exit.
 */
export function classifyCommandFailure(exitCode, stderr, wrap = {}) {
  if (exitCode === 0) return null
  const text = typeof stderr === 'string' ? stderr : ''
  if (exitCode !== null) {
    const rules = Array.isArray(wrap?.runnerFailureRules) ? wrap.runnerFailureRules : []
    for (const rule of rules) {
      if (!rule || typeof rule !== 'object' || !Array.isArray(rule.fatalSignatures)) continue
      if (rule.allowedExitCodes !== undefined && !rule.allowedExitCodes.includes(exitCode)) continue
      const informational = new Set(
        (Array.isArray(rule.informationalLines) ? rule.informationalLines : []).map((line) => String(line).toLowerCase()),
      )
      const signatures = rule.fatalSignatures
        .filter((signature) => typeof signature === 'string' && signature.trim().length > 0)
        .map((signature) => signature.toLowerCase())
      for (const line of text.split(/\r?\n/)) {
        const lowered = line.toLowerCase()
        if (informational.has(lowered)) continue
        if (signatures.some((signature) => lowered.includes(signature))) return { kind: 'runner', detail: line }
      }
    }
    const dialect = (Array.isArray(wrap?.denialSignatures) ? wrap.denialSignatures : [])
      .filter((signature) => typeof signature === 'string')
    const lowered = text.toLowerCase()
    const denied = dialect.find((signature) => lowered.includes(signature.toLowerCase()))
    if (denied !== undefined) return { kind: 'denied', detail: denied }
  }
  return { kind: 'command', detail: null }
}

/**
 * Render one failed `runPolicyCommand`/`writeBytesConfined` result.
 *
 * A runner that refused its profile and a policy that denied a write are both
 * "the command did not do what it was asked"; reporting either as a broken
 * command turns a missing/limited confinement capability into a workspace
 * failure, which is the diagnostic this formatter exists to prevent. The
 * ordinary-failure text is unchanged from the previous inline form.
 *
 * @param {{failure?: {kind: string, detail: string|null}|null, stderr?: string}} result
 * @param {string} context e.g. `'mkdir failed for /w/x'`.
 * @returns {string} the message to throw.
 */
export function describeCommandFailure(result, context) {
  const failure = result?.failure
  const stderr = typeof result?.stderr === 'string' ? result.stderr : ''
  if (failure?.kind === 'runner') {
    return context + ': the sandbox runner refused its profile, so the command never ran (' + String(failure.detail ?? 'runner failure') + ')'
  }
  if (failure?.kind === 'denied') {
    return context + ': the sandbox policy denied it (' + String(failure.detail ?? 'denied') + ')'
  }
  return context + ': ' + stderr.slice(-400)
}

/**
 * Terminate and wait out one spawned command's managed range.
 *
 * An already-aborted CALLER signal is not evidence that the process tree is
 * gone, so the wait uses its own bound. Returns what was actually observed.
 */
export async function settleProcess(handle, { timeoutMs = 10000 } = {}) {
  if (handle === undefined || handle === null) return { quiescent: true, timedOut: false }
  try { handle.terminate?.() } catch { /* termination is best-effort; the wait below is the evidence */ }
  let timedOut = false
  try {
    const bound = new Promise((resolve) => {
      const timer = setTimeout(() => { timedOut = true; resolve(false) }, timeoutMs)
      if (typeof timer.unref === 'function') timer.unref()
    })
    const settled = typeof handle.waitForExit === 'function'
      ? await Promise.race([handle.waitForExit().then((value) => value !== false), bound])
      : await bound
    return { quiescent: settled === true, timedOut }
  } catch {
    return { quiescent: false, timedOut }
  }
}

/**
 * Stage raw bytes into one file under the calling session's policy.
 *
 * The filesystem seam has no binary-write primitive (its text operations are
 * UTF-8 only), so fetched PDF bytes are streamed into the target through a
 * confined `sh -c 'cat > "$1"'`. The path travels as argv, never as shell text.
 * `stdin` is a raw pipe because the batch `{ data }` stdin shape is string-only
 * and would corrupt binary payloads.
 */
export async function writeBytesConfined({
  subprocess,
  sandbox,
  policy,
  signal,
  targetPath,
  bytes,
  cwd,
  what = 'binary staging',
}) {
  if (subprocess === undefined || typeof subprocess.spawn !== 'function') {
    throw new Error('subprocess service unavailable; cannot stage binary bytes into ' + targetPath)
  }
  const payload = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes ?? [])
  assertNotAborted(signal)
  const shell = await subprocess.resolveExecutable('/bin/sh')
  const confined = await confineArgv({ sandbox, argv: [shell, '-c', 'cat > "$1"', 'sh', targetPath], policy, signal, what })
  assertNotAborted(signal)
  const handle = subprocess.spawn({
    argv: confined.argv,
    cwd,
    stdio: {
      stdin: 'pipe',
      stdout: { maxBytes: 65536 },
      stderr: { maxBytes: 65536 },
    },
    graceMs: DEFAULT_GRACE_MS,
    ...(signal === undefined ? {} : { signal }),
  })
  const stdin = handle.stdin
  if (stdin === undefined || typeof stdin.end !== 'function') {
    await settleProcess(handle)
    throw new Error(what + ': the spawned stream has no writable stdin')
  }
  // Write, then close, and surface a write failure instead of a silent short file.
  await new Promise((resolve, reject) => {
    let settled = false
    const finish = (error) => {
      if (settled) return
      settled = true
      if (error) reject(error)
      else resolve()
    }
    stdin.once('error', finish)
    stdin.end(Buffer.from(payload), () => finish())
  })
  const outcome = await handle.done.catch(async (error) => {
    await settleProcess(handle)
    throw new Error(what + ' failed: ' + (error instanceof Error ? error.message : String(error)))
  })
  const stderr = await readCollected(handle.collected?.stderr)
  if (outcome?.exitCode !== 0) {
    const failure = classifyCommandFailure(Number.isInteger(outcome?.exitCode) ? outcome.exitCode : null, stderr.text, confined)
    throw new Error(describeCommandFailure({ failure, stderr: stderr.text }, what + ' exited ' + String(outcome?.exitCode)))
  }
  return { bytes: payload.byteLength, enforcement: confined.enforcement }
}

/**
 * Run one argument-based command under the calling session's policy.
 *
 * The wrap is prepared asynchronously and the host spawn is called only after it
 * resolves, so a cancelled invocation cannot start work late.
 */
export async function runPolicyCommand({
  subprocess,
  sandbox,
  policy,
  signal,
  argv,
  cwd,
  env,
  graceMs = DEFAULT_GRACE_MS,
  maxStdoutBytes,
  maxStderrBytes,
  what = 'command',
}) {
  if (subprocess === undefined || typeof subprocess.spawn !== 'function') {
    throw new Error('subprocess service unavailable; cannot run ' + what)
  }
  assertNotAborted(signal)
  const confined = await confineArgv({ sandbox, argv, policy, signal, what })
  assertNotAborted(signal)
  const handle = subprocess.spawn({
    argv: confined.argv,
    cwd,
    stdio: collectedStdio({ maxStdoutBytes, maxStderrBytes }),
    graceMs: Number.isFinite(graceMs) && graceMs > 0 ? graceMs : DEFAULT_GRACE_MS,
    ...(env === undefined ? {} : { env }),
    ...(signal === undefined ? {} : { signal }),
  })
  let outcome
  try {
    outcome = await handle.done
  } catch (error) {
    await settleProcess(handle)
    throw new Error(what + ' failed to start: ' + (error instanceof Error ? error.message : String(error)))
  }
  const stdout = await readCollected(handle.collected?.stdout)
  const stderr = await readCollected(handle.collected?.stderr)
  const exitCode = Number.isInteger(outcome?.exitCode) ? outcome.exitCode : (outcome?.exitCode === null ? null : 1)
  return {
    exitCode,
    signal: outcome?.signal ?? null,
    stdout: stdout.text,
    stderr: stderr.text,
    // Both streams report loss under the SAME names the raw runner uses, so a
    // caller that parses stdout as a whole document can ask one question of
    // whichever runner produced it.
    truncated: stdout.truncated,
    stdoutTruncated: stdout.truncated,
    stderrTruncated: stderr.truncated,
    spillPath: stdout.spillPath,
    enforcement: confined.enforcement,
    // The wrap's own evidence, classified: a runner that refused its profile
    // and a policy that denied a write are not an ordinary command failure.
    failure: exitCode === 0 ? null : classifyCommandFailure(exitCode, stderr.text, confined),
  }
}
