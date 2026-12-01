// Role-dispatch port: DSH 0.2.2 flattened SubagentActivationSpec (the task
// fields are top-level; the nested `request` is gone). `autoresearch_run_role`
// composes every role child through a dynamically registered Agent Preset and
// starts it with `ctx.subagents.startActivation`.
//
// What this pins, and why each case would have caught the breakage the mount
// tests cannot see:
//   1. the pure child-preset builder maps a resolved role onto shipped rows
//      (persona + per-tool fs switches + web/jobs/search groups), derives the
//      documented id shape, and reports unmapped names / group widenings;
//   2. the role runner speaks ONLY the installed flat spec (no persona, no
//      toolFilter, no request-level signal, no nested request) and consumes the activation
//      { childId, result, dispose } contract, recording the actual route as
//      null instead of fabricating it from a live child that no longer exists;
//   3. a real app-boot against the installed 0.2.2 harness drives the MOUNTED
//      preset's `autoresearch_run_role` tool: the host `agentPresets.register`
//      is reachable from inside the mounting plugin, a role child preset is
//      registered and selected, `startActivation` is called with the exact
//      spec, the child actually mounts with the role persona and its narrow
//      tool set (and WITHOUT the coordinator's tools), and no dynamic preset is
//      left registered afterwards;
//   4. dispatch fails closed — with an actionable error — when the host
//      agentPresets service is absent, and does not retry a child whose preset
//      cannot compose.
//
// Policy (AGENTS.md §5): this host has the tested installation and this test
// needs the generated bundle, so it fails loudly instead of skipping.
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { findDshAnchor } from './helpers/dsh-anchor.mjs'
import { TESTED_DSH_VERSION } from '../scripts/compat-baseline.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(await fs.readFile(path.join(root, 'tools', 'build-manifest.json'), 'utf8'))

// The unit cases read the SOURCE runtime directly (they are about this file's
// logic, not the generated bundle); the app-boot case needs the generated
// declaration because it mounts the real generated composition.
const source = await import(pathToFileURL(path.join(root, 'src', 'research-orchestrator.mjs')).href)
const orchestratorPlugin = source.default
const { createLibraries, makeRoleChildPresets } = source
const { core, roleChildPresets } = createLibraries

