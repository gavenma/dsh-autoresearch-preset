// Opt-in source-mounted live smoke. Run --discover first (read only), then
// --run --team KEY with an isolated team explicitly selected by the operator.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import yaml from 'js-yaml'
import * as core from '../src/autoresearch-core.mjs'
import linearPlugin from '../src/linear.mjs'
import orchestrator, { createLibraries } from '../src/research-orchestrator.mjs'

const usage = 'Usage: node scripts/linear-completion-live.mjs --discover | --run --team KEY'
const helper = fileURLToPath(new URL('../tools/linear-client.mjs', import.meta.url))
const nodeId = 'integration'
const reportName = 'report.md'
const report = '# Temporary Linear completion smoke\n'
const readJson = async (file) => JSON.parse(await fs.readFile(file, 'utf8'))
const writeJson = (file, value) => fs.writeFile(file, JSON.stringify(value, null, 2) + '\n')
const typeOf = (stat) => stat.isSymbolicLink() ? 'symlink' : stat.isDirectory() ? 'directory' : 'file'

async function resolveCredential() {
  const home = process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh')
  let records
  try {
    records = yaml.load(await fs.readFile(path.join(home, '.credentials.yaml'), 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const stored = records?.refs?.LINEAR_API_KEY ?? records?.LINEAR_API_KEY
  const token = (typeof stored === 'string' && stored.trim()) || process.env.LINEAR_API_KEY?.trim()
  assert.ok(token, 'No configured LINEAR_API_KEY')
  return token
}

function runProcess(argv, { cwd, input, env }) {
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), { cwd, env, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] })
    const stdout = []
    const stderr = []
    child.stdout.on('data', (chunk) => stdout.push(chunk))
    child.stderr.on('data', (chunk) => stderr.push(chunk))
    child.on('error', reject)
    child.on('close', (exitCode) => resolve({ exitCode, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() }))
    if (child.stdin) {
      child.stdin.on('error', reject)
      child.stdin.end(input)
    }
  })
}

function makeTransport(token) {
  const env = { ...process.env, LINEAR_API_KEY: token }
  // The helper's alternate endpoint is a test seam. Never send a live key there.
  delete env.LINEAR_ENDPOINT
  return async (request) => {
    const result = await runProcess([process.execPath, helper], { input: JSON.stringify(request), env })
    if (result.exitCode !== 0) throw new Error('The Linear transport helper failed (exit ' + result.exitCode + ')')
    return result.stdout
  }
}

async function graphql(transport, operation, query, variables = {}) {
  const response = JSON.parse(await transport({ query, variables }))
  assert.ok(!response.error && response.statusCode >= 200 && response.statusCode < 300, operation + ' failed at the Linear transport (HTTP ' + response.statusCode + ')')
  const body = JSON.parse(response.bodyText)
  assert.ok(body.data && !body.errors?.length, operation + ' was rejected by Linear GraphQL')
  return body.data
}

async function discover(transport) {
  const teams = []
  let after = null
  do {
    const data = await graphql(transport, 'Read-only discovery', `query SmokeTeams($after: String) {
      viewer { id }
      teams(first: 25, after: $after) {
        nodes { id key name states(first: 50) { nodes { id name type } pageInfo { hasNextPage } } }
        pageInfo { hasNextPage endCursor }
      }
    }`, { after })
    assert.ok(data.viewer?.id, 'Linear returned no authenticated viewer')
    teams.push(...data.teams.nodes)
    const page = data.teams.pageInfo
    assert.ok(!page.hasNextPage || (page.endCursor && page.endCursor !== after), 'Linear team pagination did not advance')
    after = page.hasNextPage ? page.endCursor : null
  } while (after)
  return teams
}

