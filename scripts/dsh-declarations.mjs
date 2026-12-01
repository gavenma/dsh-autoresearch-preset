// Read the installed packages' TypeScript declarations. This is the gate's
// existing, measured declaration reader moved into one module: the same
// brace/modifier-aware index is used by the service-method check and by the
// interface-contract check, so there is exactly one parser to keep correct.
import fs from 'node:fs'
import path from 'node:path'
import { DSH_SCOPE } from './dsh-installation.mjs'

/** Brace-match one block starting at the first `{` at or after `start`. */
export function extractBraceBlock(text, start) {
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

/**
 * Index the class/interface declarations in one declaration file's text.
 *
 * @param text - The `.d.ts` source.
 * @param packageName - Short installed package name (`dsh-subagent`), used as
 *   the namespace in the index.
 * @returns Entries with member sets, base type names, the raw declaration
 *   header, and the files that declare the type.
 */
export function indexTypeDeclarations(text, packageName) {
  const entries = []
  const declaration = /(?:export\s+)?(?:declare\s+)?(?:abstract\s+)?(class|interface)\s+([A-Za-z_$][\w$]*)([^{;]*)\{/g
  let match
  while ((match = declaration.exec(text)) !== null) {
    const typeName = match[2]
    const header = (match[3] ?? '').trim()
    const body = extractBraceBlock(text, match.index + match[0].length - 1)
    if (body === null) continue
    const entry = {
      package: packageName,
      type: typeName,
      kind: match[1],
      header,
      members: new Set(),
      publicMembers: new Set(),
      bases: [],
      files: new Set(),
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
    entries.push(entry)
  }
  return entries
}

/** Every installed `.d.ts` file under the DSH scope, excluding dependencies/dist. */
function declarationFiles(modulesDir) {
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
  return files
}

/**
 * Index every installed class/interface declaration: member names, bases,
 * headers and declaring files.
 *
 * @returns `Map<`${package}\0${type}`, entry>`.
 */
export function buildTypeMemberIndex(modulesDir) {
  const index = new Map()
  for (const file of declarationFiles(modulesDir)) {
    let text
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch {
      continue
    }
    const packageName = path.relative(path.join(modulesDir, DSH_SCOPE), file).split(path.sep)[0]
    const relativeFile = path.relative(path.join(modulesDir, DSH_SCOPE, packageName), file).split(path.sep).join('/')
    for (const found of indexTypeDeclarations(text, packageName)) {
      const key = `${packageName}\0${found.type}`
      let entry = index.get(key)
      if (!entry) {
        entry = { ...found, headers: [found.header], files: new Set() }
        index.set(key, entry)
      }
      if (!entry.headers.includes(found.header)) entry.headers.push(found.header)
      entry.header ??= found.header
      for (const member of found.members) entry.members.add(member)
      for (const member of found.publicMembers) entry.publicMembers.add(member)
      for (const base of found.bases) if (!entry.bases.includes(base)) entry.bases.push(base)
      entry.files.add(relativeFile)
    }
  }
  return index
}

/** Resolve a type's members, following same-tree `extends` chains. */
export function resolveTypeMembers(index, packageName, typeName, depth = 0) {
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

/** The raw declaration entries for a type, across every installed package. */
export function findTypeEntries(index, packageName, typeName) {
  const scoped = packageName.startsWith(DSH_SCOPE + '/') ? packageName.slice(DSH_SCOPE.length + 1) : packageName
  const exact = index.get(`${scoped}\0${typeName}`)
  if (exact) return [exact]
  return [...index.values()].filter((entry) => entry.type === typeName)
}
