import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setupStockfish, deriveWasmName } from '../scripts/setup-stockfish.js'

/**
 * Regression tests for the missing/mis-named Stockfish WASM asset.
 *
 * The shipped worker (public/stockfish-worker.js) derives its WASM URL from
 * its OWN script URL when spawned without a location hash:
 *
 *   u = location.origin + location.pathname.replace(/\.js$/i, ".wasm")
 *   /stockfish-worker.js  ->  /stockfish-worker.wasm
 *
 * The binary is ~113 MB (over GitHub's 100 MB limit) and therefore gitignored,
 * so scripts/setup-stockfish.js (wired to npm postinstall) copies the matching
 * build from node_modules into public/.
 *
 * The original bug: the binary was copied to the WRONG name (stockfish.wasm —
 * taken from Emscripten's internal default string, which locateFile overrides).
 * The derived URL /stockfish-worker.wasm then didn't exist, Vite's SPA fallback
 * answered index.html (Content-Type: text/html), and
 * WebAssembly.compileStreaming died with "Incorrect response MIME type":
 * console errors on every page load and the bot degrading to FallbackBot
 * after a 10-second timeout.
 *
 * These tests prove the script copies/idempotent/repairs/degrades gracefully
 * AND pin the worker<->wasm NAME derivation so the pairing can never drift
 * apart again.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

let root, sourceDir, targetDir, logger

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'stardance-sf-'))
  sourceDir = join(root, 'bin')
  targetDir = join(root, 'public')
  mkdirSync(sourceDir, { recursive: true })
  mkdirSync(targetDir, { recursive: true })
  logger = { log: vi.fn(), warn: vi.fn() }
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function makeSource(bytes = 4096) {
  const p = join(sourceDir, 'stockfish-18-single.wasm')
  writeFileSync(p, Buffer.alloc(bytes, 7))
  return p
}

function makeWorker(content = '// stockfish worker') {
  writeFileSync(join(targetDir, 'stockfish-worker.js'), content)
}

/** The name the shipped worker will actually request for its wasm. */
const WORKER_WASM = deriveWasmName('stockfish-worker.js')

describe('setup-stockfish script', () => {
  it('copies the matching wasm next to the worker when it is missing', () => {
    makeSource(4096)
    makeWorker()

    const result = setupStockfish({ sourceDir, targetDir, logger })

    expect(result.copied).toBe(true)
    expect(result.reason).toBe('copied')
    const target = join(targetDir, WORKER_WASM)
    expect(existsSync(target)).toBe(true)
    expect(statSync(target).size).toBe(4096)
    expect(logger.log).toHaveBeenCalledTimes(1)
    expect(logger.warn).not.toHaveBeenCalled()
  })

  it('is idempotent: a second run reports up-to-date and does NOT recopy', () => {
    makeSource(4096)
    makeWorker()
    setupStockfish({ sourceDir, targetDir, logger })

    // Replace the copy with different content of the SAME size. If the script
    // recopied, the bytes would come back from the source; up-to-date must
    // return before any copy happens.
    const target = join(targetDir, WORKER_WASM)
    writeFileSync(target, Buffer.alloc(4096, 9))

    const second = setupStockfish({ sourceDir, targetDir, logger })
    expect(second.copied).toBe(false)
    expect(second.reason).toBe('up-to-date')
    expect(readFileSync(target)[0]).toBe(9) // untouched — no recopy happened
    expect(logger.log).toHaveBeenCalledTimes(2)
    expect(String(logger.log.mock.calls[0][0])).toContain('copied')
    expect(String(logger.log.mock.calls[1][0])).toContain('up-to-date')
  })

  it('repairs a partial/corrupt previous copy (size mismatch)', () => {
    makeSource(4096)
    makeWorker()
    writeFileSync(join(targetDir, WORKER_WASM), Buffer.alloc(10, 1)) // truncated

    const result = setupStockfish({ sourceDir, targetDir, logger })

    expect(result.copied).toBe(true)
    expect(result.reason).toBe('repaired')
    expect(statSync(join(targetDir, WORKER_WASM)).size).toBe(4096)
  })

  it('warns and skips when the source build is missing (clone without npm install)', () => {
    makeWorker() // no source wasm at all

    const result = setupStockfish({ sourceDir, targetDir, logger })

    expect(result.copied).toBe(false)
    expect(result.reason).toBe('source-missing')
    expect(existsSync(join(targetDir, WORKER_WASM))).toBe(false)
    expect(logger.warn).toHaveBeenCalledTimes(1)
    expect(logger.warn.mock.calls[0][0]).toContain('npm install')
    expect(logger.log).not.toHaveBeenCalled()
  })

  it('skips when the worker itself is missing (nothing would load the wasm)', () => {
    makeSource(4096)

    const result = setupStockfish({ sourceDir, targetDir, logger })

    expect(result.copied).toBe(false)
    expect(result.reason).toBe('no-worker')
    expect(existsSync(join(targetDir, WORKER_WASM))).toBe(false)
    expect(logger.warn).toHaveBeenCalledTimes(1)
  })

  it('never throws with completely bogus directories', () => {
    expect(() => setupStockfish({
      sourceDir: join(root, 'does-not-exist'),
      targetDir: join(root, 'neither-does-this'),
      logger
    })).not.toThrow()
    expect(logger.warn).toHaveBeenCalled()
  })

  it('works with an empty (zero-byte) source without corrupting the target', () => {
    makeSource(0)
    makeWorker()
    const result = setupStockfish({ sourceDir, targetDir, logger })
    expect(result.copied).toBe(true)
    expect(statSync(join(targetDir, WORKER_WASM)).size).toBe(0)
  })

  it('uses the exact build the shipped worker pairs with (single-thread 18)', () => {
    // The shipped worker is a byte-copy of stockfish-18-single.js, and only
    // stockfish-18-single.wasm matches it (the plain stockfish.wasm in the
    // package belongs to the multi-thread build and would fail to
    // instantiate). Guard the pairing assumptions.
    const workerSrc = readFileSync(join(ROOT, 'public', 'stockfish-worker.js'), 'utf8')
    const packageSrc = readFileSync(
      join(ROOT, 'node_modules', 'stockfish', 'bin', 'stockfish-18-single.js'), 'utf8'
    )
    expect(workerSrc.replace(/\r\n/g, '\n')).toBe(packageSrc.replace(/\r\n/g, '\n'))

    expect(existsSync(join(ROOT, 'node_modules', 'stockfish', 'bin', 'stockfish-18-single.wasm'))).toBe(true)
  })

  it('the real public/ wasm (when present) matches the source build byte-for-byte in size', () => {
    const source = join(ROOT, 'node_modules', 'stockfish', 'bin', 'stockfish-18-single.wasm')
    const target = join(ROOT, 'public', WORKER_WASM)
    if (!existsSync(target)) return // fresh clone — postinstall has not run yet
    expect(existsSync(source)).toBe(true)
    expect(statSync(target).size).toBe(statSync(source).size)
  })
})

