#!/usr/bin/env node
/**
 * Copies the Stockfish WASM binary from node_modules into public/ so the
 * browser worker (/stockfish-worker.js) can actually load it.
 *
 * Why this exists:
 *   - public/stockfish-worker.js is a byte-copy of stockfish-18-single.js
 *     from the `stockfish` npm package.
 *   - When spawned WITHOUT a location hash (which is how StockfishBot
 *     creates it: `new Worker('/stockfish-worker.js')`), the stockfish
 *     worker derives its WASM URL from ITS OWN script URL:
 *
 *         u = location.origin +
 *             location.pathname.replace(/\.js$/i, ".wasm")
 *
 *     i.e. /stockfish-worker.js  ->  /stockfish-worker.wasm.
 *     (NOT "stockfish.wasm" — the minified source contains that string as
 *     Emscripten's default, but locateFile/instantiateWasm override it with
 *     the derived name. Copying the binary to the wrong name is exactly the
 *     bug this script exists to prevent: Vite's SPA fallback answers
 *     index.html for the missing URL, WebAssembly.compileStreaming dies
 *     with "Incorrect response MIME type", and the console shows errors
 *     while the bot silently degrades to FallbackBot after a 10s timeout.)
 *   - The .wasm file is ~113 MB, which exceeds GitHub's 100 MB file limit,
 *     so it is gitignored (see .gitignore) and is NOT in the repository.
 *   - Without this script, a fresh clone has no wasm at all.
 *
 * The script is idempotent, never fails an npm install (missing source just
 * prints a warning), and always pairs the worker with its matching build:
 *   public/stockfish-worker.js   ==  stockfish-18-single.js
 *   public/stockfish-worker.wasm ==  stockfish-18-single.wasm
 *
 * Run manually:  node scripts/setup-stockfish.js
 * Run on install: wired up as the "postinstall" script in package.json.
 */
import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * The WASM filename a stockfish worker will fetch, derived from its own
 * script name — a faithful mirror of the worker's runtime derivation:
 *
 *   u = decodeURIComponent(
 *         location.hash.split(",")[0] ||
 *         location.origin + location.pathname.replace(/\.js$/i, ".wasm"))
 *
 * StockfishBot spawns the worker without a hash, so the second branch wins
 * and only the FILENAME (pathname) matters. Keeping this rule in ONE place
 * (used as the default target below, and asserted against the real shipped
 * worker by the tests) means renaming the worker file can never silently
 * break the worker<->wasm pairing again.
 *
 * @param {string} workerName worker script filename, e.g. "stockfish-worker.js"
 * @returns {string} the wasm filename it will request, e.g. "stockfish-worker.wasm"
 */
export function deriveWasmName(workerName) {
  return workerName.replace(/\.js$/i, '.wasm')
}

/**
 * Ensure the WASM binary the shipped worker expects exists in targetDir.
 *
 * @param {object}   [options]
 * @param {string}   [options.sourceDir]  dir containing node_modules builds
 * @param {string}   [options.targetDir]  dir the dev server serves (public/)
 * @param {string}   [options.workerName] worker JS that must exist to be useful
 * @param {string}   [options.wasmName]   name the worker fetches
 *                                         (default: derived from workerName,
 *                                         mirroring the worker's own
 *                                         location.pathname derivation)
 * @param {string}   [options.sourceName] matching build file to copy
 * @param {{log: Function, warn: Function}} [options.logger]
 * @returns {{copied: boolean, reason: string, source: string, target: string}}
 */
export function setupStockfish({
  sourceDir = join(ROOT, 'node_modules', 'stockfish', 'bin'),
  targetDir = join(ROOT, 'public'),
  workerName = 'stockfish-worker.js',
  wasmName = deriveWasmName(workerName),
  sourceName = 'stockfish-18-single.wasm',
  logger = console
} = {}) {
  const source = join(sourceDir, sourceName)
  const target = join(targetDir, wasmName)
  const worker = join(targetDir, workerName)
  const result = { copied: false, reason: '', source, target }

  // The worker is what fetches the wasm — without it nothing would load it.
  if (!existsSync(worker)) {
    result.reason = 'no-worker'
    logger.warn(`[setup-stockfish] ${workerName} not found in ${targetDir} — nothing to serve the wasm to, skipping.`)
    return result
  }

  // Fresh clone without `npm install`, or a package layout change.
  if (!existsSync(source)) {
    result.reason = 'source-missing'
    logger.warn(
      `[setup-stockfish] ${sourceName} not found in ${sourceDir}.\n` +
      '  Run `npm install` so the stockfish package is present, otherwise the bot engine\n' +
      '  will fail to load and fall back to the weaker FallbackBot.'
    )
    return result
  }

  const sourceSize = statSync(source).size
  const targetExists = existsSync(target)
  const targetSize = targetExists ? statSync(target).size : -1

  // Already there and byte-identical in size → nothing to do (idempotent).
  // Still log it: npm postinstall output is how a developer can confirm the
  // engine asset is in place without opening public/.
  if (targetExists && targetSize === sourceSize) {
    result.reason = 'up-to-date'
    logger.log(`[setup-stockfish] up-to-date: ${join(targetDir, wasmName)} already matches ${sourceName}`)
    return result
  }

  // Copy when missing OR when the previous copy was partial/corrupt
  // (a size mismatch would otherwise produce a cryptic wasm instantiate error).
  mkdirSync(dirname(target), { recursive: true })
  copyFileSync(source, target)
  result.copied = true
  result.reason = targetExists ? 'repaired' : 'copied'

  const mb = (sourceSize / (1024 * 1024)).toFixed(1)
  logger.log(`[setup-stockfish] ${result.reason}: ${sourceName} → ${join(targetDir, wasmName)} (${mb} MB)`)
  return result
}

// CLI entry point — only when executed directly (not when imported by tests).
const invokedDirectly = process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href

if (invokedDirectly) {
  // Always exit 0: a missing optional engine asset must never break installs
  // or CI — setupStockfish() already logged a warning explaining what to do.
  setupStockfish()
  process.exitCode = 0
}
