// Locate the installed DeepSeek Harness tree. One resolver is shared by the
// install-time compatibility gate and by the integration tests so both attest
// the SAME installation: a cached copy of the tested baseline must never stand
// in for the runtime that is actually being verified.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const DSH_PACKAGE = '@deepseek-ai/dsh'
export const DSH_SCOPE = '@deepseek-ai'

/** Parse a dsh package.json candidate into `{ anchor, version, modulesDir }`. */
export function anchorFromManifest(candidate) {
  try {
    const manifest = JSON.parse(fs.readFileSync(candidate, 'utf8'))
    if (manifest.name !== DSH_PACKAGE || typeof manifest.version !== 'string') return null
    // <modulesDir>/@deepseek-ai/dsh/package.json
    const modulesDir = path.dirname(path.dirname(path.dirname(candidate)))
    return { anchor: candidate, version: manifest.version, modulesDir }
  } catch {
    return null
  }
}

/** Interpret one path argument as a dsh package.json, package dir, or tree. */
export function anchorFromPath(candidate) {
  const absolute = path.resolve(candidate)
  const tried = []
  const attempts = absolute.endsWith('.json')
    ? [absolute]
    : [
        path.join(absolute, 'package.json'),
        path.join(absolute, 'node_modules', DSH_SCOPE, 'dsh', 'package.json'),
        path.join(absolute, DSH_SCOPE, 'dsh', 'package.json'),
        path.join(absolute, 'dsh', 'package.json'),
      ]
  for (const attempt of attempts) {
    tried.push(attempt)
    const anchor = anchorFromManifest(attempt)
    if (anchor) return { ...anchor, tried }
  }
  return { anchor: null, tried }
}

/** Version ordering good enough for cache selection; locale-free and total. */
export function compareVersions(left, right) {
  const split = (version) => {
    const dash = version.indexOf('-')
    const core = (dash < 0 ? version : version.slice(0, dash)).split('.').map((part) => Number(part) || 0)
    const pre = dash < 0 ? '' : version.slice(dash + 1)
    return { core, pre }
  }
  const a = split(left)
  const b = split(right)
  for (let index = 0; index < Math.max(a.core.length, b.core.length); index += 1) {
    const delta = (a.core[index] ?? 0) - (b.core[index] ?? 0)
    if (delta !== 0) return delta
  }
  if (a.pre === b.pre) return 0
  // A release outranks its prereleases; prerelease identifiers compare with
  // semver precedence (numeric identifiers numerically, so rc.10 > rc.5).
  if (a.pre === '') return 1
  if (b.pre === '') return -1
  const leftParts = a.pre.split('.')
  const rightParts = b.pre.split('.')
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
    const leftPart = leftParts[index]
    const rightPart = rightParts[index]
    if (leftPart === undefined) return -1
    if (rightPart === undefined) return 1
    if (leftPart === rightPart) continue
    const leftNumeric = /^\d+$/.test(leftPart)
    const rightNumeric = /^\d+$/.test(rightPart)
    if (leftNumeric && rightNumeric) return Number(leftPart) - Number(rightPart)
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1
    return leftPart < rightPart ? -1 : 1
  }
  return 0
}

/** Find the `@deepseek-ai/dsh/package.json` above a `dsh` executable. */
export function anchorFromExecutable(executable) {
  let real
  try {
    real = fs.realpathSync(executable)
  } catch {
    return null
  }
  let current = path.dirname(real)
  for (;;) {
    const direct = anchorFromManifest(path.join(current, 'package.json'))
    if (direct) return direct
    const nested = anchorFromManifest(path.join(current, 'node_modules', DSH_SCOPE, 'dsh', 'package.json'))
    if (nested) return nested
    const sibling = anchorFromManifest(path.join(current, DSH_SCOPE, 'dsh', 'package.json'))
    if (sibling) return sibling
    const parent = path.dirname(current)
    if (parent === current) return null
    current = parent
  }
}