// ── 1. the pure child-preset builder ────────────────────────────────────────
{
  assert.equal(typeof makeRoleChildPresets, 'function')
  const author = roleChildPresets.definitionFor({
    role: 'research_author',
    persona: 'You are a research author.\n\nResponse hygiene:\n- Return only the requested final artifact or decision.',
    tools: ['read_image', 'read', 'read'], // unsorted + duplicated on purpose
  })
  assert.match(author.definition.id, /^autoresearch-role-research_author-[0-9a-f]{12}$/, 'the id is role-prefixed and digest-suffixed')
  assert.equal(author.definition.order, 1000, 'a role child never competes for the user-facing default order')
  assert.deepEqual(author.tools, ['read', 'read_image'], 'the effective tool set is sorted and de-duplicated')
  const rows = new Map(author.definition.plugins.map((row) => [row.id, row]))
  assert.match(rows.get('persona').config.prefix, /^You are a research author\./, 'the resolved persona text is the persona row prefix')
  assert.match(rows.get('persona').config.prefix, /Response hygiene:/, 'the response-hygiene suffix rides the same persona')
  assert.equal(rows.get('agent-instructions').config.maxBytes, 65536)
  assert.deepEqual(rows.get('tool-fs').config, { read: true, readImage: true, write: false, edit: false }, 'the fs row switches per tool: a read-only role cannot write')
  assert.equal(rows.has('tool-bash'), false, 'no bash row for a role without bash')
  assert.equal(rows.has('tool-web'), false, 'no web row for a role without web tools')
  assert.deepEqual(author.unmappedTools, [])
  assert.deepEqual(author.deviations, [])

  // Digest/id are pure functions of (role, persona, tools).
  const again = roleChildPresets.definitionFor({ role: 'research_author', persona: rows.get('persona').config.prefix, tools: ['read', 'read_image'] })
  assert.equal(again.digest, author.digest, 'the digest is deterministic')
  assert.equal(again.definition.id, author.definition.id)
  const differentPersona = roleChildPresets.definitionFor({ role: 'research_author', persona: 'changed', tools: ['read', 'read_image'] })
  assert.notEqual(differentPersona.digest, author.digest, 'a changed persona is a different preset (project prompt overrides must not collide)')
  assert.notEqual(differentPersona.definition.id, author.definition.id)

  // A role may name a capability this port cannot express: report it, never drop it silently.
  const unknown = roleChildPresets.definitionFor({ role: 'research_author', persona: 'p', tools: ['read', 'present'] })
  assert.deepEqual(unknown.unmappedTools, ['present'], 'an unmapped tool name is reported to the coordinator')

  // Bash and web rows carry the same shapes the coordinator composition uses.
  const coder = roleChildPresets.definitionFor({ role: 'research_coder', persona: 'p', tools: ['read', 'write', 'edit', 'bash'] })
  const coderRows = new Map(coder.definition.plugins.map((row) => [row.id, row]))
  assert.deepEqual(coderRows.get('tool-fs').config, { read: true, readImage: false, write: true, edit: true })
  assert.equal(coderRows.get('tool-bash').name, '@deepseek-ai/dsh-tool-bash')
  assert.equal(coderRows.get('tool-bash').disabled, process.platform === 'win32', 'the bash row follows the shipped platform switch')
  const scout = roleChildPresets.definitionFor({ role: 'research_scout', persona: 'p', tools: ['read', 'web_search'] })
  const scoutRows = new Map(scout.definition.plugins.map((row) => [row.id, row]))
  assert.deepEqual(scoutRows.get('tool-web').config, { search: true, fetch: false, searchTimeoutMs: 60000 })

  // Grouped rows widen the declared set; that deviation is recorded, not hidden.
  const grepOnly = roleChildPresets.definitionFor({ role: 'evidence_verifier', persona: 'p', tools: ['read', 'grep'] })
  assert.equal(grepOnly.deviations.length, 1)
  assert.equal(grepOnly.deviations[0].row, 'tool-fs-search')
  assert.deepEqual(grepOnly.deviations[0].requested, ['grep'])
  assert.deepEqual(grepOnly.deviations[0].registered, ['glob', 'grep'], 'the shipped search row registers glob+grep together, so asking for one mounts both')
  assert.equal(new Map(grepOnly.definition.plugins.map((row) => [row.id, row])).has('tool-fs-search'), true)
  const bothSearch = roleChildPresets.definitionFor({ role: 'evidence_verifier', persona: 'p', tools: ['read', 'glob', 'grep'] })
  assert.deepEqual(bothSearch.deviations, [], 'asking for the whole group is not a deviation')
  const jobs = roleChildPresets.definitionFor({ role: 'research_coder', persona: 'p', tools: ['read', 'job_list'] })
  assert.equal(jobs.deviations[0].row, 'tool-jobs')
  assert.equal(new Map(jobs.definition.plugins.map((row) => [row.id, row])).has('tool-jobs'), true)
}

