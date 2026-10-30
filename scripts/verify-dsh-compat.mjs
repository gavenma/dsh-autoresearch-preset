#!/usr/bin/env node
// verify-dsh-compat — fail closed when this preset's surface drifts from the
// installed DeepSeek Harness.
//
// A DSH upgrade changes plugin Config schemas, service surfaces and app-boot
// APIs OUTSIDE this repository. The preset then still "installs" (files copy
// fine) but the row fails to activate or silently ignores a removed key — the
// defect that took the preset down on 0.2.1-rc.5. Version pins cannot catch it:
// the interesting information is the installed tree's own declarations.
//
// This gate therefore validates the checkout's composition and generated
// artifacts against the INSTALLED DSH tree's own exported Config schemas,
// Context service augmentations and JSON-schema subset checker. It reads the
// installation, never the stale workspace dependency, and fails closed with
// row/key/expected/actual/version diagnostics. `scripts/install-preset.mjs`
// runs it before copying anything (refusing unless --force-accept) and records
// the verified dshVersion + surfaceDigest in the install receipt.
//
// Usage:
//   node scripts/verify-dsh-compat.mjs [--dsh <path>] [--json]
//        [--root <dir>] [--composition <file>] [--src <dir>]
//
//   --dsh <path>     Installed DSH tree: the `@deepseek-ai/dsh` package.json,
//                    the package directory, the tree's `node_modules`, or an
//                    npx cache directory. Explicit paths fail closed.
//   --json           Print one JSON report on stdout (used by the installer).
//   --root <dir>     Checkout root (default: this script's parent directory).
//   --composition    Composition file to check (default: <root>/agent.cordis.yml).
//   --src <dir>      Directory whose *.mjs files are scanned for ctx.get().
//
// Resolution order when --dsh is omitted: DSH_INSTALL_ANCHOR, `dsh` on PATH,
// then the newest `~/.npm/_npx/*` tree. No installation found = failure.
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import yaml from 'js-yaml'

const DSH_PACKAGE = '@deepseek-ai/dsh'
const DSH_SCOPE = '@deepseek-ai'
const JS_EXPR_KEY = '__jsExpr'
const DECLARED_JS_EXPR_KEY = '__autoresearchJsExpr'
const byCodeUnit = (left, right) => (left < right ? -1 : left > right ? 1 : 0)

// Reviewed preset host-surface contract. The dynamic call-site scan is the
// primary detector; this table additionally verifies methods the preset reaches
// through the shared adapters — `harness-adapters.mjs` resolves
// `sandboxPolicy.resolve` behind a callback, so no `sandboxPolicy.resolve(`
// call site exists to scan, and a removed method there would otherwise pass.
// Measured against src/*.mjs on 2026-10-30 (corrected where the raw grep
// over-counted: `fs.readFileSync` appears only inside an embedded script string,
// and `fs.remove`/`timer.unref` are guarded optional capabilities, not required
// surface — see the dynamic scan's optional-probe handling).
const EXPECTED_SERVICE_METHODS = {
  fs: ['contains', 'listDir', 'lstat', 'processPath', 'readBytes', 'readText', 'resolve', 'stat', 'writeText'],
  subprocess: ['resolveExecutable', 'spawn'],
  sandbox: ['confine'],
  sandboxPolicy: ['resolve'],
  approval: ['request'],
  credentials: ['resolve'],
  timer: ['timeout'],
  llm: ['listModels', 'listProviders', 'resolveModelInfo'],
  web: ['search', 'fetch'],
  // Post subagent-port surface: the rc.5 replacement for the removed
  // `SubagentRuntime.start`. The dynamic scan fails on a lingering `start` call.
  subagents: ['startActivation'],
  tools: ['register'],
  agentPresets: ['register'],
}

// Reviewed service property reads that are not methods. The installed
// declaration may be narrower than runtime (TypeScript `private` is compile-time
// only), so each entry states what the gate can actually prove:
//   public            — the installed type declares it; verified.
//   runtime-private   — absent from public types but present in the package's
//                       installed JS; reported as explicitly unverifiable.
//   (never certified) — present in neither public types nor installed JS:
//                       measured drift, the gate FAILS.
// `web.searchProviderId`/`fetchProviderId` existed on 0.2.0-rc.2's WebRuntime
// and are gone in 0.2.1-rc.5 (config moved to schemastery volatiles read through
// `config.*.get()`); reading them now yields undefined. The reviewed fix keeps
// them as a legacy fallback BEHIND the rc.5 volatile probe, so absence here is
// expected — it is reported explicitly instead of failing the gate. The actual
// behavior (resolving the configured provider id) is a source-level contract,
// covered by the web dependency-preflight regression, not by this static gate.
const PROPERTY_READ_ALLOWLIST = {
  'web.searchProviders': { surface: 'runtime-private', package: '@deepseek-ai/dsh-web', note: 'private in the installed .d.ts, live Map instance field in lib/index.js' },
  'web.fetchProviders': { surface: 'runtime-private', package: '@deepseek-ai/dsh-web', note: 'private in the installed .d.ts, live Map instance field in lib/index.js' },
  'web.config': { surface: 'runtime-private', package: '@deepseek-ai/dsh-web', note: 'private in the installed .d.ts; the reviewed rc.5 read is `web.config?.searchProvider?.get?.()`' },
  'web.searchProviderId': { surface: 'legacy-fallback', package: '@deepseek-ai/dsh-web', note: 'rc.2 runtime field, removed in 0.2.1; read only as a fallback behind the rc.5 `config.searchProvider.get()` probe' },
  'web.fetchProviderId': { surface: 'legacy-fallback', package: '@deepseek-ai/dsh-web', note: 'rc.2 runtime field, removed in 0.2.1; read only as a fallback behind the rc.5 `config.fetchProvider.get()` probe' },
}

// Only these services get generic property-read checking: their fields are the
// reviewed coupling this gate exists to catch, and file-wide variable
// attribution is heuristic (a local named `linear` or `tools` can shadow a
// service handle, and reading a response object is not reading the service).
// Reads on other services are reported as ignored scope, never silently
// certified.
const PROPERTY_READ_SURFACES = new Set(Object.keys(PROPERTY_READ_ALLOWLIST).map((label) => label.slice(0, label.indexOf('.'))))

// Configurations whose plugin deliberately exports no Config schema but whose
// keys are read by another in-package function. Fail-closed is the default;
// these are reviewed exceptions, reported as explicit `unverifiable` lines and
// covered by the real mount e2e (tests/rc2-registration.test.mjs). Anything not
// listed here that has config but no exported Config schema still fails.
const UNVERIFIABLE_ROW_CONFIG_ALLOWLIST = {
  'plan-mode': '@deepseek-ai/dsh-plan-mode exports no Config (its resolveConfig() reads `section`); mount e2e covers the row',
}
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex')
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

// ── CLI ─────────────────────────────────────────────────────────────────────
function parseArgs(argv) {
  const options = {
    dsh: null,
    json: false,
    root: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
    composition: null,
    src: null,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--json') options.json = true
    else if (arg === '--dsh') options.dsh = argv[++index] ?? null
    else if (arg === '--root') options.root = path.resolve(argv[++index] ?? '.')
    else if (arg === '--composition') options.composition = path.resolve(argv[++index] ?? '')
    else if (arg === '--src') options.src = path.resolve(argv[++index] ?? '')
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/verify-dsh-compat.mjs [--dsh <path>] [--json] [--root <dir>] [--composition <file>] [--src <dir>]')
      process.exit(0)
    } else {
      console.error(`verify-dsh-compat: unknown argument "${arg}"`)
      process.exit(2)
    }
  }
  options.composition ??= path.join(options.root, 'agent.cordis.yml')
  options.src ??= path.join(options.root, 'src')
  return options
}

