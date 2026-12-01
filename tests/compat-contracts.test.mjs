// Contract-checker tests: the INSTALLED declaration text must satisfy the
// reviewed contracts, and the rc.5 nested `request` shape (or a missing member)
// must be rejected. The positive case copies the installed files into a temp
// modules tree and runs the production `buildTypeMemberIndex`; negative cases
// mutate that same verbatim text, so the parser, the index builder and the
// contract rows are all exercised on the real shape.
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { INTERFACE_CONTRACTS, interfaceContractViolations } from '../scripts/compat-contracts.mjs'
import { buildTypeMemberIndex } from '../scripts/dsh-declarations.mjs'
import { findDshAnchor } from './helpers/dsh-anchor.mjs'

const { modules } = findDshAnchor()
const SPEC_FILE = path.join('lib', 'types', 'types.d.ts')
const SUBAGENT_FILE = path.join(modules, 'dsh-subagent', SPEC_FILE)
const SESSION_FILE = path.join(modules, 'dsh-session', SPEC_FILE)
const SUBAGENT_TEXT = await fs.readFile(SUBAGENT_FILE, 'utf8')
const SESSION_TEXT = await fs.readFile(SESSION_FILE, 'utf8')

const work = await fs.mkdtemp(path.join(os.tmpdir(), 'autoresearch-contracts-'))
let fixtureCount = 0

/** Build an installed-tree-shaped modules dir from verbatim declaration text. */
async function indexFrom(files) {
  const modulesDir = path.join(work, `modules-${fixtureCount++}`)
  for (const [pkg, text] of Object.entries(files)) {
    const target = path.join(modulesDir, '@deepseek-ai', pkg, SPEC_FILE)
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.writeFile(target, text)
  }
  return buildTypeMemberIndex(modulesDir)
}

try {
  // The fixture source is the installed declaration text, not a hand copy.
  assert.match(SUBAGENT_TEXT, /export interface SubagentActivationSpec extends Omit<SubagentStartRequest, 'label' \| 'signal'>/)
  assert.match(SUBAGENT_TEXT, /readonly prompt: ContentBlock\[\];/)
  assert.match(SESSION_TEXT, /readonly delegationDepth\?: number;/)

  // Every reviewed contract points at a package/file the installed tree declares.
  for (const contract of INTERFACE_CONTRACTS) {
    assert.equal(contract.file, SPEC_FILE.split(path.sep).join('/'), 'contract ' + contract.id + ' must read the installed declaration file')
    const text = contract.package === '@deepseek-ai/dsh-session' ? SESSION_TEXT : SUBAGENT_TEXT
    assert.match(text, new RegExp('interface\\s+' + contract.type + '\\b'),
      'contract ' + contract.id + ' names a type absent from the installed declaration')
  }

  // 1. the installed flat shape passes every contract.
  {
    const violations = interfaceContractViolations(await indexFrom({
      'dsh-subagent': SUBAGENT_TEXT,
      'dsh-session': SESSION_TEXT,
    }))
    assert.deepEqual(violations, [], 'the installed declarations must satisfy the contracts: ' + JSON.stringify(violations))
  }

  // 2. the previous nested `request` shape is rejected by the forbidden-member rule.
  {
    const nested = SUBAGENT_TEXT.replace(
      /export interface SubagentActivationSpec extends[^\{]+\{/,
      'export interface SubagentActivationSpec {',
    ).replace(
      /readonly delivery: 'parent' \| 'caller';/,
      "readonly delivery: 'parent' | 'caller';\n    readonly request: Omit<SubagentStartRequest, 'label' | 'signal'>;",
    )
    const violations = interfaceContractViolations(await indexFrom({ 'dsh-subagent': nested, 'dsh-session': SESSION_TEXT }))
    const forbidden = violations.filter((violation) => violation.id === 'subagent-activation-spec' && violation.member === 'request')
    assert.equal(forbidden.length, 1, 'the nested request member must be rejected: ' + JSON.stringify(violations))
    assert.match(forbidden[0].expected, /request/)
    assert.match(forbidden[0].actual, /forbidden member present/)
  }

  // 3. missing required members are rejected, including the optional SessionHeader
  //    declaration members the runtime falls back on.
  {
    const missing = SUBAGENT_TEXT
      .replace('readonly prompt: ContentBlock[];', '')
      .replace('readonly parent: Agent;', '')
      .replace('readonly agentPreset?: string;', '')
    const header = SESSION_TEXT.replace('readonly delegationDepth?: number;', '')
    const violations = interfaceContractViolations(await indexFrom({ 'dsh-subagent': missing, 'dsh-session': header }))
    const members = new Set(violations.map((violation) => violation.member))
    for (const member of ['prompt', 'parent', 'agentPreset', 'delegationDepth']) {
      assert.ok(members.has(member), 'a missing ' + member + ' must be named: ' + JSON.stringify(violations))
    }
  }

  // 4. an unparseable/absent declaration fails closed instead of passing.
  {
    const malformed = SUBAGENT_TEXT.slice(0, SUBAGENT_TEXT.indexOf('export interface SubagentActivationSpec') + 60)
    const violations = interfaceContractViolations(await indexFrom({ 'dsh-subagent': malformed, 'dsh-session': SESSION_TEXT }))
    assert.ok(violations.some((violation) => violation.id === 'subagent-activation-spec' && /not found/.test(violation.actual)),
      'a malformed declaration must be a violation, not a silent pass: ' + JSON.stringify(violations))
  }

  // 5. the header relation is checked, not just member presence.
  {
    const noRelation = SUBAGENT_TEXT.replace("extends Omit<SubagentStartRequest, 'label' | 'signal'>", '')
    const violations = interfaceContractViolations(await indexFrom({ 'dsh-subagent': noRelation, 'dsh-session': SESSION_TEXT }))
    assert.ok(violations.some((violation) => violation.id === 'subagent-activation-spec' && /SubagentStartRequest/.test(violation.expected)),
      'the extends relation must be verified: ' + JSON.stringify(violations))
  }
} finally {
  await fs.rm(work, { recursive: true, force: true })
}

console.log('compat contract tests passed')