// ── 2. the role runner speaks the installed activation contract ─────────────
{
  const roleRunner = source.makeRoleRunner({ pathutil: createLibraries.pathutil, util: createLibraries.util, core, previewLimit: 64 })
  const captured = []
  const activation = {
    disposed: 0,
    childId: 'child-rc5-1',
    result: Promise.resolve({ output: [{ type: 'text', text: 'authored body' }], stopReason: 'completed' }),
    async dispose() { this.disposed += 1 },
  }
  const result = await roleRunner.runRole({
    role: 'research_author',
    task: 'write the artifact',
    label: 'caller label',
    parent: { id: 'parent' },
    signal: new AbortController().signal,
    agentOptions: { provider: 'acme', model: 'alpha', maxTokens: 2048 },
    outputMode: 'text',
    maxAttempts: 1,
    startChild: async (request, context) => { captured.push({ request, context }); return activation },
  })
  assert.equal(captured.length, 1)
  const { request, context } = captured[0]
  assert.deepEqual(Object.keys(request).sort(), ['agentOptions', 'label', 'parent', 'prompt'], 'the request is exactly SubagentStartRequest: no persona/toolFilter/signal')
  assert.equal(request.persona, undefined, 'the persona field is not part of the start request')
  assert.equal(request.toolFilter, undefined, 'the toolFilter field is not part of the start request')
  assert.equal(request.signal, undefined, 'the activation spec owns cancellation; the request does not')
  assert.equal(request.parent.id, 'parent')
  assert.equal(request.label, 'caller label', 'a caller label is preserved exactly')
  assert.equal(request.prompt[0].text, 'write the artifact')
  assert.ok(context.signal instanceof AbortSignal, 'cancellation travels in the activation spec')
  assert.equal(result.outcomeClass, 'success')
  assert.equal(result.childRunId, 'child-rc5-1', 'the activation childId is recorded as the attempt child run id')
  assert.equal(result.sameChildRetry, false, 'same-child continuation no longer exists')
  assert.equal(result.actualProvider, null, 'no live child options are observable; actual route is null')
  assert.equal(result.actualModel, null)
  assert.equal(result.actualReasoningEffort, null)
  assert.deepEqual(result.route.actual, { provider: null, model: null, reasoningEffort: null })
  assert.deepEqual(result.route.requested, { provider: 'acme', model: 'alpha', maxTokens: 2048, reasoningEffort: null }, 'the requested route stays authoritative')
  assert.equal(activation.disposed, 1, 'the activation is disposed exactly once')

  // Schema mode carries the output schema and reads `structured` from the activation result.
  const capturedSchema = []
  await roleRunner.runRole({
    role: 'research_judge',
    task: 'rank',
    parent: { id: 'parent' },
    signal: new AbortController().signal,
    outputMode: 'schema',
    outputSchema: { type: 'object', properties: { ranking: { type: 'string' } }, required: ['ranking'], additionalProperties: false },
    maxAttempts: 1,
    startChild: async (request) => {
      capturedSchema.push(request)
      return { childId: 'child-rc5-2', result: Promise.resolve({ output: [{ type: 'text', text: 'RANKING: A > B' }], structured: { ranking: 'A > B' }, stopReason: 'completed' }), async dispose() {} }
    },
  })
  assert.equal(capturedSchema[0].outputSchema.type, 'object')
  assert.equal(capturedSchema[0].persona, undefined)
}

// ── 3. fail closed when the host agentPresets service is absent ─────────────
// A fake composition is enough here: the handler checks the service before it
// reads any file, so the refusal is deterministic and must name the missing row.
{
  const registered = new Map()
  orchestratorPlugin.apply({
    get(name) {
      if (name === 'fs') return {}
      if (name === 'tools') return { register(definition) { registered.set(definition.name, definition) } }
      if (name === 'subagents') return {}
      return undefined
    },
  })
  const runRole = registered.get('autoresearch_run_role')
  assert.ok(runRole, 'run_role registered even without the preset registry')
  const exec = { agent: { session: { header: { cwd: os.tmpdir(), delegationDepth: 0 } } } }
  await assert.rejects(
    () => runRole.execute({ role: 'research_author', task: 'x' }, exec),
    /agentPresets service \(agent-preset-registry\) is not mounted/,
    'a composition without the preset registry must fail closed with the actionable service name',
  )
}

// ── 4. real app-boot: the mounted preset dispatches a real 0.2.2 child ──────
const workEarly = await fs.mkdtemp(path.join(os.tmpdir(), 'autoresearch-role-dispatch-rc5-'))
// Isolate every durable harness write (sessions, profiles) from the live ~/.dsh.
process.env.DSH_HOME = path.join(workEarly, 'home')
process.env.DSH_AGENTS_HOME = path.join(workEarly, 'agents')

const { anchor, version, modules } = findDshAnchor()
assert.equal(version, TESTED_DSH_VERSION, 'this test runs against the tested harness, got ' + version)
const appBoot = await import(pathToFileURL(path.join(modules, 'dsh-app-boot', 'lib', 'index.js')).href)
const { scopeOf } = await import(pathToFileURL(path.join(modules, 'dsh-scope', 'lib', 'index.js')).href)