// ── installed-tree resolution ───────────────────────────────────────────────
/** Parse a dsh package.json candidate into `{ anchor, version, modulesDir }`. */
function anchorFromManifest(candidate) {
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
function anchorFromPath(candidate) {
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
function compareVersions(left, right) {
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
  // A release outranks its prereleases; prerelease strings compare lexically.
  if (a.pre === '') return 1
  if (b.pre === '') return -1
  return a.pre < b.pre ? -1 : 1
}

/** Find the `@deepseek-ai/dsh/package.json` above a `dsh` executable. */
function anchorFromExecutable(executable) {
  let real
  try {
    real = fs.realpathSync(executable)
  } catch {
    return null
  }
  let current = path.dirname(real)
  for (;;) {
    const direct = anchorFromManifest(path.join(current, 'package.json'))
    if (direct) return direct.name === DSH_PACKAGE ? direct : null
    const nested = anchorFromManifest(path.join(current, 'node_modules', DSH_SCOPE, 'dsh', 'package.json'))
    if (nested) return nested
    const sibling = anchorFromManifest(path.join(current, DSH_SCOPE, 'dsh', 'package.json'))
    if (sibling) return sibling
    const parent = path.dirname(current)
    if (parent === current) return null
    current = parent
  }
}

function findOnPath() {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue
    const candidate = path.join(dir, process.platform === 'win32' ? 'dsh.cmd' : 'dsh')
    try {
      fs.accessSync(candidate, fs.constants.X_OK)
    } catch {
      continue
    }
    const anchor = anchorFromExecutable(candidate)
    if (anchor) return { ...anchor, via: 'PATH' }
  }
  return null
}

function findNpx() {
  const base = path.join(os.homedir(), '.npm', '_npx')
  let entries = []
  try {
    entries = fs.readdirSync(base)
  } catch {
    return null
  }
  const found = []
  for (const entry of entries) {
    const anchor = anchorFromManifest(path.join(base, entry, 'node_modules', DSH_SCOPE, 'dsh', 'package.json'))
    if (anchor) found.push(anchor)
  }
  if (found.length === 0) return null
  found.sort((left, right) => compareVersions(left.version, right.version))
  return { ...found[found.length - 1], via: 'npx cache' }
}

/**
 * Resolve the installed DSH tree.
 * @returns `{ ok: true, anchor, version, modulesDir, via } | { ok: false, message }`
 */
function resolveInstall(options) {
  if (options.dsh) {
    const found = anchorFromPath(options.dsh)
    if (!found.anchor) {
      return {
        ok: false,
        message: `--dsh "${options.dsh}" is not a ${DSH_PACKAGE} installation (looked for: ${found.tried.join(', ')}).`,
      }
    }
    return { ok: true, ...found.anchor, via: '--dsh' }
  }
  if (process.env.DSH_INSTALL_ANCHOR) {
    const found = anchorFromPath(process.env.DSH_INSTALL_ANCHOR)
    if (!found.anchor) {
      return {
        ok: false,
        message: `DSH_INSTALL_ANCHOR="${process.env.DSH_INSTALL_ANCHOR}" is not a ${DSH_PACKAGE} installation (looked for: ${found.tried.join(', ')}).`,
      }
    }
    return { ok: true, ...found.anchor, via: 'DSH_INSTALL_ANCHOR' }
  }
  const onPath = findOnPath()
  if (onPath) return { ok: true, ...onPath }
  const npx = findNpx()
  if (npx) return { ok: true, ...npx }
  return {
    ok: false,
    message: `no ${DSH_PACKAGE} installation found. Pass --dsh <path to the @deepseek-ai/dsh package.json or its node_modules tree>, `
      + 'set DSH_INSTALL_ANCHOR, or put `dsh` on PATH.',
  }
}

// ── composition parsing (same entry-list dialect the Loader mounts) ─────────
const JsExprType = new yaml.Type('tag:yaml.org,2002:js', {
  kind: 'scalar',
  resolve: (data) => typeof data === 'string',
  construct: (data) => ({ [JS_EXPR_KEY]: data }),
})
const ENTRY_LIST_SCHEMA = yaml.JSON_SCHEMA.extend(JsExprType)

/** Walk the nested composition, yielding `{ row, locator, groupIds }`. */
function* walkRows(entries, locator = 'agent.cordis.yml', groupIds = []) {
  if (!Array.isArray(entries)) return
  for (let index = 0; index < entries.length; index += 1) {
    const row = entries[index]
    const rowLocator = `${locator}[${index}]`
    yield { row, locator: rowLocator, groupIds }
    if (isPlainObject(row) && Array.isArray(row.config)) {
      const id = typeof row.id === 'string' ? row.id : `#${index}`
      yield* walkRows(row.config, `${rowLocator}(${id})`, [...groupIds, id])
    }
  }
}

/** Recursively collect every `!!js` expression string in a tree. */
function collectJsExpressions(value, found = []) {
  if (Array.isArray(value)) {
    for (const item of value) collectJsExpressions(item, found)
  } else if (isPlainObject(value)) {
    if (typeof value[JS_EXPR_KEY] === 'string') found.push(value[JS_EXPR_KEY])
    else for (const key of Object.keys(value)) collectJsExpressions(value[key], found)
  }
  return found
}

/** Replace `{ __jsExpr }` markers with the declaration's serialized marker. */
function normalizeJsExpressions(value) {
  if (Array.isArray(value)) return value.map(normalizeJsExpressions)
  if (isPlainObject(value)) {
    if (typeof value[JS_EXPR_KEY] === 'string') return { [DECLARED_JS_EXPR_KEY]: value[JS_EXPR_KEY] }
    const out = {}
    for (const key of Object.keys(value)) out[key] = normalizeJsExpressions(value[key])
    return out
  }
  return value
}

/**
 * Inverse of {@link normalizeJsExpressions}: turn the generated declaration's
 * `__autoresearchJsExpr` markers back into the composition's `__jsExpr` shape so
 * ONE collector can compare both trees. The generated declaration serializes
 * every `!!js` expression under the marker key, so collecting it with the
 * composition marker alone silently yields [] — the bug this inverse exists to
 * prevent.
 */
function denormalizeJsExpressions(value) {
  if (Array.isArray(value)) return value.map(denormalizeJsExpressions)
  if (isPlainObject(value)) {
    if (typeof value[DECLARED_JS_EXPR_KEY] === 'string') return { [JS_EXPR_KEY]: value[DECLARED_JS_EXPR_KEY] }
    const out = {}
    for (const key of Object.keys(value)) out[key] = denormalizeJsExpressions(value[key])
    return out
  }
  return value
}

/** Drop config keys whose value defers to a runtime `!!js` expression. */
function partitionDeferred(config) {
  const deferred = []
  const copy = {}
  for (const key of Object.keys(config)) {
    if (collectJsExpressions(config[key]).length > 0) deferred.push(key)
    else copy[key] = config[key]
  }
  return { copy, deferred }
}

/** Extract one top-level JSON array literal that follows `marker` in source. */
function extractJsonArray(source, marker) {
  const markerIndex = source.indexOf(marker)
  if (markerIndex < 0) return null
  const start = source.indexOf('[', markerIndex)
  if (start < 0) return null
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < source.length; index += 1) {
    const character = source[index]
    if (inString) {
      if (escaped) escaped = false
      else if (character === '\\') escaped = true
      else if (character === '"') inString = false
      continue
    }
    if (character === '"') inString = true
    else if (character === '[') depth += 1
    else if (character === ']') {
      depth -= 1
      if (depth === 0) {
        try {
          return JSON.parse(source.slice(start, index + 1))
        } catch {
          return null
        }
      }
    }
  }
  return null
}

// ── report accumulation ─────────────────────────────────────────────────────
function createReport() {
  const checks = []
  const failures = []
  // Facts the gate cannot certify statically but must state explicitly instead
  // of passing off as verified. They are neither hidden nor fatal by default;
  // the individual check decides whether a gap is acceptable (reviewed
  // allowlist) or measured drift (failure).
  const unverifiable = []
  const addCheck = (id, ok, details = {}) => {
    checks.push({ id, ok, ...details })
    return ok
  }
  const addFailure = (failure) => {
    failures.push(failure)
    return false
  }
  const addUnverifiable = (entry) => {
    unverifiable.push(entry)
    return true
  }
  return { checks, addCheck, failures, addFailure, unverifiable, addUnverifiable }
}

// ── installed-surface readers ───────────────────────────────────────────────
/** Resolve a plugin specifier inside the installed tree and import it. */
function installedImporter(modulesDir) {
  const requireFromModules = createRequire(path.join(modulesDir, 'noop.cjs'))
  return async (specifier) => {
    const resolved = requireFromModules.resolve(specifier)
    if (!path.resolve(resolved).startsWith(path.resolve(modulesDir) + path.sep)) {
      throw new Error(`package "${specifier}" resolved outside the installed tree: ${resolved}`)
    }
    const module = await import(pathToFileURL(resolved).href)
    const packageName = specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0]
    let packageManifest = null
    try {
      packageManifest = JSON.parse(fs.readFileSync(path.join(modulesDir, packageName, 'package.json'), 'utf8'))
    } catch { /* absent manifest is reported by the caller */ }
    return { resolved, module, packageName, version: packageManifest?.version ?? null }
  }
}

