// Renderer contract regression for DSH 0.2.0-rc.2.
//
// Two defects this pins:
//   1. `renderPdfPages` spawned without `graceMs` and without an explicit
//      collected-output disposition per stream. The real subprocess provider
//      REJECTS such a request ("subprocess graceMs must be a positive finite
//      number"), and the old mock accepted it, so page rendering was broken on
//      a real host while the suite stayed green.
//   2. The PDF callback error was swallowed, so a requested page-image render
//      that failed surfaced as "text retrieved, pageImages: null" instead of a
//      named failure.
//
// The subprocess stand-in here VALIDATES the spec exactly as the installed
// provider does before delegating to a real child process, so a future request
// that regresses the contract fails this test.
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { renderPdfPages, fetchDirect } from '../tools/fetch-source.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const pdfBytes = new Uint8Array(await fs.readFile(path.join(here, 'fixtures', 'pdf-source.pdf')))
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'render-pages-rc2-'))

/** Mirror the installed provider's synchronous spec validation. */
export function assertValidSpawnSpec(spec) {
  assert.ok(Number.isFinite(spec.graceMs) && spec.graceMs > 0, 'graceMs must be a positive finite number')
  assert.ok(Array.isArray(spec.argv) && typeof spec.argv[0] === 'string' && spec.argv[0].length > 0, 'argv[0] must be a non-empty program')
  for (const stream of ['stdout', 'stderr']) {
    const mode = spec.stdio?.[stream]
    const ok = mode === 'pipe' || mode === 'inherit' || (mode !== null && typeof mode === 'object' && Number.isInteger(mode.maxBytes) && mode.maxBytes > 0)
    assert.ok(ok, `${stream} must be 'pipe', 'inherit', or a bounded collect object (got ${JSON.stringify(mode)})`)
  }
  const stdin = spec.stdio?.stdin
  assert.ok(stdin === 'ignore' || stdin === 'pipe' || (stdin !== null && typeof stdin === 'object' && typeof stdin.data === 'string'),
    'stdin must be a supported disposition')
}

/** A contract-enforcing stand-in that then runs a REAL child process. */
function contractSubprocess({ resolvePdftoppm = true } = {}) {
  return {
    async resolveExecutable(name) {
      if (name !== 'pdftoppm' || !resolvePdftoppm) throw new Error('not found: ' + name)
      return '/usr/bin/pdftoppm'
    },
    spawn(spec) {
      assertValidSpawnSpec(spec)
      const child = spawn(spec.argv[0], spec.argv.slice(1), { cwd: spec.cwd })
      const stdout = []
      const stderr = []
      child.stdout.on('data', (chunk) => stdout.push(chunk))
      child.stderr.on('data', (chunk) => stderr.push(chunk))
      return {
        done: new Promise((resolve) => child.on('close', (code) => resolve({ exitCode: code ?? 1 }))),
        collected: {
          stdout: { readFrom: async () => ({ text: Buffer.concat(stdout).toString('utf8') }) },
          stderr: { readFrom: async () => ({ text: Buffer.concat(stderr).toString('utf8') }) },
        },
      }
    },
  }
}

try {
  // ── 1. a real render succeeds under a contract-valid request ─────────────
  {
    const out = path.join(tmp, 'single')
    const result = await renderPdfPages({ bytes: pdfBytes, pageCount: 1, outputDir: out, pages: [1], subprocess: contractSubprocess() })
    assert.equal(result.ok, true, JSON.stringify(result))
    const png = await fs.readFile(result.paths[0])
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'the artifact must be a real PNG')
  }

  // ── 1b. a successful render REPORTS a cleanup residue ────────────────────
  {
    const out = path.join(tmp, 'cleanup-failure')
    const result = await renderPdfPages({
      bytes: pdfBytes,
      pageCount: 1,
      outputDir: out,
      pages: [1],
      subprocess: contractSubprocess(),
      io: {
        async ensureDir(dir) { await fs.mkdir(dir, { recursive: true }) },
        async listDir(dir) { return await fs.readdir(dir) },
        async stageBytes(target, data) { await fs.writeFile(target, data) },
        async remove() { throw new Error('policy refused the removal') },
      },
    })
    assert.equal(result.ok, true, 'the render itself succeeded')
    assert.match(String(result.cleanupError), /could not be removed/, 'a residue must be reported, not discarded')
    assert.match(String(result.cleanupError), /policy refused the removal/)
  }

  // ── 2. two documents requesting the SAME page cannot collide ─────────────
  // The tool gives each source its own owned directory; this pins that two
  // renders of page 1 land in distinct files.
  {
    const first = await renderPdfPages({ bytes: pdfBytes, pageCount: 1, outputDir: path.join(tmp, 'doc-1'), pages: [1], subprocess: contractSubprocess() })
    const second = await renderPdfPages({ bytes: pdfBytes, pageCount: 1, outputDir: path.join(tmp, 'doc-2'), pages: [1], subprocess: contractSubprocess() })
    assert.equal(first.ok, true)
    assert.equal(second.ok, true)
    assert.notEqual(first.paths[0], second.paths[0], 'each document needs its own page image')
    assert.ok((await fs.readdir(path.join(tmp, 'doc-1'))).includes(path.basename(first.paths[0])))
    assert.ok((await fs.readdir(path.join(tmp, 'doc-2'))).includes(path.basename(second.paths[0])))
  }

  // ── 3. a failing rasterizer is an explicit, named outcome ────────────────
  {
    const result = await renderPdfPages({
      bytes: pdfBytes,
      pageCount: 1,
      outputDir: path.join(tmp, 'failing'),
      pages: [1],
      subprocess: {
        async resolveExecutable() { return '/usr/bin/pdftoppm' },
        spawn(spec) {
          assertValidSpawnSpec(spec)
          return { done: Promise.resolve({ exitCode: 2 }), collected: { stdout: { readFrom: async () => ({ text: '' }) }, stderr: { readFrom: async () => ({ text: '' }) } } }
        },
      },
    })
    assert.equal(result.ok, false)
    assert.match(result.reason, /exited 2 on page 1/)
  }

  // ── 4. no rasterizer still degrades to the actionable diagnostic ─────────
  {
    const result = await renderPdfPages({ bytes: pdfBytes, pageCount: 1, outputDir: path.join(tmp, 'none'), pages: [1], subprocess: contractSubprocess({ resolvePdftoppm: false }) })
    assert.equal(result.ok, false)
    assert.match(result.reason, /no PDF rasterizer is resolvable/)
  }

  // ── 5. a render failure inside the fetch is DATA, never swallowed ────────
  {
    const realFetch = globalThis.fetch
    globalThis.fetch = async () => new Response(pdfBytes, { status: 200, headers: { 'content-type': 'application/pdf' } })
    try {
      const result = await fetchDirect('https://example.com/paper.pdf', {}, {
        onPdfBytes: async () => { throw new Error('rasterizer unavailable') },
      })
      assert.equal(result.kind, 'pdf')
      assert.ok(result.content.length > 0, 'the extracted text survives the render failure')
      assert.equal(result.pageRenderError, 'rasterizer unavailable', 'the render failure must be reported, not swallowed')
      assert.equal(result.pageImages, null)
    } finally {
      globalThis.fetch = realFetch
    }
  }

  console.log('RC2 renderer contract tests passed')
} finally {
  await fs.rm(tmp, { recursive: true, force: true })
}
