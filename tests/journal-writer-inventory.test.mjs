import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'

const orchestrator = 'research-orchestrator.mjs'

// Each row names one call site. The two direct writers own validation and
// versioned writes. All other listed writers must reach the guarded mutation
// entry point (mutateState), whose only write primitive is saveState.
const inventory = {
  direct: [
    `${orchestrator}:projectstate.saveState`,
    'linear.mjs:core.markProjectionConfirmed',
  ],
  primitive: [`${orchestrator}:projectstate.mutateState`],
  mutation: [
    `${orchestrator}:projectstate.patchNode`,
    `${orchestrator}:projectstate.transitionNode`,
    `${orchestrator}:projectstate.advanceCommentCursor`,
    `${orchestrator}:resetDownstreamState`,
    `${orchestrator}:requestRevision`,
    `${orchestrator}:lifecycle.finalizeRun`,
    `${orchestrator}:evaluateUpstreamBacktracking`,
    `${orchestrator}:autoresearch_close_node`,
    `${orchestrator}:autoresearch_integration_preflight`,
    `${orchestrator}:autoresearch_submit_feedback`,
    `${orchestrator}:autoresearch_record_feedback_triage`,
    `${orchestrator}:autoresearch_close_feedback`,
  ],
}

// This inventory follows the source's declaration/indentation conventions.
// Pop declarations when their scope ends so a nearby sibling cannot borrow
// another function's writer row. Nested callbacks are attributed to their
// named owning function or tool.
function declaration(line) {
  return line.match(/^tool\('(autoresearch_[a-z_]+)'/)?.[1]
    ?? line.match(/^(?:async\s+)?function\s+(\w+)\(/)?.[1]
    ?? line.match(/^([\w.]+)\s*=\s*(?:async\s+)?function\s*\(/)?.[1]
}

const callSites = {
  direct: /\.write(?:Json|Text(?:New)?)\(\s*(?:statePath(?:Override)?\b|projectstate\.statePath\(|[^,]*['"]state\.json['"])/,
  primitive: /\bprojectstate\.saveState\(/,
  mutation: /\bprojectstate\.mutateState\(/,
}
const observed = { direct: [], primitive: [], mutation: [] }
const src = new URL('../src/', import.meta.url)
for (const file of (await readdir(src, { recursive: true })).filter((name) => name.endsWith('.mjs')).sort()) {
  const lines = (await readFile(new URL(file, src), 'utf8')).split('\n')
  const owners = []
  for (const [index, raw] of lines.entries()) {
    const line = raw.trimStart()
    if (!line || /^(?:\/\/|\/\*|\*)/.test(line)) continue
    const indent = raw.length - line.length
    while (owners.length && owners.at(-1).indent >= indent) owners.pop()
    const owner = declaration(line)
    if (owner) owners.push({ owner, indent })
    for (const [kind, pattern] of Object.entries(callSites)) {
      if (pattern.test(line)) observed[kind].push({ owner: `${file}:${owners.at(-1)?.owner ?? '(unknown)'}`, line: index + 1 })
    }
  }
}

for (const [kind, expected] of Object.entries(inventory)) {
  const sites = observed[kind]
  assert.deepEqual(sites.map(({ owner }) => owner).sort(), expected.toSorted(),
    `Journal ${kind} inventory differs. Review the entry point and guard of every added or moved call. Observed ${sites.map(({ owner, line }) => `${owner}:${line}`).join(', ')}`)
}

console.log(`journal writer inventory gate passed: ${observed.direct.length} direct writes and ${observed.mutation.length} guarded mutation calls`)