/** The schemastery Config exported by a loaded plugin module, if any. */
function configSchemaOf(module) {
  for (const candidate of [module?.Config, module?.default?.Config]) {
    if (candidate !== undefined && candidate !== null && (candidate.dict !== undefined || typeof candidate['~standard']?.validate === 'function')) return candidate
  }
  return null
}

/** A loaded module must expose something the Loader can apply. */
function pluginShapeOf(module) {
  const plugin = module?.default ?? module
  if (typeof plugin === 'function') return { ok: true }
  if (!isPlainObject(plugin)) return { ok: false, message: 'module exports no plugin object' }
  if (typeof plugin.apply !== 'function') return { ok: false, message: 'module exports no apply() function' }
  return { ok: true }
}

/**
 * Declared Context services from every installed package's .d.ts augmentations.
 * Returns the declared service names AND, for method verification, the declared
 * service type with the package that declares it.
 */
function collectContextServices(modulesDir) {
  const services = new Set()
  const augmentations = new Map()
  const files = []
  const walk = (directory) => {
    let entries
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const child = path.join(directory, entry.name)
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && entry.name !== 'dist') walk(child)
      } else if (entry.isFile() && entry.name.endsWith('.d.ts')) {
        files.push(child)
      }
    }
  }
  walk(path.join(modulesDir, DSH_SCOPE))
  const extractBlock = (text, startIndex) => {
    const open = text.indexOf('{', startIndex)
    if (open < 0) return null
    let depth = 0
    for (let index = open; index < text.length; index += 1) {
      if (text[index] === '{') depth += 1
      else if (text[index] === '}') {
        depth -= 1
        if (depth === 0) return text.slice(open + 1, index)
      }
    }
    return null
  }
  for (const file of files) {
    let text
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch {
      continue
    }
    const packageName = path.relative(path.join(modulesDir, DSH_SCOPE), file).split(path.sep)[0]
    let index = 0
    while ((index = text.indexOf('interface Context', index)) >= 0) {
      const body = extractBlock(text, index)
      if (body !== null) {
        // Top-level property declarations only; nested object types are members.
        let depth = 0
        let token = ''
        const flush = () => {
          const match = /^\s*(?:readonly\s+)?([A-Za-z_$][\w$]*)\??\s*:\s*([A-Za-z_$][\w$.]*)/.exec(token)
          if (match && depth === 0) {
            services.add(match[1])
            const typeName = match[2].split('.').pop()
            if (!augmentations.has(match[1])) augmentations.set(match[1], [])
            augmentations.get(match[1]).push({ type: typeName, package: packageName, file })
          }
          token = ''
        }
        for (const character of body) {
          if (character === '{' || character === '(' || character === '[' || character === '<') depth += 1
          else if (character === '}' || character === ')' || character === ']' || character === '>') depth = Math.max(0, depth - 1)
          if (character === ';' || character === '\n') flush()
          else token += character
        }
        flush()
      }
      index += 'interface Context'.length
    }
  }
  return { services, augmentations, filesScanned: files.length }
}

/** sha256 over every installed `@deepseek-ai` package `name@version`. */
function surfaceDigestOf(modulesDir) {
  const scopeDir = path.join(modulesDir, DSH_SCOPE)
  const entries = fs.readdirSync(scopeDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
  const lines = []
  for (const entry of entries) {
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(scopeDir, entry.name, 'package.json'), 'utf8'))
      if (typeof manifest.name === 'string' && typeof manifest.version === 'string') lines.push(`${manifest.name}@${manifest.version}`)
    } catch { /* not a package directory */ }
  }
  lines.sort(byCodeUnit)
  return sha256(lines.join('\n'))
}

// ── checks ──────────────────────────────────────────────────────────────────
async function checkComposition(options, report) {
  let parsed
  try {
    parsed = yaml.load(fs.readFileSync(options.composition, 'utf8'), { schema: ENTRY_LIST_SCHEMA })
  } catch (error) {
    report.addFailure({
      check: 'composition',
      row: path.relative(options.root, options.composition),
      key: null,
      expected: 'a parseable Cordis entry list',
      actual: error.message,
    })
    return report.addCheck('composition', false, { rows: 0 })
  }
  const entries = Array.isArray(parsed) ? parsed : []
  const rows = [...walkRows(entries)]
  const ids = new Set()
  let packageRows = 0
  let customRows = 0
  let groupRows = 0
  for (const { row, locator } of rows) {
    if (!isPlainObject(row)) {
      report.addFailure({ check: 'composition', row: locator, key: null, expected: 'row object', actual: typeof row })
      continue
    }
    if (typeof row.id !== 'string' || row.id.length === 0) {
      report.addFailure({ check: 'composition', row: locator, key: 'id', expected: 'non-empty string', actual: String(row.id) })
    } else if (ids.has(row.id)) {
      report.addFailure({ check: 'composition', row: locator, key: 'id', expected: 'unique row ids', actual: `duplicate id "${row.id}"` })
    } else {
      ids.add(row.id)
    }
    if (typeof row.name !== 'string' || row.name.length === 0) {
      report.addFailure({ check: 'composition', row: locator, key: 'name', expected: 'non-empty plugin specifier', actual: String(row.name) })
      continue
    }
    if (row.name === 'cordis:group') {
      groupRows += 1
      if (row.group !== true || !Array.isArray(row.config)) {
        report.addFailure({
          check: 'composition',
          row: row.id ?? locator,
          key: 'config',
          expected: 'group:true with a config entry list',
          actual: `group=${String(row.group)} config=${Array.isArray(row.config) ? 'array' : typeof row.config}`,
        })
      }
    } else if (row.name.startsWith('./') || row.name.startsWith('../')) {
      customRows += 1
    } else if (row.name.startsWith(DSH_SCOPE + '/')) {
      packageRows += 1
    } else {
      report.addFailure({
        check: 'composition',
        row: row.id ?? locator,
        key: 'name',
        expected: `a ${DSH_SCOPE} package, cordis:group, or ./-relative module`,
        actual: row.name,
      })
    }
  }
  return report.addCheck('composition', !report.failures.some((failure) => failure.check === 'composition'), {
    file: path.relative(options.root, options.composition),
    rows: rows.length,
    groupRows,
    packageRows,
    customRows,
    jsExpressions: collectJsExpressions(entries).length,
  })
}

async function checkPackages(rows, report, install, importInstalled) {
  const loaded = new Map()
  const failuresBefore = report.failures.length
  for (const { row, locator } of rows) {
    if (!isPlainObject(row) || typeof row.name !== 'string') continue
    if (row.name === 'cordis:group' || row.name.startsWith('./') || row.name.startsWith('../')) continue
    try {
      const result = await importInstalled(row.name)
      const shape = pluginShapeOf(result.module)
      if (!shape.ok) {
        report.addFailure({
          check: 'packages',
          row: row.id ?? locator,
          key: 'apply',
          expected: 'module exports a plugin with apply()',
          actual: shape.message,
        })
        continue
      }
      loaded.set(row.id ?? locator, { row, ...result })
    } catch (error) {
      report.addFailure({
        check: 'packages',
        row: row.id ?? locator,
        key: 'name',
        expected: `package "${row.name}" resolvable inside ${install.modulesDir}`,
        actual: error.code ?? error.message,
      })
    }
  }
  return report.addCheck('packages', report.failures.length === failuresBefore, {
    imported: loaded.size,
    dshVersion: install.version,
  }) && loaded
}

