import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'

/**
 * Regression test for the ultimate "pieces vanish" failure mode:
 *
 *   Game.loop() was the ONLY thing scheduling requestAnimationFrame. If any
 *   draw call inside it threw (e.g. GhostPiece.drawShadow with a negative
 *   ellipse radius), the exception escaped the loop, rAF was never
 *   re-scheduled, and the canvas froze forever — while the engine, clocks,
 *   bot and sound kept running. The board appeared empty/invisible and the
 *   game was unplayable.
 *
 * These tests exercise the REAL Game.prototype.loop and prove:
 *   - A throwing frame never escapes loop() and never stops the next frame
 *     from being scheduled (the loop is self-healing).
 *   - Transient animation state (moveAnim / ghosts / captureEffect) is
 *     hard-reset after an error so the next frame renders cleanly instead
 *     of re-throwing every frame.
 *   - Errors are logged sparingly (max 3) instead of flooding the console.
 *   - A broken cleanup can itself never kill the loop.
 */

// main.js runs `new Game()` at module scope, which requires the canvas element.
document.body.innerHTML = '<canvas id="game-canvas"></canvas>'

let game = null
let importError = null
let consoleErrorSpy = null

beforeAll(async () => {
  // Silence any noise from Game.init() rejecting under jsdom (no AudioContext,
  // no full DOM) — module evaluation only needs the constructor to succeed.
  consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    ({ game } = await import('../src/main.js'))
  } catch (err) {
    importError = err
  }
})

afterAll(() => {
  consoleErrorSpy?.mockRestore()
})

function makeFakeGame(overrides = {}) {
  const fake = Object.create(Object.getPrototypeOf(game))
  fake.running = true
  fake.timeController = {
    update() {},
    getScaledDelta: (d) => d,
    getTimeScale: () => 1
  }
  fake.animationManager = {
    update() {},
    getCamera: () => null,
    getGhostPieces: () => [],
    getTrails: () => [],
    getCaptureEffects: () => null,
    cancelAll() { fake._cancelAllCalled = (fake._cancelAllCalled || 0) + 1 }
  }
  fake.renderer = {
    particleSystem: null,
    pieceRenderer: { moveAnim: 'stale-move', ghostPiece: { alpha: 1 }, victimGhostPiece: null },
    render() {}
  }
  fake.engine = {}
  fake.postProcessing = null
  fake._accumulator = 0
  Object.assign(fake, overrides)
  return fake
}

