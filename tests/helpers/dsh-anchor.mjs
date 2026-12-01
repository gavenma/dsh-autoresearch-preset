// Shared discovery of the installed DSH harness the integration tests run
// against. The workspace dependency is an older line and can never stand in for
// the mounted harness; tests locate the real installation through the SAME
// resolver the compatibility gate uses, so both attest one tree. A tree whose
// version differs from the tested baseline fails loudly unless the port loop
// explicitly opts in (AGENTS.md §5: test the deployed environment, never skip).
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { TESTED_DSH_VERSION } from '../../scripts/compat-baseline.mjs'
import { DSH_SCOPE, resolveInstall } from '../../scripts/dsh-installation.mjs'

/**
 * Resolve the installed DSH tree and require the tested baseline.
 *
 * @returns `{ anchor, version, modules }`, where `modules` is the directory
 *   holding the `@deepseek-ai/*` packages.
 * @throws when no installation is present or it is not the tested line.
 */
export function findDshAnchor() {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  const install = resolveInstall({ workspaceRoot: repoRoot })
  if (!install.ok) {
    throw new Error('no DSH installation found. Set DSH_INSTALL_ANCHOR to the installed '
      + '@deepseek-ai/dsh package.json. These integration tests run against the real harness on this host by policy; they do not skip.')
  }
  if (install.version !== TESTED_DSH_VERSION) {
    if (process.env.DSH_ALLOW_UNTESTED_ANCHOR !== '1') {
      const seen = (install.versions ?? []).map((entry) => `${entry.version} (${entry.via})`).join(', ') || install.version
      throw new Error('installed DSH ' + install.version + ' is not the tested baseline ' + TESTED_DSH_VERSION
        + ' (found: ' + seen + '). Port and re-verify the surface, then bump TESTED_DSH_VERSION; for the local port loop only, '
        + 'DSH_ALLOW_UNTESTED_ANCHOR=1 permits this tree.')
    }
    console.log('DSH_ALLOW_UNTESTED_ANCHOR=1: using untested DSH ' + install.version + ' instead of baseline ' + TESTED_DSH_VERSION + ' (' + install.via + ')')
  }
  // The integration tests import packages directly; `modules` is the
  // @deepseek-ai scope directory (the gate separately uses node_modules).
  return { anchor: install.anchor, version: install.version, modules: path.join(install.modulesDir, DSH_SCOPE) }
}