/**
 * The wasm-name derivation contract.
 *
 * StockfishBot spawns `new Worker('/stockfish-worker.js')` — no location
 * hash — so the worker falls back to deriving the wasm URL from its own
 * script URL. The binary must therefore sit next to the worker with the
 * SAME base name. The original bug hardcoded "stockfish.wasm" (the string
 * found in the minified source, which locateFile actually overrides) and
 * copied113 MB to a name nothing ever requested.
 *
 * These tests pin every link in that chain:
 *   1. deriveWasmName() mirrors the worker's runtime rule exactly.
 *   2. setupStockfish() defaults to the derived name (not a constant).
 *   3. The REAL shipped worker + REAL public/ layout satisfy the rule.
 *   4. No stale wrong-name copy lingers to confuse the next person.
 */
describe('worker-derived wasm naming (fixes "Incorrect response MIME type")', () => {
  it('deriveWasmName mirrors the stockfish worker derivation exactly', () => {
    // Same rule as the worker: pathname.replace(/\.js$/i, ".wasm")
    expect(deriveWasmName('stockfish-worker.js')).toBe('stockfish-worker.wasm')
    expect(deriveWasmName('stockfish.js')).toBe('stockfish.wasm')
    expect(deriveWasmName('stockfish-18-single.js')).toBe('stockfish-18-single.wasm')
    expect(deriveWasmName('engine.JS')).toBe('engine.wasm') // case-insensitive
    expect(deriveWasmName('a.js.b.js')).toBe('a.js.b.wasm') // only the LAST .js
    expect(deriveWasmName('no-extension')).toBe('no-extension') // unchanged
  })

  it('setupStockfish defaults its target to the worker-derived name', () => {
    // The default must FOLLOW the worker name — a hardcoded target is exactly
    // how the original bug happened (worker named *-worker.js, wasm copied
    // under a different name nothing requested).
    makeSource(2048)
    makeWorker()

    const result = setupStockfish({ sourceDir, targetDir, logger })

    expect(result.copied).toBe(true)
    expect(result.target).toBe(join(targetDir, 'stockfish-worker.wasm'))
    expect(result.target).toBe(join(targetDir, deriveWasmName('stockfish-worker.js')))
    expect(existsSync(result.target)).toBe(true)
  })

  it('follows a RENAMED worker (custom workerName derives its own wasm)', () => {
    makeSource(1024)
    writeFileSync(join(targetDir, 'engine.js'), '// renamed worker')

    const result = setupStockfish({
      sourceDir, targetDir, workerName: 'engine.js', logger
    })

    expect(result.copied).toBe(true)
    expect(result.target).toBe(join(targetDir, 'engine.wasm'))
    expect(existsSync(join(targetDir, 'engine.wasm'))).toBe(true)
    // ...and nothing was written under the old hardcoded name
    expect(existsSync(join(targetDir, 'stockfish.wasm'))).toBe(false)
  })

  it('THE regression: the wasm the shipped worker will fetch exists in public/', () => {
    // Reproduce the worker's derivation against the REAL shipped worker file:
    // pathname "/stockfish-worker.js" -> "/stockfish-worker.wasm".
    const workerFile = join(ROOT, 'public', 'stockfish-worker.js')
    expect(existsSync(workerFile)).toBe(true)

    const derived = deriveWasmName('stockfish-worker.js')
    const target = join(ROOT, 'public', derived)

    // Before the fix this assertion FAILED: the binary sat at the wrong name
    // (public/stockfish.wasm) while the worker requested the derived one, so
    // Vite's SPA fallback returned index.html -> MIME error -> FallbackBot.
    expect(existsSync(target)).toBe(true)

    // ...and it is the matching single-thread build (size-identical)
    const source = join(ROOT, 'node_modules', 'stockfish', 'bin', 'stockfish-18-single.wasm')
    expect(existsSync(source)).toBe(true)
    expect(statSync(target).size).toBe(statSync(source).size)
  })

  it('the worker source really does derive .wasm from its own pathname', () => {
    // Guard against upstream changes to the stockfish build: if the minified
    // derivation snippet disappears, the test above could pass for the wrong
    // reason (or the runtime rule could change under us).
    const src = readFileSync(join(ROOT, 'public', 'stockfish-worker.js'), 'utf8')
    expect(src).toContain('location.pathname.replace(/\\.js$/i,".wasm")')
    // The code path that threw the original MIME error is still present:
    expect(src).toContain('WebAssembly.instantiateStreaming')
    expect(src).toContain('WASM streaming failed')
  })

  it('no stale wrong-name copy lingers in public/ (the trap that caused this)', () => {
    // public/stockfish.wasm is the name NOTHING requests. If it ever comes
    // back, it is a 113 MB trap that made the original bug so confusing —
    // fail loudly instead of letting it rot.
    expect(existsSync(join(ROOT, 'public', 'stockfish.wasm'))).toBe(false)
    // The dead multi-purpose build that inspired the wrong name is gone too
    expect(existsSync(join(ROOT, 'public', 'stockfish.js'))).toBe(false)
  })

  it('index.html links the favicon and the file exists (no /favicon.ico 404)', () => {
    const html = readFileSync(join(ROOT, 'index.html'), 'utf8')
    expect(html).toMatch(/<link\s+rel="icon"[^>]*href="\/favicon\.svg"/)
    expect(existsSync(join(ROOT, 'public', 'favicon.svg'))).toBe(true)
  })

  it('StockfishBot spawns the worker whose derived wasm exists in public/', () => {
    // Tie the ACTUAL spawn call to the asset on disk: extract the URL from
    // `new Worker('...')` in StockfishBot, apply the worker's own derivation,
    // and require that file to exist. If anyone ever changes the spawn URL
    // (or renames the worker) without bringing the wasm along, this fails
    // instead of the browser discovering it as a MIME error at runtime.
    const botSrc = readFileSync(join(ROOT, 'src', 'bot', 'StockfishBot.js'), 'utf8')
    const match = botSrc.match(/new Worker\(\s*['"`]([^'"`]+)['"`]\s*\)/)
    expect(match).toBeTruthy()

    const workerUrl = match[1] // e.g. "/stockfish-worker.js"
    expect(workerUrl.endsWith('.js')).toBe(true)

    const wasmName = deriveWasmName(workerUrl.split('/').pop())
    expect(wasmName).toBe('stockfish-worker.wasm')
    expect(existsSync(join(ROOT, 'public', wasmName))).toBe(true)
  })

  it('the npm postinstall entry point runs cleanly and reports its state', () => {
    // This is EXACTLY what `npm install` executes. It must never fail the
    // install (exit 0) and must always say what it did — copied, up-to-date,
    // or a warning explaining how to fix a missing source build.
    const script = join(ROOT, 'scripts', 'setup-stockfish.js')
    let out = ''
    let failed = null
    try {
      out = execFileSync(process.execPath, [script], { encoding: 'utf8', timeout: 120000 })
    } catch (err) {
      failed = err
      out = String(err.stdout || '') + String(err.stderr || '')
    }

    expect(failed).toBeNull() // exit code 0 — a missing asset never breaks installs
    expect(out).toContain('[setup-stockfish]')
    // One of the three documented outcomes, never a stack trace:
    expect(out).toMatch(/\[setup-stockfish\] (copied|repaired|up-to-date):/)
    expect(out).not.toContain('Error:')
  })
})