function mount(baseDir, token, { request, beforeWrite }) {
  const tools = new Map()
  const services = {
    tools: { register(definition) { tools.set(definition.name, definition) } },
    credentials: { async resolve(name) { return name === 'LINEAR_API_KEY' ? { value: token } : null } },
    fs: {
      // Tool calls execute serially in the private fixture directory.
      async withPublishLock(_target, task) { return await task() },
      async resolve(target, { cwd = baseDir } = {}) { return path.resolve(cwd, target) },
      async readText(target) { return await fs.readFile(target, 'utf8') },
      async readBytes(target) { return await fs.readFile(target) },
      async stat(target) {
        try {
          const stat = await fs.stat(target, { bigint: true })
          return { type: typeOf(stat), version: stat.mtimeNs.toString(), size: Number(stat.size) }
        } catch (error) {
          if (error.code !== 'ENOENT') throw error
        }
      },
      async lstat(target, { cwd = baseDir } = {}) {
        try {
          return { type: typeOf(await fs.lstat(path.resolve(cwd, target))) }
        } catch (error) {
          if (error.code !== 'ENOENT') throw error
        }
      },
      async listDir(target) {
        return (await fs.readdir(target, { withFileTypes: true })).map((entry) => ({ name: entry.name, type: typeOf(entry) }))
      },
      async writeText(target, content, mode = {}) {
        await fs.mkdir(path.dirname(target), { recursive: true })
        if (mode.kind === 'replaceIfVersion' && (await this.stat(target))?.version !== mode.version) {
          throw Object.assign(new Error('The fixture file changed since it was read'), { code: 'FS_STALE_VERSION' })
        }
        await beforeWrite(target, content)
        await fs.writeFile(target, content, mode.kind === 'createIfAbsent' ? { flag: 'wx' } : undefined)
      },
      async remove(target) { await fs.rm(target, { force: true }) },
    },
    subprocess: {
      async resolveExecutable(name) { return name === 'node' ? process.execPath : name },
      spawn({ argv, cwd, stdio }) {
        const input = stdio?.stdin?.data
        const outcome = path.basename(argv[1] ?? '') === 'linear-client.mjs'
          ? request(JSON.parse(input)).then((stdout) => ({ exitCode: 0, stdout, stderr: '' }))
          : runProcess(argv, { cwd, input, env: Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== 'LINEAR_API_KEY')) })
        return {
          done: outcome.then(({ exitCode }) => ({ exitCode })),
          collected: {
            stdout: { readFrom: async () => ({ text: (await outcome).stdout }) },
            stderr: { readFrom: async () => ({ text: (await outcome).stderr }) },
          },
        }
      },
    },
  }
  const ctx = { get: (name) => services[name], provide: (name, service) => { services[name] = service } }
  linearPlugin.apply(ctx)
  orchestrator.apply(ctx)
  const exec = { agent: { session: { header: { cwd: baseDir, delegationDepth: 0 } } } }
  return (name, args) => {
    assert.ok(tools.has(name), 'Missing mounted tool ' + name)
    return tools.get(name).execute(args, exec)
  }
}

function fixture(projectId, now) {
  const criterion = (id) => ({ id, text: 'The fixture report is present.', required: true })
  return {
    kind: core.PLAN_KIND, projectId, projectName: 'Temporary Linear completion smoke', revision: 1, approvedAt: now, integrationId: nodeId,
    projectContract: { goal: 'Verify completion and exact replay.', deliverables: [reportName], acceptance: [criterion('P-01')], test: '', wordBudget: null, rebuildable: false, diagnosticMappings: [] },
    nodes: [{
      id: nodeId, title: 'Integration', expectedOutcome: 'Publish the fixture report.', kind: 'integration', artifactFormat: 'markdown',
      roles: ['research_integration_editor', 'research_integration_verifier'], acceptance: [criterion('I-01')], test: '',
      outputContract: { artifactPath: reportName }, dependsOn: [],
      budget: { numScouts: 0, numJudges: 0, maxPasses: 1, convergenceThreshold: 1 },
    }],
  }
}

async function snapshot(transport, id) {
  const data = await graphql(transport, 'Read smoke issue', `query SmokeIssue($id: String!) {
    issue(id: $id) {
      id identifier title url description archivedAt project { id } team { id } state { id name type }
      comments(first: 50) { nodes { id body } pageInfo { hasNextPage } }
    }
  }`, { id })
  assert.ok(data.issue && !data.issue.comments.pageInfo.hasNextPage, 'Smoke issue or complete comment history unavailable')
  return data.issue
}