describe('Game.loop never dies (render-loop crash regression)', () => {
  let rafCallbacks
  let originalRaf

  beforeEach(() => {
    rafCallbacks = []
    originalRaf = globalThis.requestAnimationFrame
    globalThis.requestAnimationFrame = (cb) => rafCallbacks.push(cb)
    globalThis.cancelAnimationFrame = () => {}
  })

  afterEach(() => {
    if (originalRaf) globalThis.requestAnimationFrame = originalRaf
    else delete globalThis.requestAnimationFrame
  })

  it('module imported successfully (constructor ran at module scope)', () => {
    expect(importError).toBeNull()
    expect(game).toBeTruthy()
    expect(typeof game.constructor.prototype.loop).toBe('function')
    expect(typeof game.constructor.prototype._handleLoopError).toBe('function')
  })

  it('a throwing renderer.render does not escape loop() and the next frame is still scheduled', () => {
    const fake = makeFakeGame()
    const loop = fake.constructor.prototype.loop

    fake.renderer.render = () => { throw new Error('IndexSizeError: negative ellipse radius') }

    expect(() => loop.call(fake, 1000)).not.toThrow()
    // THE core guarantee: the next frame was scheduled despite the error
    expect(rafCallbacks).toHaveLength(1)

    // Circuit breaker cleared the stale animation state that caused the crash
    expect(fake._cancelAllCalled).toBe(1)
    expect(fake.renderer.pieceRenderer.moveAnim).toBeNull()
    expect(fake.renderer.pieceRenderer.ghostPiece).toBeNull()
    expect(fake.renderer.pieceRenderer.victimGhostPiece).toBeNull()

    // The error was reported (so regressions stay visible)
    expect(consoleErrorSpy).toHaveBeenCalled()
    const loggedAfterFirst = consoleErrorSpy.mock.calls.length

    // The next frame runs a healthy render and schedules yet another frame
    let rendered = false
    fake.renderer.render = () => { rendered = true }
    const next = rafCallbacks.splice(0)[0]
    expect(() => next(1016)).not.toThrow()
    expect(rendered).toBe(true)
    expect(rafCallbacks).toHaveLength(1)
    expect(consoleErrorSpy.mock.calls.length).toBe(loggedAfterFirst) // no new logs
  })

  it('repeated frame errors are logged at most 3 times (no console flood)', () => {
    const fake = makeFakeGame()
    const loop = fake.constructor.prototype.loop
    const before = consoleErrorSpy.mock.calls.length

    fake.renderer.render = () => { throw new Error('persistent boom') }
    for (let i = 0; i < 12; i++) {
      expect(() => loop.call(fake, 1000 + i * 16)).not.toThrow()
      const cb = rafCallbacks.splice(0)[0]
      expect(cb).toBeTruthy() // every single frame scheduled its successor
    }
    expect(consoleErrorSpy.mock.calls.length - before).toBeLessThanOrEqual(3)
  })

  it('an error thrown by animationManager.update is also recovered', () => {
    const fake = makeFakeGame({
      _accumulator: 1, // prime the fixed-step loop so update() actually runs
      animationManager: {
        update() { throw new Error('camera blew up') },
        getCamera: () => null,
        getGhostPieces: () => [],
        getTrails: () => [],
        getCaptureEffects: () => null,
        cancelAll() { fake._cancelAllCalled = (fake._cancelAllCalled || 0) + 1 }
      }
    })
    const loop = fake.constructor.prototype.loop

    expect(() => loop.call(fake, 2000)).not.toThrow()
    expect(rafCallbacks).toHaveLength(1)
    expect(fake._cancelAllCalled).toBe(1)
  })

  it('a broken error-cleanup can never kill the loop either', () => {
    const fake = makeFakeGame({
      animationManager: {
        update() {},
        getCamera: () => null,
        getGhostPieces: () => [],
        getTrails: () => [],
        getCaptureEffects: () => null,
        cancelAll() { throw new Error('cleanup exploded') }
      }
    })
    const loop = fake.constructor.prototype.loop
    fake.renderer.render = () => { throw new Error('frame boom') }

    expect(() => loop.call(fake, 3000)).not.toThrow()
    expect(rafCallbacks).toHaveLength(1) // still scheduled
  })

  it('a healthy frame renders and schedules exactly one successor frame', () => {
    const fake = makeFakeGame()
    const loop = fake.constructor.prototype.loop
    let renderCalls = 0
    fake.renderer.render = () => { renderCalls++ }

    loop.call(fake, 4000)
    expect(renderCalls).toBe(1)
    expect(rafCallbacks).toHaveLength(1)
    expect(fake._cancelAllCalled).toBeUndefined() // no error path taken
  })

  it('loop() is a no-op once running=false (clean shutdown, no zombie frames)', () => {
    const fake = makeFakeGame({ running: false })
    const loop = fake.constructor.prototype.loop

    expect(() => loop.call(fake, 5000)).not.toThrow()
    expect(rafCallbacks).toHaveLength(0)
  })

  it('_handleLoopError tolerates a completely broken game object', () => {
    const fake = Object.create(game.constructor.prototype)
    // No animationManager, no renderer at all — must not throw
    expect(() => fake._handleLoopError(new Error('totally broken'))).not.toThrow()
    expect(fake._loopErrorCount).toBe(1)
  })
})