function checkConfigs(rows, loaded, report) {
  const failuresBefore = report.failures.length
  let configuredRows = 0
  let deferredKeys = 0
  for (const { row, locator } of rows) {
    if (!isPlainObject(row) || !isPlainObject(row.config) || typeof row.name !== 'string') continue
    if (row.name === 'cordis:group') continue
    const rowId = row.id ?? locator
    configuredRows += 1
    if (row.name.startsWith('./') || row.name.startsWith('../')) {
      report.addFailure({
        check: 'config',
        row: rowId,
        key: null,
        expected: 'a custom row that exports Config so its configuration is verifiable',
        actual: 'custom row declares config but exports no Config schema',
      })
      continue
    }
    const entry = loaded.get(rowId)
    if (!entry) continue // package import already failed and was reported
    const schema = configSchemaOf(entry.module)
    if (!schema) {
      const allowlisted = UNVERIFIABLE_ROW_CONFIG_ALLOWLIST[rowId]
      if (allowlisted) {
        // A reviewed exception: the row is deliberately used, the key is read
        // by the package itself, and the mount e2e proves the row activates.
        // Stated explicitly — never passed off as verified.
        report.addUnverifiable({
          check: 'config',
          row: rowId,
          key: Object.keys(row.config).join(', '),
          expected: 'a value validated against an exported Config schema',
          actual: `${allowlisted}; keys ${JSON.stringify(Object.keys(row.config))} are unverifiable statically`,
        })
      } else {
        report.addFailure({
          check: 'config',
          row: rowId,
          key: null,
          expected: 'plugin exports a Config schema (or a reviewed UNVERIFIABLE_ROW_CONFIG_ALLOWLIST entry)',
          actual: `plugin "${row.name}" declares no Config; its ${Object.keys(row.config).length} config key(s) are unverifiable`,
        })
      }
      continue
    }
    const dictionary = schema.dict ?? {}
    const supported = Object.keys(dictionary)
    for (const key of Object.keys(row.config)) {
      if (!(key in dictionary)) {
        report.addFailure({
          check: 'config',
          row: rowId,
          key,
          expected: `one of: ${supported.join(', ')}`,
          actual: `unsupported key "${key}" on ${row.name}@${entry.version ?? installVersionFor(entry)}`,
        })
      }
    }
    const { copy, deferred } = partitionDeferred(row.config)
    deferredKeys += deferred.length
    if (Object.keys(copy).length === 0) continue
    const validate = schema['~standard']?.validate
    if (typeof validate !== 'function') {
      report.addFailure({
        check: 'config',
        row: rowId,
        key: null,
        expected: 'Config exposing ~standard.validate',
        actual: 'Config has no validator; values unverifiable',
      })
      continue
    }
    try {
      const result = validate(copy)
      if (result?.issues?.length) {
        for (const issue of result.issues) {
          report.addFailure({
            check: 'config',
            row: rowId,
            key: Array.isArray(issue.path) ? issue.path.join('.') : null,
            expected: `valid value for ${row.name}`,
            actual: String(issue.message ?? issue),
          })
        }
      }
    } catch (error) {
      report.addFailure({
        check: 'config',
        row: rowId,
        key: null,
        expected: `valid value for ${row.name}`,
        actual: error.message,
      })
    }
  }
  return report.addCheck('config', report.failures.length === failuresBefore, { configuredRows, deferredKeys })
}

function installVersionFor(entry) {
  return entry.version ?? 'unknown'
}

async function checkCustomRows(rows, report, options, manifest) {
  const failuresBefore = report.failures.length
  let imported = 0
  for (const { row, locator } of rows) {
    if (!isPlainObject(row) || typeof row.name !== 'string') continue
    if (!row.name.startsWith('./') && !row.name.startsWith('../')) continue
    const rowId = row.id ?? locator
    const absolute = path.resolve(path.dirname(options.composition), row.name)
    if (!absolute.startsWith(path.resolve(options.root) + path.sep)) {
      report.addFailure({
        check: 'custom-rows',
        row: rowId,
        key: 'name',
        expected: 'a module inside the checkout root',
        actual: row.name,
      })
      continue
    }
    let source
    try {
      source = fs.readFileSync(absolute)
    } catch (error) {
      report.addFailure({ check: 'custom-rows', row: rowId, key: 'name', expected: 'an existing module', actual: `${row.name} (${error.code ?? error.message})` })
      continue
    }
    const relative = path.relative(options.root, absolute).split(path.sep).join('/')
    const expectedHash = manifest.files?.[relative]
    if (expectedHash === undefined) {
      report.addFailure({
        check: 'custom-rows',
        row: rowId,
        key: 'name',
        expected: `"${relative}" present in tools/build-manifest.json`,
        actual: 'module is not an installed build artifact (stale composition pin?)',
      })
    } else if (sha256(source) !== expectedHash) {
      report.addFailure({
        check: 'custom-rows',
        row: rowId,
        key: 'name',
        expected: `sha256 ${expectedHash}`,
        actual: `sha256 ${sha256(source)} for ${relative}`,
      })
    }
    try {
      const module = await import(pathToFileURL(absolute).href)
      const shape = pluginShapeOf(module)
      if (!shape.ok) {
        report.addFailure({ check: 'custom-rows', row: rowId, key: 'apply', expected: 'module exports a plugin with apply()', actual: shape.message })
      } else {
        imported += 1
      }
    } catch (error) {
      report.addFailure({ check: 'custom-rows', row: rowId, key: 'name', expected: 'importable module', actual: error.message })
    }
  }
  return report.addCheck('custom-rows', report.failures.length === failuresBefore, { imported })
}

/** Read the generated declaration and split its composition + re-anchoring text. */
function readGeneratedArtifacts(options, report) {
  const declarationPath = path.join(options.root, 'tools', 'preset-declare.mjs')
  let declarationSource
  try {
    declarationSource = fs.readFileSync(declarationPath, 'utf8')
  } catch (error) {
    report.addFailure({
      check: 'declaration',
      row: 'tools/preset-declare.mjs',
      key: null,
      expected: 'a generated preset declaration',
      actual: error.code ?? error.message,
    })
    return null
  }
  let bundlePackage = null
  let patchText = null
  try {
    bundlePackage = JSON.parse(fs.readFileSync(path.join(options.root, 'bundle.package.json'), 'utf8'))
  } catch (error) {
    report.addFailure({ check: 'declaration', row: 'bundle.package.json', key: null, expected: 'a bundle package manifest', actual: error.code ?? error.message })
  }
  try {
    patchText = fs.readFileSync(path.join(options.root, 'cordis.patch.yml'), 'utf8')
  } catch (error) {
    report.addFailure({ check: 'declaration', row: 'cordis.patch.yml', key: null, expected: 'a generated bundle patch', actual: error.code ?? error.message })
  }
  return {
    declarationPath,
    declarationSource,
    composition: extractJsonArray(declarationSource, 'const COMPOSITION = '),
    bundlePackage,
    patchText,
  }
}

async function checkJsExpressions(rows, artifacts, compositionEntries, report) {
  const failuresBefore = report.failures.length
  const fromComposition = collectJsExpressions(compositionEntries)
  // The declaration serializes the SAME expressions under its own marker; map
  // them back so one collector compares both trees. Collecting the declaration
  // with the composition marker alone yields [] and makes this check vacuous.
  const fromDeclaration = artifacts.composition
    ? collectJsExpressions(denormalizeJsExpressions(artifacts.composition))
    : []
  const sortedComposition = [...fromComposition].sort(byCodeUnit)
  const sortedDeclaration = [...fromDeclaration].sort(byCodeUnit)
  if (JSON.stringify(sortedComposition) !== JSON.stringify(sortedDeclaration)) {
    const missing = sortedComposition.filter((expression) => !sortedDeclaration.includes(expression))
    const unexpected = sortedDeclaration.filter((expression) => !sortedComposition.includes(expression))
    report.addFailure({
      check: 'js-expressions',
      row: 'tools/preset-declare.mjs',
      key: null,
      expected: `${sortedComposition.length} composition expression(s) re-anchored into the declaration`,
      actual: `${sortedDeclaration.length} declaration expression(s); missing=${JSON.stringify(missing)} unexpected=${JSON.stringify(unexpected)}`,
    })
  }
  for (const expression of fromComposition) {
    try {
      // Parse only: the Loader evaluates these against its own context at mount.
      // eslint-disable-next-line no-new-func
      new Function('baseUrl', `return (${expression})`)
    } catch (error) {
      report.addFailure({
        check: 'js-expressions',
        row: 'agent.cordis.yml',
        key: '!!js',
        expected: 'a syntactically valid Loader expression',
        actual: `${expression} (${error.message})`,
      })
    }
  }
  for (const marker of ['__autoresearchJsExpr', '.split("baseUrl").join(', 'new URL(out.name, PRESET_ROOT).href']) {
    if (!artifacts.declarationSource.includes(marker)) {
      report.addFailure({
        check: 'js-expressions',
        row: 'tools/preset-declare.mjs',
        key: null,
        expected: `re-anchoring logic present: ${marker}`,
        actual: 'generated declaration lost its bundle-root re-anchoring',
      })
    }
  }
  return report.addCheck('js-expressions', report.failures.length === failuresBefore, { expressions: fromComposition.length })
}