async function runSmoke(transport, token, team) {
  assert.ok(!team.states.pageInfo.hasNextPage, 'The team has more workflow states than discovery could verify')
  const started = team.states.nodes.find(({ type }) => type === 'started')
  const done = team.states.nodes.filter(({ type, name }) => type === 'completed' && name === 'Done')
  assert.ok(started && done.length === 1, 'The selected team needs a started state and exactly one completed state named Done')
  const id = randomUUID()
  const linearProjectId = randomUUID()
  const title = '[TEMP] AutoResearch Linear completion smoke ' + id
  const projectName = '[TEMP] AutoResearch smoke ' + linearProjectId
  const note = 'Isolated temporary test fixture. This issue is archived after the smoke.'
  const projectId = 'linear-smoke-' + id.slice(0, 8)
  const now = new Date().toISOString()
  const plan = fixture(projectId, now)
  const validated = core.validatePlan(plan)
  assert.ok(validated.ok, validated.errors.join('; '))
  const contract = validated.contracts[nodeId]
  const context = core.normalizeContextState({
    nodeId, status: 'in_progress', objective: 'Publish the fixture report.', contract: { planRevision: 1, nodeRevision: 1, contractDigest: contract.digest },
    completed: [], findings: [], requiredRevisions: [], remaining: [{ id: 'r1', text: 'Close the fixture.' }], dependencies: [],
    nextAction: { text: 'Close the fixture.', owner: 'coordinator' }, evidenceRefs: [], watermark: now,
    lastVerified: { at: now, contextDigest: '' },
  })
  const baseDir = await fs.mkdtemp(path.resolve(os.tmpdir(), 'autoresearch-linear-completion-'))
  const projectDir = path.join(baseDir, '.research-agent', 'projects', projectId)
  const journalPath = path.join(projectDir, 'state.json')
  const releaseDir = path.join(baseDir, 'outputs', projectId)
  const manifestPath = path.join(releaseDir, 'MANIFEST.json')
  const journal = async () => (await readJson(journalPath)).nodes[nodeId]
  const mutations = []
  let stateAttempts = 0
  let confirmedReadback = false
  let projectCreateSent = false
  let createSent = false
  let issue
  let failure
  try {
    const call = mount(baseDir, token, {
      async beforeWrite(target, content) {
        if (target === journalPath && JSON.parse(content).nodes[nodeId]?.status === 'done') {
          assert.ok(confirmedReadback, 'Local Done requires a Linear read-back confirming Done')
        }
      },
      async request(request) {
        const { query, variables } = request
        if (/^(?:query\b|\{)/.test(query)) {
          const response = await transport(request)
          if (stateAttempts >= 2 && /^query Issue\b/.test(query) && variables.id === id) {
            const envelope = JSON.parse(response)
            if (envelope.statusCode >= 200 && envelope.statusCode < 300) {
              const body = JSON.parse(envelope.bodyText)
              const remote = body.data?.issue
              if (!body.errors?.length && remote?.id === id && remote.state?.id === done[0].id) confirmedReadback = true
            }
          }
          return response
        }
        assert.match(query, /^mutation (?:IssueDescriptionUpdate|IssueUpdate|CommentCreate)\b/, 'Unexpected mounted mutation')
        assert.equal(variables.id, id, 'Mounted mutations may target only the new smoke issue')
        assert.equal((await journal()).status, 'in_progress', 'Local Done preceded remote confirmation')
        assert.equal(await fs.readFile(path.join(releaseDir, reportName), 'utf8'), report, 'Publication bytes must precede Linear writes')
        assert.ok((await fs.readFile(manifestPath, 'utf8')).includes(core.sha256Text(report)), 'Publication manifest must precede Linear writes')
        if (/^mutation IssueUpdate\b/.test(query)) {
          assert.equal(variables.stateId, done[0].id)
          stateAttempts++
          if (stateAttempts === 1) {
            // Refuse the first state write at the subprocess boundary.
            return JSON.stringify({ statusCode: 200, bodyText: JSON.stringify({ data: { issueUpdate: { success: false, issue: null } } }) })
          }
        }
        mutations.push(query.match(/^mutation (\w+)/)[1])
        return transport(request)
      },
    })
    await fs.mkdir(projectDir, { recursive: true })
    const state = createLibraries.projectstate.emptyState(plan)
    state.project = { linearProjectId, completionAuthority: 'linear', url: '', createdAt: now }
    await writeJson(path.join(projectDir, 'plan.json'), plan)
    await writeJson(journalPath, state)
    const preflight = await call('autoresearch_integration_preflight', { projectId })
    assert.equal(preflight.ok, true, 'Integration inputs must pass preflight before creating the live fixture')
    console.log('Creating temporary project in team ' + team.key + ': ' + linearProjectId)
    projectCreateSent = true
    const createdProject = await graphql(transport, 'Create temporary smoke project', `mutation SmokeProjectCreate($input: ProjectCreateInput!) {
      projectCreate(input: $input) { success project { id } }
    }`, { input: { id: linearProjectId, name: projectName, teamIds: [team.id] } })
    assert.equal(createdProject.projectCreate?.success, true, 'Linear did not confirm temporary project creation')
    assert.equal(createdProject.projectCreate.project?.id, linearProjectId, 'Linear did not return the requested project UUID')
    console.log('Creating temporary fixture in team ' + team.key + ': ' + id)
    createSent = true
    const created = await graphql(transport, 'Create temporary smoke issue', `mutation SmokeCreate($input: IssueCreateInput!) {
      issueCreate(input: $input) { success issue { id identifier url } }
    }`, { input: { id, title, projectId: linearProjectId, teamId: team.id, stateId: started.id, description: note + '\n\n' + core.renderContextBlock(context) } })
    assert.equal(created.issueCreate?.success, true, 'Linear did not confirm temporary issue creation')
    assert.equal(created.issueCreate.issue?.id, id, 'Linear did not return the requested fixture UUID')
    issue = await snapshot(transport, id)
    assert.ok(issue.id === id && issue.title === title && issue.team.id === team.id && issue.project?.id === linearProjectId && issue.state.id === started.id && !issue.archivedAt, 'Fixture identity, team, project, or state did not match')
    const stored = core.parseContextBlock(issue.description)
    assert.ok(stored.ok, 'Linear refused the rendered context on storage: ' + stored.reason)
    console.log('Fixture: ' + issue.identifier + ' ' + issue.url)
    const args = { projectId, nodeId, issueId: id }
    const readLive = async () => {
      const result = await call('linear_get_node_context', args)
      assert.ok(result.ok && result.issue?.id === id && result.issue?.projectId === linearProjectId && result.context?.nodeId === nodeId && result.freshness?.contextDigest,
        'Mounted Linear read did not return the fixture context (' + JSON.stringify({ status: result.status, error: result.error, issueMatches: result.issue?.id === id, projectMatches: result.issue?.projectId === linearProjectId, nodeMatches: result.context?.nodeId === nodeId }) + ')')
      return result.freshness.contextDigest
    }
    const contextDigest = await readLive()
    assert.equal(contextDigest, core.contextBlockDigest(context))
    const init = await call('autoresearch_init_run', { ...args, sourceType: 'linear', issueTitle: title, contextDigest })
    const runDir = path.resolve(baseDir, init.runDir)
    const receipt = core.acceptanceReceipt({
      contract, artifactPath: reportName, outputHash: core.sha256Text(report), nodeRevision: 1, issuedAt: now,
      criteria: contract.acceptance.map(({ id: criterionId, required }) => ({ id: criterionId, required, result: 'PASS', evidence: [reportName] })),
    })
    await fs.writeFile(path.join(runDir, reportName), report)
    await writeJson(path.join(runDir, 'acceptance.json'), receipt)
    assert.equal((await journal()).status, 'in_progress')
    const close = (digest) => call('autoresearch_close_node', { projectId, nodeId, runDir: init.runDir, contextDigest: digest, stateId: done[0].id, doneContext: { remaining: [] } })
    const pending = await close(contextDigest)
    assert.equal(stateAttempts, 1, 'The first close must reach the simulated refusal at the issue-state write. ' + (pending.linear?.error ?? ''))
    assert.equal(pending.linear?.status, 'pending')
    assert.equal(pending.linear?.step, 'issue-state')
    assert.equal(confirmedReadback, false)
    assert.equal((await journal()).status, 'in_progress', 'The refused remote commit must leave the local journal in progress')
    assert.equal((await snapshot(transport, id)).state.id, started.id)
    const partialManifest = await fs.readFile(manifestPath, 'utf8')

    const closed = await close(await readLive())
    assert.equal(stateAttempts, 2, 'The retry must perform the real issue-state write')
    assert.equal(closed.linear?.status, 'confirmed')
    assert.match(closed.completionId, /^[a-f0-9]{64}$/)
    assert.equal(closed.completionId, pending.completionId)
    const committed = await journal()
    assert.equal(committed.status, 'done')
    assert.equal(committed.completionId, closed.completionId)
    assert.equal((await readJson(path.join(runDir, 'run.json'))).status, 'complete')
    assert.equal(await fs.readFile(manifestPath, 'utf8'), partialManifest, 'Retry must preserve the exact installed release')
    const after = await snapshot(transport, id)
    assert.equal(after.state.id, done[0].id)
    assert.equal(after.state.type, 'completed')
    assert.ok(after.description.includes(note), 'Completion removed user text outside the owned block')
    const parsed = core.parseContextBlock(after.description)
    assert.ok(parsed.ok, 'Linear must store a valid signed context block')
    assert.equal(parsed.state.status, 'done')
    const closeMarker = core.CLOSE_COMMENT_MARKER_PREFIX + closed.completionId
    for (const marker of [closeMarker, core.EVIDENCE_COMMENT_MARKER_PREFIX]) {
      assert.equal(after.comments.nodes.filter(({ body }) => body.includes(marker)).length, 1, 'Expected one remote comment for ' + marker)
    }

    const journalBytes = await fs.readFile(journalPath, 'utf8')
    const writesBeforeReplay = mutations.length
    const replay = await close(await readLive())
    assert.equal(replay.completionId, closed.completionId)
    assert.equal(mutations.length, writesBeforeReplay, 'A confirmed exact replay must send no Linear mutations')
    assert.equal(await fs.readFile(journalPath, 'utf8'), journalBytes)
    assert.equal(await fs.readFile(manifestPath, 'utf8'), partialManifest)
    assert.deepEqual((await snapshot(transport, id)).comments.nodes, after.comments.nodes)
    console.log('Live completion and exact replay passed: ' + issue.identifier + ' ' + closed.completionId)
  } catch (error) {
    failure = error
    throw error
  } finally {
    try {
      if (createSent) {
        const owned = await snapshot(transport, id)
        assert.ok(owned.id === id && owned.title === title && owned.team.id === team.id && owned.project?.id === linearProjectId, 'Refusing to archive an issue without exact fixture identity and membership')
        const archived = await graphql(transport, 'Archive temporary smoke issue', `mutation SmokeArchive($id: String!) {
          issueArchive(id: $id) { success }
        }`, { id })
        assert.equal(archived.issueArchive?.success, true, 'Linear did not confirm fixture archival')
        console.log('Archived fixture: ' + owned.identifier)
      }
      if (projectCreateSent) {
        const result = await graphql(transport, 'Check temporary project ownership', `query SmokeProject($id: String!) {
          project(id: $id) {
            id name archivedAt
            teams(first: 2) { nodes { id } pageInfo { hasNextPage } }
            issues(first: 2, includeArchived: true) { nodes { id } pageInfo { hasNextPage } }
          }
        }`, { id: linearProjectId })
        const owned = result.project
        assert.ok(owned?.id === linearProjectId && owned.name === projectName && !owned.teams.pageInfo.hasNextPage && !owned.issues.pageInfo.hasNextPage,
          'Refusing to archive a project without exact fixture identity and complete membership')
        assert.deepEqual(owned.teams.nodes.map(({ id }) => id), [team.id], 'Fixture project team membership changed')
        assert.ok(owned.issues.nodes.every((item) => item.id === id), 'Unexpected issue membership; refusing project archival')
        if (!owned.archivedAt) {
          const archived = await graphql(transport, 'Archive temporary smoke project', `mutation SmokeProjectArchive($id: String!) {
            projectArchive(id: $id) { success }
          }`, { id: linearProjectId })
          assert.equal(archived.projectArchive?.success, true, 'Linear did not confirm project archival')
        }
        console.log('Archived fixture project: ' + linearProjectId)
      }
    } catch (error) {
      const diagnostic = String(error.message).split(token).join('[REDACTED]')
      console.error('Temporary fixture cleanup could not be confirmed. Issue UUID ' + id + ', project UUID ' + linearProjectId + '. ' + diagnostic)
      if (!failure) throw new Error('Live smoke could not confirm temporary fixture cleanup')
    } finally {
      // Refuse cleanup unless the absolute path still denotes our private temp directory.
      assert.equal(path.dirname(baseDir), path.resolve(os.tmpdir()))
      assert.ok(path.basename(baseDir).startsWith('autoresearch-linear-completion-'))
      await fs.rm(baseDir, { recursive: true, force: true })
    }
  }
}

async function main(args) {
  if (args.length === 0 || (args.length === 1 && args[0] === '--help')) {
    console.log(usage)
    return
  }
  const discovery = args.length === 1 && args[0] === '--discover'
  const live = args.length === 3 && args[0] === '--run' && args[1] === '--team' && /^[a-z0-9]+$/i.test(args[2])
  assert.ok(discovery || live, usage)
  let token
  try {
    token = await resolveCredential()
    const transport = makeTransport(token)
    const teams = await discover(transport)
    if (discovery) {
      console.log(JSON.stringify({ authenticated: true, teams: teams.map(({ key, name, states }) => ({ key, name, states: states.nodes.map(({ name, type }) => ({ name, type })), statesTruncated: states.pageInfo.hasNextPage })) }, null, 2))
      return
    }
    const team = teams.find(({ key }) => key.toUpperCase() === args[2].toUpperCase())
    assert.ok(team, 'The selected team was not found in read-only discovery')
    await runSmoke(transport, token, team)
  } catch (error) {
    // A malformed credentials file can be echoed by the YAML parser before
    // obtaining a token, so omit the underlying diagnostic in that case.
    const message = token ? String(error.message).replaceAll(token, '[REDACTED]') : 'Could not resolve the configured LINEAR_API_KEY'
    throw new Error(message)
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2)).catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}