try {
  const profileDir = path.join(workEarly, 'home', 'profiles', 'rolecheck')
  const workspace = path.join(workEarly, 'workspace')
  await fs.mkdir(path.join(workspace, '.research-agent'), { recursive: true })
  await fs.mkdir(profileDir, { recursive: true })
  await fs.writeFile(path.join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-rolecheck',
    private: true,
    dependencies: {},
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
  }, null, 2) + '\n')
  await fs.writeFile(path.join(profileDir, 'cordis.yml'), '[]\n')
  // The boot registers no model adapter, so the workspace override keeps the
  // role on the harness default route (provider/model null): the child mounts,
  // starts, and its turn reports a provider error — the proof here is the
  // composition and the activation spec, not a model call.
  await fs.writeFile(path.join(workspace, '.research-agent', 'config.json'), JSON.stringify({ roleProfiles: { research_author: {} } }, null, 2) + '\n')

  const profile = appBoot.loadProfileDirectory('rolecheck', profileDir, anchor)
  assert.deepEqual(profile.skippedBundles, [], 'the host bundle layer must load')
  const resolution = await appBoot.createRuntimeResolution({ installAnchor: anchor, profile })
  const layers = [...profile.layers.flatMap((layer) => layer.patches), ...profile.patches]
  // The agent plane in the real Web profile belongs to presets, not the host.
  // Disable the host-plane agent rows the shipped web profile disables so the
  // child's tool view reflects ONLY its own Agent Preset (otherwise the base
  // TUI rows would keep `write`/`bash` globally visible and the confinement
  // assertion would be vacuous).
  const hostPlaneAgentRows = [
    'tool-bash', 'tool-pwsh', 'tool-jobs', 'tool-fs', 'tool-fs-search', 'skill-filesystem', 'tool-skill',
    'command-goal', 'tool-goal', 'plan-mode', 'compaction-basic', 'command-compact', 'tool-result-pruner',
    'tool-subagent-control', 'tool-subagent', 'tool-subagent-fork',
    'workflow-ptc', 'tool-workflow', 'agent-instructions', 'tool-todo', 'tool-web',
  ]
  const declarationRow = { id: 'preset-research-declaration', name: path.join(root, 'tools', 'preset-declare.mjs') }
  // The HOST row this preset consumes: the preset registry itself. 0.2.2's
  // `modelSelection` does not require the model-selection settings row, so the
  // dispatch is proven without it.
  const hostRows = [
    { id: 'agent-preset-registry', name: '@deepseek-ai/dsh-agent-preset-registry', config: { default: 'research' } },
  ]
  const patches = [
    ...layers,
    { insert: hostRows },
    ...hostPlaneAgentRows.map((id) => ({ id, disabled: true })),
    { insert: [declarationRow] },
  ]
  const ctx = await appBoot.boot('rolecheck', path.join(profileDir, 'cordis.yml'), patches,
    async (hostCtx) => { await hostCtx.plugin(appBoot.PluginPackages, { resolution }) },
    pathToFileURL(anchor).href)
  try {
    const research = (await ctx.agentPresets.list()).find((row) => row.id === 'research')
    assert.ok(research, 'the declaration row registers the research preset from inside the booted profile')
    assert.equal(research.broken, undefined, 'the research preset must mount cleanly: ' + String(research.broken))

    const parentHandle = await ctx.agents.create({
      sessionId: 'rolecheck-parent-session',
      agentOptions: { provider: 'unregistered-rolecheck-route', model: 'rolecheck-model' },
      meta: { cwd: workspace },
      setup: async (agentCtx) => { await ctx.agentPresets.mount(agentCtx, 'research') },
    })
    try {
      const parentScope = scopeOf(parentHandle.agent.ctx)
      assert.equal(ctx.agentPresets.composedPreset(parentHandle.agent.ctx), 'research')
      assert.ok(ctx.tools.get('autoresearch_run_role', parentScope), 'the mounted coordinator preset exposes run_role')

      // Spy at the two host-service boundaries the port must cross. This is the
      // only reliable way to capture the EXACT activation spec and registered
      // definition from inside a real dispatch.
      const registeredPresets = []
      const activations = []
      const originalRegister = ctx.agentPresets.register.bind(ctx.agentPresets)
      const originalStartActivation = ctx.subagents.startActivation.bind(ctx.subagents)
      ctx.agentPresets.register = async (definition) => {
        registeredPresets.push(definition)
        return await originalRegister(definition)
      }
      ctx.subagents.startActivation = async (spec) => {
        activations.push(spec)
        const activation = await originalStartActivation(spec)
        // Hold the child resident briefly so the started child can be inspected
        // before the runner's dispose tears it down.
        return {
          childId: activation.childId,
          result: (async () => {
            const settled = await activation.result
            await new Promise((resolve) => setTimeout(resolve, 250))
            return settled
          })(),
          dispose: () => activation.dispose(),
        }
      }

      const children = []
      ctx.on('subagent/start', (info) => {
        const child = ctx.agents.get(info.id)
        const scope = child === undefined ? undefined : scopeOf(child.ctx)
        const tools = ctx.get('tools')
        const toolView = Object.fromEntries([
          'read', 'read_image', 'write', 'edit', 'bash', 'web_search', 'glob', 'grep', 'job_list',
          'autoresearch_finalize_run', 'autoresearch_run_role', 'autoresearch_close_node',
          'linear_update_node_context', 'linear_get_node_context',
        ].map((name) => [name, scope === undefined ? false : tools.get(name, scope) !== undefined]))
        children.push({
          info,
          childId: info.id,
          composedPreset: child === undefined ? null : ctx.agentPresets.composedPreset(child.ctx),
          modules: child === undefined ? [] : (ctx.agentPresets.inspectCompositions(child.ctx)[0]?.modules ?? []).map((module) => module.moduleName),
          toolView,
          prompt: child === undefined
            ? Promise.resolve('')
            : (async () => {
                const assembly = await ctx.systemPrompt.assemble({ scope })
                return assembly.sections.map((section) => section.text).join('\n')
              })().catch((error) => 'ASSEMBLE-FAILED: ' + error.message),
        })
      })

      const executeTool = async (call) => {
        const batch = await ctx.tools.execute({
          calls: [{ id: call.callId, name: call.name, arguments: JSON.stringify(call.arguments) }],
          agent: call.agent,
          signal: call.signal,
        })
        return batch.results[0].result
      }
      const executed = await executeTool({
        callId: 'rolecheck-run-role',
        name: 'autoresearch_run_role',
        arguments: { role: 'research_author', task: 'Draft the artifact.', baseDir: workspace, maxAttempts: 1 },
        agent: parentHandle.agent,
        signal: new AbortController().signal,
      })
      assert.equal(executed.isError, false, 'run_role executes as a normal tool result: ' + JSON.stringify(executed.error ?? null))
      const envelope = executed.value

      // (a) the registered role preset is the dynamic, digest-derived definition.
      assert.equal(registryPresetCount(registeredPresets), 1, 'exactly one dynamic role preset is registered for the dispatch')
      const definition = registeredPresets[0]
      assert.match(definition.id, /^autoresearch-role-research_author-[0-9a-f]{12}$/)
      assert.equal(definition.plugins.some((row) => row.id === 'persona'), true)
      assert.match(definition.plugins.find((row) => row.id === 'persona').config.prefix, /^You are a research author\./, 'the role markdown is the registered persona')
      assert.match(definition.plugins.find((row) => row.id === 'persona').config.prefix, /Response hygiene:/, 'the hygiene suffix is part of the same persona')

      // (b) the activation spec is exactly the flat 0.2.2 contract, selecting that preset.
      assert.equal(activations.length, 1, 'exactly one startActivation call')
      const spec = activations[0]
      assert.deepEqual(Object.keys(spec).sort(), ['agentPreset', 'delivery', 'label', 'parent', 'prompt', 'provider', 'signal'])
      assert.equal(spec.provider, 'spawn')
      assert.equal(spec.delivery, 'caller')
      assert.equal(spec.label, 'autoresearch research_author', 'the fallback label names the role')
      assert.ok(spec.signal instanceof AbortSignal)
      assert.equal(spec.request, undefined, 'the 0.2.2 spec has no nested request')
      assert.equal(spec.agentPreset, definition.id, 'the activation selects the dynamic role preset by id')
      assert.equal(spec.persona, undefined, 'the removed rc.2 persona field is gone from the activation')
      assert.equal(spec.toolFilter, undefined, 'the removed rc.2 toolFilter field is gone from the activation')
      assert.equal(spec.prompt[0].text, 'Draft the artifact.', 'the unbound dispatch sends the caller task')
      assert.equal(spec.parent.id, parentHandle.agent.id)
      assert.equal(spec.agentOptions, undefined, 'an unconfigured role sends no route overrides')

      // (c) the child actually mounted: identity, composition, and tool confinement.
      assert.equal(children.length, 1, 'one child was published')
      const child = children[0]
      assert.equal(child.composedPreset, definition.id, 'the child runs the dynamic role preset, not the parent preset')
      assert.equal(child.info.local, true)
      assert.deepEqual([...child.modules].sort(), ['@deepseek-ai/dsh-agent-instructions', '@deepseek-ai/dsh-persona', '@deepseek-ai/dsh-tool-fs'])
      assert.equal(child.toolView.read, true, 'the role tool is visible in the child')
      assert.equal(child.toolView.read_image, true)
      assert.equal(child.toolView.write, false, 'a read-only role child cannot see write')
      assert.equal(child.toolView.edit, false, 'a read-only role child cannot see edit')
      assert.equal(child.toolView.bash, false, 'a read-only role child cannot see bash')
      assert.equal(child.toolView.web_search, false, 'a role without web policy cannot see web_search')
      for (const coordinatorOnly of ['autoresearch_finalize_run', 'autoresearch_run_role', 'autoresearch_close_node', 'linear_update_node_context']) {
        assert.equal(child.toolView[coordinatorOnly], false, 'the child must not inherit the coordinator tool: ' + coordinatorOnly)
      }
      const promptText = await child.prompt
      assert.doesNotMatch(promptText, /ASSEMBLE-FAILED/, 'the child system prompt must assemble: ' + promptText)
      assert.match(promptText, /You are a research author\./, 'the child system prompt carries the role persona')
      assert.match(promptText, /Never reveal private chain-of-thought/, 'the child system prompt carries the response-hygiene suffix')

      // (d) the runner/record contract: activation childId recorded, null actual
      // route, no same-child retry, no preset left registered after teardown.
      assert.equal(envelope.outcomeClass, 'provider-error', 'the child turn ends with a provider error in a boot with no model adapter')
      assert.equal(envelope.retryable, true, 'the provider-error attempt class is retryable')
      assert.equal(envelope.attempts.length, 1, 'maxAttempts=1 bounds the retry to a single child')
      assert.equal(envelope.sameChildRetry, false)
      assert.equal(envelope.actualProvider, null)
      assert.equal(envelope.actualModel, null)
      assert.equal(envelope.attempts.length, 1)
      assert.equal(envelope.attempts[0].childRunId, child.childId, 'the attempt record binds the activation child id')
      assert.equal(envelope.attempts[0].requestedProvider, null, 'an unconfigured role requests the harness default route')
      assert.equal(envelope.delegation.mechanism, 'dynamic-agent-preset')
      assert.equal(envelope.delegation.agentPreset, definition.id)
      assert.equal(envelope.delegation.provider, 'spawn')
      assert.equal(envelope.delegation.delivery, 'caller')
      assert.equal(envelope.delegation.startedChildren, 1)
      assert.equal(envelope.delegation.sameChildRetry, false)
      assert.deepEqual(envelope.delegation.unmappedTools, [])
      const roster = await ctx.agentPresets.list()
      assert.deepEqual(roster.filter((row) => row.id.startsWith('autoresearch-role-')), [], 'the dynamic role preset is released after the dispatch; the user roster stays clean')

      // (e) a provider that lost the agentPreset capability fails closed once,
      // without mounting a child and without retrying a deterministic failure.
      const realSpawn = ctx.subagents.getProvider('spawn')
      ctx.subagents.getProvider = (name) => (name === 'spawn'
        ? { ...realSpawn, capabilities: { ...realSpawn.capabilities, agentPreset: false } }
        : undefined)
      const registrationsBefore = registeredPresets.length
      const activationsBefore = activations.length
      const capped = await executeTool({
        callId: 'rolecheck-run-role-capped',
        name: 'autoresearch_run_role',
        arguments: { role: 'research_author', task: 'A different task.', baseDir: workspace, maxAttempts: 3 },
        agent: parentHandle.agent,
        signal: new AbortController().signal,
      })
      assert.equal(capped.isError, false)
      assert.equal(capped.value.outcomeClass, 'infrastructure-start')
      assert.equal(capped.value.retryable, false, 'a composition-capability failure is deterministic: never retried')
      assert.match(String(capped.value.diagnostic), /agentPreset capability/)
      assert.equal(capped.value.attempts.length, 1)
      assert.equal(registeredPresets.length, registrationsBefore, 'no preset registration precedes the capability gate')
      assert.equal(activations.length, activationsBefore, 'no activation starts without the capability')
    } finally {
      await parentHandle.dispose()
    }
  } finally {
    await ctx.fiber.dispose()
  }
  console.log('role dispatch tests passed against ' + version + ' at ' + anchor)
} finally {
  await fs.rm(workEarly, { recursive: true, force: true })
}

function registryPresetCount(registered) {
  // list() also contains the declarative presets; `registered` is only what the
  // spied register() call saw during the dispatch.
  return registered.filter((definition) => definition.id.startsWith('autoresearch-role-')).length
}
