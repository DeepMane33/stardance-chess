import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setupStockfish } from '../scripts/setup-stockfish.js'

/**
 * Regression tests for the missing Stockfish WASM asset.
 *
 * public/stockfish-worker.js fetches "stockfish.wasm", but the binary is
 * ~113 MB (over GitHub's 100 MB limit) and therefore gitignored — a fresh
 * clone had no wasm at all. Vite then served index.html for that URL, the
 * worker died with "Incorrect response MIME type", and the console showed
 * errors while the bot silently dropped to the weaker FallbackBot.
 *
 * scripts/setup-stockfish.js (wired to npm postinstall) copies the matching
 * build from node_modules into public/. These tests prove it copies, stays
 * idempotent, repairs partial copies, and degrades gracefully.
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

describe('setup-stockfish script', () => {
  it('copies the matching wasm next to the worker when it is missing', () => {
    makeSource(4096)
    makeWorker()

    const result = setupStockfish({ sourceDir, targetDir, logger })

    expect(result.copied).toBe(true)
    expect(result.reason).toBe('copied')
    const target = join(targetDir, 'stockfish.wasm')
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
    const target = join(targetDir, 'stockfish.wasm')
    writeFileSync(target, Buffer.alloc(4096, 9))

    const second = setupStockfish({ sourceDir, targetDir, logger })
    expect(second.copied).toBe(false)
    expect(second.reason).toBe('up-to-date')
    expect(readFileSync(target)[0]).toBe(9) // untouched
    expect(logger.log).toHaveBeenCalledTimes(1) // only the first run logged
  })

  it('repairs a partial/corrupt previous copy (size mismatch)', () => {
    makeSource(4096)
    makeWorker()
    writeFileSync(join(targetDir, 'stockfish.wasm'), Buffer.alloc(10, 1)) // truncated

    const result = setupStockfish({ sourceDir, targetDir, logger })

    expect(result.copied).toBe(true)
    expect(result.reason).toBe('repaired')
    expect(statSync(join(targetDir, 'stockfish.wasm')).size).toBe(4096)
  })

  it('warns and skips when the source build is missing (clone without npm install)', () => {
    makeWorker() // no source wasm at all

    const result = setupStockfish({ sourceDir, targetDir, logger })

    expect(result.copied).toBe(false)
    expect(result.reason).toBe('source-missing')
    expect(existsSync(join(targetDir, 'stockfish.wasm'))).toBe(false)
    expect(logger.warn).toHaveBeenCalledTimes(1)
    expect(logger.warn.mock.calls[0][0]).toContain('npm install')
    expect(logger.log).not.toHaveBeenCalled()
  })

  it('skips when the worker itself is missing (nothing would load the wasm)', () => {
    makeSource(4096)

    const result = setupStockfish({ sourceDir, targetDir, logger })

    expect(result.copied).toBe(false)
    expect(result.reason).toBe('no-worker')
    expect(existsSync(join(targetDir, 'stockfish.wasm'))).toBe(false)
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
    expect(statSync(join(targetDir, 'stockfish.wasm')).size).toBe(0)
  })

  it('uses the exact build the shipped worker pairs with (single-thread 18)', () => {
    // The shipped worker is stockfish-18-single.js — it hardcodes the fetch of
    // "stockfish.wasm", and only stockfish-18-single.wasm matches it (the
    // plain stockfish.wasm in the package belongs to the multi-thread build
    // and would fail to instantiate). Guard the pairing assumptions.
    const workerSrc = readFileSync(join(ROOT, 'public', 'stockfish-worker.js'), 'utf8')
    expect(workerSrc).toContain('stockfish.wasm')

    const packageSrc = readFileSync(
      join(ROOT, 'node_modules', 'stockfish', 'bin', 'stockfish-18-single.js'), 'utf8'
    )
    expect(workerSrc.replace(/\r\n/g, '\n')).toBe(packageSrc.replace(/\r\n/g, '\n'))

    expect(existsSync(join(ROOT, 'node_modules', 'stockfish', 'bin', 'stockfish-18-single.wasm'))).toBe(true)
  })

  it('the real public/ wasm (when present) matches the source build byte-for-byte in size', () => {
    const source = join(ROOT, 'node_modules', 'stockfish', 'bin', 'stockfish-18-single.wasm')
    const target = join(ROOT, 'public', 'stockfish.wasm')
    if (!existsSync(target)) return // fresh clone — postinstall has not run yet
    expect(existsSync(source)).toBe(true)
    expect(statSync(target).size).toBe(statSync(source).size)
  })
})