async function checkDeclaration(artifacts, compositionEntries, report) {
  const failuresBefore = report.failures.length
  if (!artifacts.composition) {
    report.addFailure({
      check: 'declaration',
      row: 'tools/preset-declare.mjs',
      key: 'COMPOSITION',
      expected: 'an embedded composition array',
      actual: 'not found or not valid JSON',
    })
    return report.addCheck('declaration', false, {})
  }
  try {
    const module = await import(pathToFileURL(artifacts.declarationPath).href)
    if (typeof module.apply !== 'function') {
      report.addFailure({ check: 'declaration', row: 'tools/preset-declare.mjs', key: 'apply', expected: 'exported apply()', actual: typeof module.apply })
    }
    const inject = Array.isArray(module.inject) ? module.inject : []
    if (!inject.includes('agentPresets')) {
      report.addFailure({ check: 'declaration', row: 'tools/preset-declare.mjs', key: 'inject', expected: '["agentPresets"]', actual: JSON.stringify(inject) })
    }
  } catch (error) {
    report.addFailure({ check: 'declaration', row: 'tools/preset-declare.mjs', key: null, expected: 'importable declaration module', actual: error.message })
  }
  if (!/agentPresets\s*\.\s*register\s*\(/.test(artifacts.declarationSource)) {
    report.addFailure({
      check: 'declaration',
      row: 'tools/preset-declare.mjs',
      key: 'register',
      expected: 'agentPresets.register() call',
      actual: 'no register() call in the generated declaration',
    })
  }
  if (!artifacts.declarationSource.includes('import.meta.url')) {
    report.addFailure({
      check: 'declaration',
      row: 'tools/preset-declare.mjs',
      key: 'PRESET_ROOT',
      expected: 'root resolved from import.meta.url',
      actual: 'declaration does not anchor children to the installed bundle',
    })
  }
  const expectedComposition = normalizeJsExpressions(compositionEntries)
  if (JSON.stringify(expectedComposition) !== JSON.stringify(artifacts.composition)) {
    report.addFailure({
      check: 'declaration',
      row: 'tools/preset-declare.mjs',
      key: 'COMPOSITION',
      expected: 'the declaration reflects agent.cordis.yml exactly (run `npm run build:preset`)',
      actual: 'generated declaration is stale relative to the composition',
    })
  }
  const declarationRoot = path.dirname(path.dirname(artifacts.declarationPath))
  for (const { row, locator } of walkRows(artifacts.composition ?? [])) {
    if (!isPlainObject(row) || typeof row.name !== 'string') continue
    if (!row.name.startsWith('./') && !row.name.startsWith('../')) continue
    const child = path.resolve(declarationRoot, row.name)
    if (!fs.existsSync(child)) {
      report.addFailure({
        check: 'declaration',
        row: row.id ?? locator,
        key: 'name',
        expected: 'an installed child module next to the declaration',
        actual: `${row.name} does not exist under ${declarationRoot}`,
      })
    }
  }
  // Bundle wiring: the profile reaches the declaration only through this patch.
  if (artifacts.bundlePackage) {
    if (artifacts.bundlePackage.dsh?.bundle?.patch !== './cordis.patch.yml') {
      report.addFailure({
        check: 'declaration',
        row: 'bundle.package.json',
        key: 'dsh.bundle.patch',
        expected: './cordis.patch.yml',
        actual: String(artifacts.bundlePackage.dsh?.bundle?.patch),
      })
    }
    if (typeof artifacts.bundlePackage.name !== 'string' || artifacts.bundlePackage.name.length === 0) {
      report.addFailure({ check: 'declaration', row: 'bundle.package.json', key: 'name', expected: 'a package name', actual: String(artifacts.bundlePackage.name) })
    }
  }
  if (artifacts.patchText !== null) {
    let patch = null
    try {
      patch = yaml.load(artifacts.patchText)
    } catch (error) {
      report.addFailure({ check: 'declaration', row: 'cordis.patch.yml', key: null, expected: 'valid YAML', actual: error.message })
    }
    const inserted = Array.isArray(patch) ? patch.flatMap((entry) => Array.isArray(entry?.insert) ? entry.insert : []) : []
    const declarationRow = inserted.find((row) => row?.name === './tools/preset-declare.mjs')
    if (!declarationRow) {
      report.addFailure({
        check: 'declaration',
        row: 'cordis.patch.yml',
        key: 'insert',
        expected: 'a row mounting ./tools/preset-declare.mjs',
        actual: JSON.stringify(inserted.map((row) => row?.name)),
      })
    }
  }
  return report.addCheck('declaration', report.failures.length === failuresBefore, {
    childRows: [...walkRows(artifacts.composition ?? [])].length,
  })
}

function checkServices(options, install, report) {
  const failuresBefore = report.failures.length
  const consumed = new Map()
  const provided = new Set()
  let files = []
  try {
    files = readPresetSources(options)
  } catch (error) {
    report.addFailure({
      check: 'services',
      row: path.relative(options.root, options.src),
      key: null,
      expected: 'the preset source directory',
      actual: error.code ?? error.message,
    })
    return report.addCheck('services', false, { consumed: 0 })
  }
  const consumePattern = /ctx\.get\(\s*(['"])([^'"]+)\1\s*\)/g
  // A preset facet may provide a service into its own isolated realm; that
  // service is declared HERE, not by an installed package.
  const providePattern = /(?:ctx\.)?provide\(\s*(['"])([^'"]+)\1/g
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8')
    const relative = path.relative(options.root, file)
    for (const match of text.matchAll(consumePattern)) {
      const name = match[2]
      if (!consumed.has(name)) consumed.set(name, new Set())
      consumed.get(name).add(relative)
    }
    for (const match of text.matchAll(providePattern)) provided.add(match[2])
  }
  const declared = collectContextServices(install.modulesDir)
  for (const [name, sources] of [...consumed].sort(byCodeUnit)) {
    if (declared.services.has(name) || provided.has(name)) continue
    report.addFailure({
      check: 'services',
      row: [...sources].join(', '),
      key: name,
      expected: `ctx.${name} declared by an installed package's Context augmentation (or provided by this preset)`,
      actual: `not declared anywhere in ${declared.filesScanned} installed .d.ts files and not provided by the preset (DSH ${install.version})`,
    })
  }
  return report.addCheck('services', report.failures.length === failuresBefore, {
    consumed: [...consumed.keys()].sort(byCodeUnit),
    presetProvided: [...provided].sort(byCodeUnit),
    declaredServices: declared.services.size,
    dtsFiles: declared.filesScanned,
  })
}

// ── service method/field surface ────────────────────────────────────────────
// A service that keeps its NAME but loses a METHOD is exactly the 0.2.1
// breakage class (`subagents.start` → `startActivation`, removed WebRuntime
// provider-id fields). Names-only verification cannot see it, so this pass
// resolves every consumed service to its installed Context-augmentation type and
// checks the members the preset actually calls.

/** Blank string/template/comment content while keeping code shape and lines. */
function stripJsStringsAndComments(source) {
  const out = []
  let state = 'code'
  let quote = ''
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index]
    const next = source[index + 1]
    if (state === 'code') {
      if (character === '/' && next === '/') { state = 'line-comment'; out.push('  '); index += 1; continue }
      if (character === '/' && next === '*') { state = 'block-comment'; out.push('  '); index += 1; continue }
      if (character === "'" || character === '"' || character === '`') { state = 'string'; quote = character; out.push(' ', character === '`' ? ' ' : ' '); continue }
      out.push(character)
      continue
    }
    if (state === 'line-comment') {
      if (character === '\n') { state = 'code'; out.push('\n') } else out.push(' ')
      continue
    }
    if (state === 'block-comment') {
      if (character === '*' && next === '/') { state = 'code'; out.push('  '); index += 1; continue }
      out.push(character === '\n' ? '\n' : ' ')
      continue
    }
    // string/template
    if (character === '\\') { out.push('  '); index += 1; continue }
    if (character === quote) { state = 'code'; out.push(' ') ; continue }
    out.push(character === '\n' ? '\n' : ' ')
  }
  return out.join('')
}

/** Preset source files scanned by the service-surface checks. */
function readPresetSources(options) {
  const files = []
  const walk = (directory) => {
    let entries
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const child = path.join(directory, entry.name)
      if (entry.isDirectory()) walk(child)
      else if (entry.isFile() && entry.name.endsWith('.mjs')) files.push(child)
    }
  }
  walk(options.src)
  return files.sort(byCodeUnit)
}

/** Brace-match one block starting at the first `{` at or after `start`. */
function extractBraceBlock(text, start) {
  const open = text.indexOf('{', start)
  if (open < 0) return null
  let depth = 0
  for (let index = open; index < text.length; index += 1) {
    if (text[index] === '{') depth += 1
    else if (text[index] === '}') {
      depth -= 1
      if (depth === 0) return text.slice(open + 1, index)
    }
  }
  return null
}

const DECLARATION_MODIFIERS = '(?:(?:public|private|protected|static|async|readonly|get|set|abstract|override|declare)\\s+)*'
const METHOD_MEMBER = new RegExp(`^\\s*${DECLARATION_MODIFIERS}([A-Za-z_$][\\w$]*)\\s*(?:<[^>]*>)?\\s*\\(`)
const PROPERTY_MEMBER = new RegExp(`^\\s*${DECLARATION_MODIFIERS}([A-Za-z_$][\\w$]*)\\??\\s*[:(]`)

/** Index every installed class/interface declaration: member names + bases. */
function buildTypeMemberIndex(modulesDir) {
  const index = new Map() // `${package}\0${type}` -> { package, type, members, publicMembers, bases }
  const files = []
  const walk = (directory) => {
    let entries
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const child = path.join(directory, entry.name)
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && entry.name !== 'dist') walk(child)
      } else if (entry.isFile() && entry.name.endsWith('.d.ts')) {
        files.push(child)
      }
    }
  }
  walk(path.join(modulesDir, DSH_SCOPE))
  const declaration = /(?:export\s+)?(?:declare\s+)?(?:abstract\s+)?(class|interface)\s+([A-Za-z_$][\w$]*)([^{;]*)\{/g
  for (const file of files) {
    let text
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch {
      continue
    }
    const packageName = path.relative(path.join(modulesDir, DSH_SCOPE), file).split(path.sep)[0]
    let match
    declaration.lastIndex = 0
    while ((match = declaration.exec(text)) !== null) {
      const typeName = match[2]
      const header = match[3] ?? ''
      const body = extractBraceBlock(text, match.index + match[0].length - 1)
      if (body === null) continue
      const key = `${packageName}\0${typeName}`
      let entry = index.get(key)
      if (!entry) {
        entry = { package: packageName, type: typeName, members: new Set(), publicMembers: new Set(), bases: [] }
        index.set(key, entry)
      }
      const baseMatch = /extends\s+([A-Za-z_$][\w$.]*)/.exec(header)
      if (baseMatch) entry.bases.push(baseMatch[1].split('.').pop())
      for (const line of body.split('\n')) {
        const method = METHOD_MEMBER.exec(line)
        if (method) {
          entry.members.add(method[1])
          if (!/\bprivate\b/.test(line.slice(0, line.indexOf(method[1])))) entry.publicMembers.add(method[1])
          continue
        }
        const property = PROPERTY_MEMBER.exec(line)
        if (property) {
          entry.members.add(property[1])
          if (!/\bprivate\b/.test(line.slice(0, line.indexOf(property[1])))) entry.publicMembers.add(property[1])
        }
      }
    }
  }
  return index
}

/** Resolve a type's members, following same-tree `extends` chains. */
function resolveTypeMembers(index, packageName, typeName, depth = 0) {
  if (depth > 6) return null
  let entry = index.get(`${packageName}\0${typeName}`)
  if (!entry) {
    for (const candidate of index.values()) {
      if (candidate.type === typeName) { entry = candidate; break }
    }
  }
  if (!entry) return null
  const members = new Set(entry.members)
  const publicMembers = new Set(entry.publicMembers)
  for (const base of entry.bases) {
    const inherited = resolveTypeMembers(index, entry.package, base, depth + 1)
    if (!inherited) continue
    for (const member of inherited.members) members.add(member)
    for (const member of inherited.publicMembers) publicMembers.add(member)
  }
  return { members, publicMembers, package: entry.package, type: entry.type }
}

/** Verify one method against every Context-augmentation type for the service. */
function verifyServiceMethod(augmentations, index, service, method) {
  const candidates = augmentations.get(service) ?? []
  const verifiedBy = []
  for (const candidate of candidates) {
    const resolved = resolveTypeMembers(index, candidate.package, candidate.type)
    if (resolved?.members.has(method)) verifiedBy.push(`${resolved.type} (${candidate.package})`)
  }
  return { verified: verifiedBy.length > 0, verifiedBy: [...new Set(verifiedBy)], candidates }
}

/** Any occurrence of `name` in an installed package's runtime JavaScript. */
function runtimeIdentifierPresence(modulesDir, packageName, name, cache = new Map()) {
  if (cache.has(packageName)) return cache.get(packageName).has(name)
  const found = new Set()
  const root = path.join(modulesDir, packageName)
  const walk = (directory) => {
    let entries
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const child = path.join(directory, entry.name)
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules') walk(child)
      } else if (entry.isFile() && entry.name.endsWith('.js')) {
        let text
        try {
          text = fs.readFileSync(child, 'utf8')
        } catch {
          continue
        }
        for (const identifier of text.matchAll(/\b[A-Za-z_$][\w$]*\b/g)) found.add(identifier[0])
      }
    }
  }
  walk(root)
  cache.set(packageName, found)
  return found.has(name)
}

