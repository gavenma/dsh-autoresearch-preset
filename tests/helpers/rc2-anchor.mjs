// Shared discovery of the installed DSH harness the RC2 integration tests must
// run against. The workspace dependency is an older line and can never stand in
// for the mounted harness, so these tests locate the real installation by
// version and fail loudly when it is absent (AGENTS.md §5: test the environment
// this preset is deployed to, never a hypothetical one).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

/** Every `.npm/_npx` cache dsh package manifest, newest cache first. */
function npxCandidates() {
  const base = path.join(os.homedir(), '.npm', '_npx')
  try {
    return fs.readdirSync(base).map((name) => path.join(base, name, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
  } catch {
    return []
  }
}

/**
 * Resolve the installed 0.2.x DSH package.json.
 *
 * @returns `{ anchor, version, modules }`, where `modules` is the directory
 *   holding the `@deepseek-ai/*` packages.
 * @throws when no 0.2.x installation is present.
 */
export function findRc2Anchor() {
  const explicit = process.env.DSH_INSTALL_ANCHOR
  const onPath = spawnSync('sh', ['-c', 'command -v dsh'], { encoding: 'utf8' })
  const found = onPath.status === 0 ? onPath.stdout.trim() : ''
  const candidates = [
    ...(explicit ? [explicit] : []),
    ...(found ? [path.resolve(path.dirname(found), '..', 'package.json')] : []),
    ...npxCandidates(),
  ]
  for (const candidate of candidates) {
    try {
      const manifest = JSON.parse(fs.readFileSync(candidate, 'utf8'))
      if (manifest.name === '@deepseek-ai/dsh' && /^0\.2\./.test(manifest.version)) {
        return { anchor: candidate, version: manifest.version, modules: path.dirname(path.dirname(candidate)) }
      }
    } catch { /* not this one */ }
  }
  throw new Error('DSH 0.2.x installation not found. Set DSH_INSTALL_ANCHOR to its package.json. '
    + 'These integration tests run against the real harness on this host by policy; they do not skip.')
}
