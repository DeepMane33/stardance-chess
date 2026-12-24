import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { StockfishBot } from '../src/bot/StockfishBot.js'

/**
 * Tests for StockfishBot's init/recovery contract.
 *
 * The old implementation cached `initPromise` forever — including after it
 * REJECTED. One transient worker failure (missing stockfish.wasm, MIME
 * error, 10s timeout) therefore poisoned the engine for the rest of the
 * session: every later init() re-threw the same old error and getBestMove
 * could only ever return null. These tests prove a failed init can be
 * retried with a fresh worker, that healthy sessions return real moves,
 * and that persistent failures degrade to null WITHOUT throwing (so
 * main.js can fall back to FallbackBot instead of crashing).
 */

const FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'

class MockWorker {
  static instances = []
  static mode = 'ok' // 'ok' | 'fail' | 'silent'

  constructor(url) {
    this.url = url
    this.sent = []
    this.onmessage = null
    this.onerror = null
    this.terminated = false
    MockWorker.instances.push(this)

    if (MockWorker.mode === 'fail') {
      // Simulates the real failure: wasm missing → "Incorrect response MIME type"
      setTimeout(() => this.onerror?.(new Error('Incorrect response MIME type for stockfish.wasm')), 0)
    }
  }

  postMessage(msg) {
    this.sent.push(msg)
    if (MockWorker.mode !== 'ok') return
    if (msg === 'uci') {
      setTimeout(() => this.onmessage?.({ data: 'uciok' }), 0)
    } else if (msg === 'isready') {
      setTimeout(() => this.onmessage?.({ data: 'readyok' }), 0)
    } else if (typeof msg === 'string' && msg.startsWith('go ')) {
      setTimeout(() => this.onmessage?.({ data: 'bestmove d2d4 ponder d7d5' }), 0)
    }
  }

  terminate() {
    this.terminated = true
  }
}

describe('StockfishBot init/recovery', () => {
  let errorSpy, logSpy, warnSpy

  beforeEach(() => {
    MockWorker.instances = []
    MockWorker.mode = 'ok'
    vi.stubGlobal('Worker', MockWorker)
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('init() succeeds against a healthy worker and reports ready', async () => {
    const bot = new StockfishBot()
    await bot.init()

    expect(bot.ready).toBe(true)
    expect(bot.workerError).toBeNull()
    expect(MockWorker.instances).toHaveLength(1)
    expect(MockWorker.instances[0].sent).toContain('uci')
    expect(MockWorker.instances[0].sent).toContain('isready')
    expect(logSpy).toHaveBeenCalledWith('[Stockfish] Initialized successfully')
  })

  it('init() is idempotent while healthy (does not spawn extra workers)', async () => {
    const bot = new StockfishBot()
    await bot.init()
    await bot.init()
    await bot.init()
    expect(MockWorker.instances).toHaveLength(1)
  })

  it('a FAILED init rejects but can be retried with a FRESH worker (no poisoned promise)', async () => {
    MockWorker.mode = 'fail'
    const bot = new StockfishBot()

    // First attempt fails (the wasm MIME error)
    await expect(bot.init()).rejects.toThrow(/MIME|stockfish/i)
    expect(bot.ready).toBe(false)
    expect(MockWorker.instances).toHaveLength(1)

    // The stale worker from the failed attempt must be torn down
    expect(MockWorker.instances[0].terminated).toBe(true)

    // THE REGRESSION: this second init used to re-throw the cached rejection
    // forever. Now it must create a fresh worker and actually succeed.
    MockWorker.mode = 'ok'
    await expect(bot.init()).resolves.toBeUndefined()
    expect(bot.ready).toBe(true)
    expect(MockWorker.instances).toHaveLength(2)
    expect(MockWorker.instances[1].terminated).toBe(false)
    expect(errorSpy).toHaveBeenCalled() // the first failure was still logged
  })

  it('repeated failures keep allowing retries instead of locking up', async () => {
    MockWorker.mode = 'fail'
    const bot = new StockfishBot()

    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(bot.init()).rejects.toThrow()
    }
    expect(MockWorker.instances).toHaveLength(3)

    MockWorker.mode = 'ok'
    await bot.init()
    expect(bot.ready).toBe(true)
    expect(MockWorker.instances).toHaveLength(4)
  })

  it('init() times out after 10s when the worker never answers', async () => {
    vi.useFakeTimers()
    MockWorker.mode = 'silent'
    const bot = new StockfishBot()

    const pending = bot.init()
    const assertion = expect(pending).rejects.toThrow(/timeout/i)
    await vi.advanceTimersByTimeAsync(10001)
    await assertion

    expect(bot.ready).toBe(false)
    expect(bot.workerError).toBeInstanceOf(Error)
  })

  it('getBestMove returns null on persistent failure — never throws (FallbackBot path)', async () => {
    MockWorker.mode = 'fail'
    const bot = new StockfishBot()

    const move = await bot.getBestMove(FEN, 1200)

    expect(move).toBeNull()
    expect(bot.ready).toBe(false)
    expect(errorSpy).toHaveBeenCalled()
  })

  it('getBestMove returns the engine move on a healthy worker', async () => {
    const bot = new StockfishBot()
    await bot.init()

    const move = await bot.getBestMove(FEN, 1200)

    expect(move).toBe('d2d4')
    const sent = MockWorker.instances[0].sent
    expect(sent.some((c) => c.startsWith('position fen '))).toBe(true)
    expect(sent.some((c) => c.startsWith('go movetime '))).toBe(true)
  })

  it('getBestMove recovers after an earlier init failure (retry inside the call)', async () => {
    MockWorker.mode = 'fail'
    const bot = new StockfishBot()
    await expect(bot.init()).rejects.toThrow() // session starts broken

    MockWorker.mode = 'ok'
    const move = await bot.getBestMove(FEN, 1200)
    expect(move).toBe('d2d4')
    expect(bot.ready).toBe(true)
  })

  it('maps ELO to the correct Stockfish Skill Level option', async () => {
    const bot = new StockfishBot()
    await bot.init()

    bot.setSkillLevel(2000) // → skill 18
    bot.setSkillLevel(800)  // → skill 6

    const options = MockWorker.instances[0].sent.filter((c) => c.startsWith('setoption'))
    expect(options).toContain('setoption name Skill Level value 18')
    expect(options).toContain('setoption name Skill Level value 6')
  })

  it('destroy() terminates the worker and allows a completely fresh init', async () => {
    const bot = new StockfishBot()
    await bot.init()
    expect(MockWorker.instances).toHaveLength(1)

    bot.destroy()
    expect(MockWorker.instances[0].terminated).toBe(true)
    expect(bot.ready).toBe(false)

    await bot.init()
    expect(bot.ready).toBe(true)
    expect(MockWorker.instances).toHaveLength(2)
  })

  it('destroy() resolves a pending bestmove waiter instead of leaking it', async () => {
    const bot = new StockfishBot()
    await bot.init()

    const waiter = vi.fn()
    bot.pendingResolve = waiter

    bot.destroy()
    expect(waiter).toHaveBeenCalledWith(null)
    expect(bot.pendingResolve).toBeNull()
    expect(bot.worker).toBeNull()
    expect(() => bot.destroy()).not.toThrow() // second call is a safe no-op
  })
})