/**
 * Verify the preset's consumed host-service surface against the installed
 * tree: expected reviewed methods, dynamically discovered call sites, and
 * reviewed property reads. Unknown services/methods are failures (fail closed);
 * only reviewed property reads may be reported as explicitly unverifiable.
 */
function checkServiceMethods(options, install, report) {
  const failuresBefore = report.failures.length
  const declared = collectContextServices(install.modulesDir)
  const index = buildTypeMemberIndex(install.modulesDir)
  const files = readPresetSources(options)
  const runtimeCache = new Map()
  const optionalProbes = []
  const presetProvidedMethods = new Set()
  const ignoredPropertyReads = new Set()
  const ambiguousHandles = new Set()
  const dynamicMethods = new Map() // `${service}\0${method}` -> { service, method, guarded, files:Set }
  const propertyReads = new Map() // `${service}\0${property}` -> { service, property, guarded, files:Set }

  // 1. Reviewed required surface.
  for (const [service, methods] of Object.entries(EXPECTED_SERVICE_METHODS)) {
    if (!declared.services.has(service)) {
      report.addFailure({
        check: 'service-methods',
        row: `ctx.${service}`,
        key: service,
        expected: `ctx.${service} declared by an installed package's Context augmentation`,
        actual: `not declared anywhere in ${declared.filesScanned} installed .d.ts files (DSH ${install.version})`,
      })
      continue
    }
    for (const method of methods) {
      const result = verifyServiceMethod(declared.augmentations, index, service, method)
      if (!result.verified) {
        report.addFailure({
          check: 'service-methods',
          row: `${service}.${method}`,
          key: method,
          expected: `method "${method}" on ${result.candidates.map((candidate) => `${candidate.type}@${candidate.package}`).join(' | ') || `ctx.${service}`} (installed DSH ${install.version})`,
          actual: 'method not declared on the installed service type',
        })
      }
    }
  }

  // A service this preset provides into its own isolated realm is declared by
  // the preset, not by the installed tree: its members are not installed
  // surface, so they are skipped and reported explicitly.
  const presetsOwnServices = new Set()
  for (const file of files) {
    let raw
    try {
      raw = fs.readFileSync(file, 'utf8')
    } catch {
      continue
    }
    for (const match of raw.matchAll(/(?:ctx\.)?provide\(\s*(['"])([^'"]+)\1/g)) presetsOwnServices.add(match[2])
  }

  // 2. Dynamic call-site scan over the preset source. Bindings and typeof
  // guards are read from RAW text (they need the quoted service name);
  // method/property call sites are read from SANITIZED text so an identifier
  // sequence inside a string literal or an embedded script is never mistaken
  // for a service call.
  for (const file of files) {
    let raw
    try {
      raw = fs.readFileSync(file, 'utf8')
    } catch { /* unreadable source is a toolchain problem; skip */ }
    const text = stripJsStringsAndComments(raw)
    const relative = path.relative(options.root, file)
    const bindings = new Map()
    for (const match of raw.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*ctx\.get\(\s*(['"])([^'"]+)\2\s*\)/g)) {
      const variable = match[1]
      const escapedVariable = variable.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      // A file-wide binding map cannot tell a service handle from a same-named
      // local (a `tools` array, an `llm` route object). When the name is
      // declared more than once or shadowed by a parameter, attribution is
      // unreliable: skip dynamic scanning for that handle and SAY SO. The
      // reviewed EXPECTED_SERVICE_METHODS table still verifies its known methods.
      const declarations = [...raw.matchAll(new RegExp(`(?:const|let|var)\\s+${escapedVariable}\\s*=`, 'g'))].length
      // A parameter list naming the same identifier is NOT disqualifying: the
      // helper receives the service itself (`readConfiguredProviderId(web, …)`),
      // so reads there are still service reads. A same-name local declared with
      // another initializer is the case that misattributes (a `tools` array, an
      // `llm` route object), so only >1 declaration marks the handle ambiguous.
      bindings.set(variable, { service: match[3], ambiguous: declarations > 1 })
    }
    // `typeof svc.method === 'function'` is an optional-capability probe, not a
    // required surface: the preset runs without the capability.
    const guarded = new Set()
    for (const match of raw.matchAll(/typeof\s+([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)\s*===\s*(['"])function\3/g)) {
      const binding = bindings.get(match[1])
      if (binding === undefined) continue
      guarded.add(`${binding.service}\0${match[2]}`)
    }
    for (const [variable, binding] of bindings) {
      const service = binding.service
      if (binding.ambiguous) {
        ambiguousHandles.add(`${variable} (${relative}; shadowed or redeclared)`)
        continue
      }
      const escaped = variable.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      for (const match of text.matchAll(new RegExp(`\\b${escaped}\\.([A-Za-z_$][\\w$]*)\\s*\\(`, 'g'))) {
        const key = `${service}\0${match[1]}`
        if (!dynamicMethods.has(key)) dynamicMethods.set(key, { service, method: match[1], guarded: guarded.has(key), files: new Set() })
        dynamicMethods.get(key).files.add(relative)
      }
      for (const match of text.matchAll(new RegExp(`\\b${escaped}\\.([A-Za-z_$][\\w$]*)\\b(?!\\s*\\()`, 'g'))) {
        const key = `${service}\0${match[1]}`
        if (dynamicMethods.has(key)) continue
        if (!propertyReads.has(key)) propertyReads.set(key, { service, property: match[1], guarded: guarded.has(key), files: new Set() })
        propertyReads.get(key).files.add(relative)
      }
    }
    // Direct service handles: `ctx.<service>.<method>(`.
    for (const match of text.matchAll(/ctx\.([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)\s*\(/g)) {
      const key = `${match[1]}\0${match[2]}`
      if (!dynamicMethods.has(key)) dynamicMethods.set(key, { service: match[1], method: match[2], guarded: false, files: new Set() })
      dynamicMethods.get(key).files.add(relative)
    }
    // Inline `ctx.get('<service>').<method>(` handles (quoted name = raw text).
    for (const match of raw.matchAll(/ctx\.get\(\s*(['"])([^'"]+)\1\s*\)\s*\??\.\s*([A-Za-z_$][\w$]*)\s*\(/g)) {
      const key = `${match[2]}\0${match[3]}`
      if (!dynamicMethods.has(key)) dynamicMethods.set(key, { service: match[2], method: match[3], guarded: false, files: new Set() })
      dynamicMethods.get(key).files.add(relative)
    }
  }
  for (const { service, method, guarded, files: callFiles } of dynamicMethods.values()) {
    if (presetsOwnServices.has(service)) {
      presetProvidedMethods.add(`${service}.${method}`)
      continue
    }
    const result = verifyServiceMethod(declared.augmentations, index, service, method)
    const where = [...callFiles].join(', ')
    if (result.verified) continue
    if (guarded) {
      optionalProbes.push(`${service}.${method} (${where}; guarded by typeof check)`)
      continue
    }
    report.addFailure({
      check: 'service-methods',
      row: `${service}.${method}`,
      key: method,
      expected: `method "${method}" on ctx.${service} as declared by the installed tree (DSH ${install.version})`,
      actual: `called in ${where} but not declared on the installed service type`,
    })
  }
  // 3. Property reads.
  for (const [key, read] of propertyReads) {
    const label = `${read.service}.${read.property}`
    if (read.guarded) {
      // Same optional-capability probe as a guarded method call; state it once.
      if (!dynamicMethods.has(key)) optionalProbes.push(`${label} (${[...read.files].join(', ')}; guarded by typeof check)`)
      continue
    }
    if (presetsOwnServices.has(read.service)) {
      ignoredPropertyReads.add(label + ' (preset-provided service)')
      continue
    }
    if (!PROPERTY_READ_SURFACES.has(read.service)) {
      ignoredPropertyReads.add(label + ' (surface not reviewed)')
      continue
    }
    const allowed = PROPERTY_READ_ALLOWLIST[label]
    const where = [...read.files].join(', ')
    if (!allowed) {
      report.addFailure({
        check: 'service-methods',
        row: label,
        key: read.property,
        expected: 'a reviewed PROPERTY_READ_ALLOWLIST entry (an unknown service property read is unverifiable drift)',
        actual: `read in ${where} but not reviewed`,
      })
      continue
    }
    const candidates = declared.augmentations.get(read.service) ?? []
    const publicDeclared = candidates.some((candidate) => resolveTypeMembers(index, candidate.package, candidate.type)?.publicMembers.has(read.property))
    if (publicDeclared) continue
    if (allowed.surface === 'public') {
      report.addFailure({
        check: 'service-methods',
        row: label,
        key: read.property,
        expected: `a public "${read.property}" on ctx.${read.service} (allowlist says public)`,
        actual: 'not declared publicly by the installed service type',
      })
      continue
    }
    const runtimePresent = runtimeIdentifierPresence(install.modulesDir, allowed.package, read.property, runtimeCache)
    if (allowed.surface === 'legacy-fallback') {
      report.addUnverifiable({
        check: 'service-methods',
        row: label,
        key: read.property,
        expected: 'a reviewed legacy fallback read',
        actual: `${allowed.package}@${install.version}: ${runtimePresent ? 'legacy runtime field present' : 'legacy rc.2 runtime field absent (expected on 0.2.1)'} — ${allowed.note}; read in ${where}`,
      })
      continue
    }
    // runtime-private: certifiable only from the package's installed JavaScript.
    if (runtimePresent) {
      report.addUnverifiable({
        check: 'service-methods',
        row: label,
        key: read.property,
        expected: 'a stable public service field',
        actual: `${allowed.package}: runtime-private instance field (${allowed.note}); read in ${where}`,
      })
    } else {
      report.addFailure({
        check: 'service-methods',
        row: label,
        key: read.property,
        expected: `"${read.property}" present in ${allowed.package}@${install.version} runtime or public type declarations`,
        actual: `absent from both the public .d.ts declarations and the installed ${allowed.package} JavaScript (read in ${where})`,
      })
    }
  }
  return report.addCheck('service-methods', report.failures.length === failuresBefore, {
    expectedMethods: Object.values(EXPECTED_SERVICE_METHODS).reduce((total, methods) => total + methods.length, 0),
    dynamicMethods: dynamicMethods.size,
    propertyReads: propertyReads.size,
    presetProvidedMethods: [...presetProvidedMethods].sort(byCodeUnit),
    ignoredPropertyReads: [...ignoredPropertyReads].sort(byCodeUnit),
    ambiguousHandles: [...ambiguousHandles].sort(byCodeUnit),
    optionalProbes,
    dshVersion: install.version,
  })
}

async function checkToolSchemas(options, report, importInstalled) {
  const failuresBefore = report.failures.length
  let manifest
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(options.root, 'tools', 'build-manifest.json'), 'utf8'))
  } catch (error) {
    report.addFailure({
      check: 'tool-schemas',
      row: 'tools/build-manifest.json',
      key: null,
      expected: 'a generated build manifest',
      actual: error.code ?? error.message,
    })
    return report.addCheck('tool-schemas', false, { tools: 0 })
  }
  let core
  try {
    core = await import(pathToFileURL(path.join(options.root, manifest.entries.core)).href)
  } catch (error) {
    report.addFailure({
      check: 'tool-schemas',
      row: manifest.entries.core,
      key: null,
      expected: 'an importable generated core bundle',
      actual: error.message,
    })
    return report.addCheck('tool-schemas', false, { tools: 0 })
  }
  if (typeof core.generateToolSchemas !== 'function') {
    report.addFailure({ check: 'tool-schemas', row: manifest.entries.core, key: 'generateToolSchemas', expected: 'exported function', actual: typeof core.generateToolSchemas })
    return report.addCheck('tool-schemas', false, { tools: 0 })
  }
  let runtime
  try {
    runtime = await importInstalled(`${DSH_SCOPE}/dsh-tools`)
  } catch (error) {
    report.addFailure({
      check: 'tool-schemas',
      row: '@deepseek-ai/dsh-tools',
      key: null,
      expected: 'the installed runtime JSON-schema checker',
      actual: error.message,
    })
    return report.addCheck('tool-schemas', false, { tools: 0 })
  }
  const assertSupported = runtime.module.assertSupportedJsonSchema
  const assertObject = runtime.module.assertObjectJsonSchema
  if (typeof assertSupported !== 'function' || typeof assertObject !== 'function') {
    report.addFailure({
      check: 'tool-schemas',
      row: '@deepseek-ai/dsh-tools',
      key: null,
      expected: 'assertSupportedJsonSchema + assertObjectJsonSchema exports',
      actual: `assertSupportedJsonSchema=${typeof assertSupported} assertObjectJsonSchema=${typeof assertObject}`,
    })
    return report.addCheck('tool-schemas', false, { tools: 0 })
  }
  const schemas = core.generateToolSchemas()
  const names = Object.keys(schemas)
  for (const name of names) {
    try {
      assertSupported(schemas[name])
      assertObject(schemas[name])
      JSON.parse(JSON.stringify(schemas[name]))
    } catch (error) {
      report.addFailure({
        check: 'tool-schemas',
        row: name,
        key: null,
        expected: 'an object-rooted schema inside the runtime enforced JSON-schema subset',
        actual: String(error.message ?? error),
      })
    }
  }
  return report.addCheck('tool-schemas', report.failures.length === failuresBefore, {
    tools: names.length,
    runtime: `@deepseek-ai/dsh-tools ${runtime.version ?? 'unknown'}`,
  })
}

// ── main ────────────────────────────────────────────────────────────────────
async function main() {
  const options = parseArgs(process.argv.slice(2))
  const report = createReport()
  const install = resolveInstall(options)
  const result = {
    ok: false,
    dshVersion: install.ok ? install.version : null,
    anchor: install.ok ? install.anchor : null,
    modulesDir: install.ok ? install.modulesDir : null,
    resolvedVia: install.ok ? install.via : null,
    surfaceDigest: install.ok ? surfaceDigestOf(install.modulesDir) : null,
    composition: path.relative(options.root, options.composition),
    checks: report.checks,
    failures: report.failures,
    unverifiable: report.unverifiable,
    summary: '',
  }
  if (!install.ok) {
    result.failures.push({ check: 'install', row: null, key: null, expected: `an installed ${DSH_PACKAGE} tree`, actual: install.message })
    result.summary = `FAIL: ${install.message}`
    emit(options, result)
    process.exitCode = 1
    return
  }
  let compositionEntries = null
  try {
    compositionEntries = yaml.load(fs.readFileSync(options.composition, 'utf8'), { schema: ENTRY_LIST_SCHEMA })
  } catch { /* reported by checkComposition */ }
  await checkComposition(options, report)
  const rows = [...walkRows(Array.isArray(compositionEntries) ? compositionEntries : [])]
  const importInstalled = installedImporter(install.modulesDir)
  let loaded = new Map()
  try {
    loaded = (await checkPackages(rows, report, install, importInstalled)) ?? new Map()
  } catch (error) {
    report.addFailure({ check: 'packages', row: null, key: null, expected: 'importable composition packages', actual: error.message })
  }
  checkConfigs(rows, loaded, report)
  const artifacts = readGeneratedArtifacts(options, report)
  const manifest = (() => {
    try {
      return JSON.parse(fs.readFileSync(path.join(options.root, 'tools', 'build-manifest.json'), 'utf8'))
    } catch {
      return {}
    }
  })()
  await checkCustomRows(rows, report, options, manifest)
  if (artifacts) {
    await checkJsExpressions(rows, artifacts, compositionEntries, report)
    await checkDeclaration(artifacts, compositionEntries, report)
  } else {
    report.addCheck('js-expressions', false, { expressions: 0 })
    report.addCheck('declaration', false, {})
  }
  checkServices(options, install, report)
  checkServiceMethods(options, install, report)
  await checkToolSchemas(options, report, importInstalled)
  // Informational: the runtime this artifact claims to have been tested on.
  // Not a gate: the checks above are the acceptance mechanism. Reported so an
  // operator can see a re-tested-runtime bump is due after a DSH update.
  result.testedDsh = artifacts?.bundlePackage?.dsh?.testedDsh ?? null
  result.testedDshMatchesInstalled = result.testedDsh === null ? null : result.testedDsh === install.version
  result.ok = report.failures.length === 0
  result.summary = result.ok
    ? `PASS: preset surface agrees with installed ${DSH_PACKAGE} ${install.version} (${install.via}; surface ${result.surfaceDigest.slice(0, 12)})`
    : `FAIL: ${report.failures.length} compatibility failure(s) against ${DSH_PACKAGE} ${install.version}`
  emit(options, result)
  process.exitCode = result.ok ? 0 : 1
}

/** Human report by default; one JSON object on stdout with --json. */
function emit(options, result) {
  if (options.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n')
    return
  }
  const lines = []
  lines.push('DSH compatibility check')
  lines.push(`  dsh:        ${result.dshVersion ?? '(not found)'}${result.anchor ? `  [${result.anchor}]` : ''}`)
  lines.push(`  resolved:   ${result.resolvedVia ?? 'FAILED'}`)
  lines.push(`  surface:    ${result.surfaceDigest ?? '(unavailable)'}  (sha256 of installed @deepseek-ai name@version set)`)
  lines.push(`  tested on:  ${result.testedDsh ?? '(not declared)'}${result.testedDshMatchesInstalled === false ? '  (installed runtime differs — re-verify and bump dsh.testedDsh)' : ''}`)
  lines.push(`  composition:${result.composition}`)
  for (const check of result.checks) {
    const detailKeys = Object.keys(check).filter((key) => key !== 'id' && key !== 'ok')
    const detail = detailKeys.map((key) => `${key}=${Array.isArray(check[key]) ? check[key].join('|') : check[key]}`).join(' ')
    lines.push(`  [${check.ok ? 'ok' : 'FAIL'}] ${check.id}${detail ? ' — ' + detail : ''}`)
  }
  for (const failure of result.failures) {
    lines.push(`  ! ${failure.check}: row=${failure.row ?? '-'} key=${failure.key ?? '-'} expected=${JSON.stringify(failure.expected)} actual=${JSON.stringify(failure.actual)}`)
  }
  for (const entry of result.unverifiable ?? []) {
    lines.push(`  ? ${entry.check}: row=${entry.row ?? '-'} key=${entry.key ?? '-'} unverifiable — ${entry.actual}`)
  }
  lines.push(result.summary)
  process.stdout.write(lines.join('\n') + '\n')
}

main().catch((error) => {
  const failure = {
    ok: false,
    dshVersion: null,
    anchor: null,
    modulesDir: null,
    resolvedVia: null,
    surfaceDigest: null,
    composition: null,
    checks: [],
    failures: [{ check: 'gate', row: null, key: null, expected: 'a completed compatibility check', actual: error.stack ?? String(error) }],
    unverifiable: [],
    summary: `FAIL: compatibility gate crashed: ${error.message}`,
  }
  if (process.argv.includes('--json')) process.stdout.write(JSON.stringify(failure, null, 2) + '\n')
  else console.error(failure.summary)
  process.exitCode = 1
})
