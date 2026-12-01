// The reviewed interface contracts this preset builds against. The gate reads
// the INSTALLED declarations and compares them with these rows; a shape change
// that leaves a method name intact (the 0.2.2 activation-spec flattening) is
// caught here instead of at dispatch time.
import { findTypeEntries } from './dsh-declarations.mjs'

/**
 * `required` and `forbidden` name declaration members; `headerContains` is a
 * raw declaration-header relation (for example `extends Omit<Base, …>`).
 * A row is a reviewed statement of the shape the preset depends on: adding one
 * is a deliberate act, not a catch-all.
 */
export const INTERFACE_CONTRACTS = [
  {
    id: 'subagent-activation-spec',
    package: '@deepseek-ai/dsh-subagent',
    file: 'lib/types/types.d.ts',
    type: 'SubagentActivationSpec',
    required: ['provider', 'label', 'signal', 'delivery'],
    forbidden: ['request'],
    headerContains: 'SubagentStartRequest',
  },
  {
    id: 'subagent-start-request',
    package: '@deepseek-ai/dsh-subagent',
    file: 'lib/types/types.d.ts',
    type: 'SubagentStartRequest',
    required: ['prompt', 'parent', 'agentPreset'],
    forbidden: ['request'],
  },
  {
    id: 'session-header',
    package: '@deepseek-ai/dsh-session',
    file: 'lib/types/types.d.ts',
    type: 'SessionHeader',
    required: ['cwd', 'delegationDepth'],
    forbidden: [],
    note: 'both members are optional; absence is handled by the documented runtime fallbacks',
  },
]

/**
 * Compare every contract against the installed declaration index.
 *
 * @param index - `buildTypeMemberIndex` result.
 * @returns Violations shaped `{ id, expected, actual, note }`; an absent,
 *   unparseable or malformed declaration is itself a violation (fail closed).
 */
export function interfaceContractViolations(index) {
  const violations = []
  for (const contract of INTERFACE_CONTRACTS) {
    const entries = findTypeEntries(index, contract.package, contract.type)
    if (entries.length === 0) {
      violations.push({
        id: contract.id,
        expected: `${contract.type} declared in ${contract.package}/${contract.file}`,
        actual: `type declaration not found in the installed ${contract.package}`,
        note: contract.note ?? null,
      })
      continue
    }
    const members = new Set()
    const headers = []
    let fileSeen = false
    for (const entry of entries) {
      for (const member of entry.members) members.add(member)
      headers.push(...(entry.headers ?? [entry.header ?? '']))
      if (entry.files?.has(contract.file)) fileSeen = true
    }
    if (!fileSeen) {
      violations.push({
        id: contract.id,
        expected: `${contract.type} declared in ${contract.file}`,
        actual: `declaration found in ${[...new Set(entries.flatMap((entry) => [...(entry.files ?? [])]))].join(', ') || 'an unrecorded file'}`,
        note: contract.note ?? null,
      })
    }
    for (const member of contract.required) {
      if (!members.has(member)) {
        violations.push({
          id: contract.id,
          expected: `${contract.type}.${member} declared as a required member`,
          actual: 'member missing from the installed declaration',
          member,
          note: contract.note ?? null,
        })
      }
    }
    for (const member of contract.forbidden) {
      if (members.has(member)) {
        violations.push({
          id: contract.id,
          expected: `${contract.type}.${member} absent (the install-time shape must not carry it)`,
          actual: 'forbidden member present in the installed declaration',
          member,
          note: contract.note ?? null,
        })
      }
    }
    if (contract.headerContains !== undefined && !headers.some((header) => header.includes(contract.headerContains))) {
      violations.push({
        id: contract.id,
        expected: `${contract.type} header contains "${contract.headerContains}"`,
        actual: `header does not name ${contract.headerContains}`,
        note: contract.note ?? null,
      })
    }
  }
  return violations
}