/**
 * Find `dsh` on PATH, skipping trees under `excludeModules` (a checkout's own
 * node_modules holds a workspace dependency, not the deployed harness).
 */
export function findOnPath(excludeModules = []) {
  const excluded = excludeModules.map((dir) => path.resolve(dir))
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue
    const candidate = path.join(dir, process.platform === 'win32' ? 'dsh.cmd' : 'dsh')
    try {
      fs.accessSync(candidate, fs.constants.X_OK)
    } catch {
      continue
    }
    const anchor = anchorFromExecutable(candidate)
    if (!anchor) continue
    const resolvedModules = path.resolve(anchor.modulesDir)
    if (excluded.some((prefix) => resolvedModules === prefix || resolvedModules.startsWith(prefix + path.sep))) continue
    return { ...anchor, via: 'PATH' }
  }
  return null
}

/** Every cached npx dsh tree, oldest first. */
export function findNpxCandidates() {
  const base = path.join(os.homedir(), '.npm', '_npx')
  let entries = []
  try {
    entries = fs.readdirSync(base)
  } catch {
    return []
  }
  const found = []
  for (const entry of entries) {
    const anchor = anchorFromManifest(path.join(base, entry, 'node_modules', DSH_SCOPE, 'dsh', 'package.json'))
    if (anchor) found.push({ ...anchor, via: 'npx cache' })
  }
  return found.sort((left, right) => compareVersions(left.version, right.version))
}

/**
 * Resolve the installed DSH tree.
 *
 * Explicit selection wins: `options.dsh`, then `DSH_INSTALL_ANCHOR`, then `dsh`
 * on PATH, then the newest npx cache entry. A selected tree is returned even
 * when its version differs from the tested baseline — version agreement is a
 * separate validation, so diagnostics can name the real target.
 *
 * @returns `{ ok: true, anchor, version, modulesDir, via, versions } | { ok: false, message, versions }`
 */
export function resolveInstall(options = {}) {
  const versions = []
  const excludeModules = [...(options.excludeModules ?? [])]
  if (options.workspaceRoot) {
    const nodeModules = path.join(options.workspaceRoot, 'node_modules')
    excludeModules.push(nodeModules)
    try { excludeModules.push(fs.realpathSync(nodeModules)) } catch { /* no workspace node_modules */ }
  }
  const remember = (install) => {
    if (install && !versions.some((entry) => entry.anchor === install.anchor)) {
      versions.push({ anchor: install.anchor, version: install.version, via: install.via })
    }
    return install
  }
  const explicit = options.dsh ?? process.env.DSH_INSTALL_ANCHOR ?? null
  if (explicit) {
    const via = options.dsh ? '--dsh' : 'DSH_INSTALL_ANCHOR'
    const found = anchorFromPath(explicit)
    if (!found.anchor) {
      return {
        ok: false,
        message: `${via} "${explicit}" is not a ${DSH_PACKAGE} installation (looked for: ${found.tried.join(', ')}).`,
        versions,
      }
    }
    const selected = { anchor: found.anchor, version: found.version, modulesDir: found.modulesDir }
    remember({ ...selected, via })
    return { ok: true, ...selected, via, versions }
  }
  const onPath = findOnPath(excludeModules)
  if (onPath) {
    remember(onPath)
    return { ok: true, ...onPath, versions }
  }
  const npx = findNpxCandidates()
  for (const candidate of npx) remember(candidate)
  if (npx.length > 0) {
    const newest = npx[npx.length - 1]
    return { ok: true, ...newest, versions }
  }
  return {
    ok: false,
    message: `no ${DSH_PACKAGE} installation found. Pass --dsh <path to the @deepseek-ai/dsh package.json or its node_modules tree>, `
      + 'set DSH_INSTALL_ANCHOR, or put `dsh` on PATH.',
    versions,
  }
}
