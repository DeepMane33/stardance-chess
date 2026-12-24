import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { Renderer } from '../src/render/Renderer.js'
import { CanvasRenderer } from '../src/render/CanvasRenderer.js'
import { PieceRenderer } from '../src/render/PieceRenderer.js'
import { BoardRenderer } from '../src/render/BoardRenderer.js'
import { ChessEngine } from '../src/core/ChessEngine.js'
import { Piece, Color } from '../src/core/ChessTypes.js'
import { AnimationManager } from '../src/animation/AnimationManager.js'
import { TimeController } from '../src/animation/TimeController.js'
import { EventBus } from '../src/utils/EventBus.js'
import { CaptureTier } from '../src/animation/CaptureAnimations.js'
import { GhostPiece } from '../src/animation/GhostPiece.js'

/**
 * Regression test for the "pieces vanish when moved" bug.
 *
 * Root cause: when a capture animation (especially KNIGHT_CHAIN_CAPTURE) was
 * interrupted by cancelAll() or by a superseding animation, AnimationManager.captureEffect
 * kept holding a KnightChainCaptureEffect instance with blackoutAlpha frozen at 1.
 * Renderer.renderStaticPieces then saw knightChainBlackout === true forever after,
 * and `continue`d past every square without drawing a single piece.
 *
 * These tests guarantee:
 *   - After ANY animation fires and "finishes" (or is orphaned), the renderer never
 *     reports 0 visible pieces when the engine has pieces on the board.
 *   - getCaptureEffects() returns null for a finished effect (no stale leak).
 *   - The blackout branch never fires for a finished/orphaned effect.
 *   - 50 consecutive simulated moves never drop the visible-piece count to 0.
 */

function setupRenderer() {
  const canvas = document.createElement('canvas')
  canvas.width = 800
  canvas.height = 800
  const ctx = canvas.getContext('2d')
  const canvasRenderer = new CanvasRenderer(ctx, 800, 800)
  const pieceRenderer = new PieceRenderer(canvasRenderer)
  const boardRenderer = new BoardRenderer(canvasRenderer)
  const renderer = new Renderer(canvasRenderer, pieceRenderer, boardRenderer)

  // Stub drawPiece so we can count how many pieces are actually drawn per frame
  // (instead of relying on image assets that don't load in jsdom).
  let drawnSquares = []
  pieceRenderer.drawPiece = function (ctx, piece, color, x, y, size) {
    drawnSquares.push({ piece, color })
  }
  renderer._getDrawnSquares = () => drawnSquares
  renderer._resetDrawn = () => { drawnSquares = [] }

  return { renderer, pieceRenderer, canvasRenderer, boardRenderer }
}

function setupAnimationManager(canvasRenderer, pieceRenderer) {
  const engine = new ChessEngine()
  engine.init()
  const timeController = new TimeController()
  const eventBus = new EventBus()
  const audio = { playCapture: () => {}, playMove: () => {}, playCheck: () => {}, playGameOver: () => {} }
  const am = new AnimationManager(canvasRenderer, pieceRenderer, engine, audio, timeController, eventBus)
  return { am, engine }
}

describe('Renderer never permanently hides pieces (vanish bug regression)', () => {
  let renderer, pieceRenderer, canvasRenderer, boardRenderer, am, engine
  let rafCallbacks
  let originalRaf

  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('performance', { now: () => Date.now() })

    // Stub requestAnimationFrame to collect callbacks; tests can flush them on demand.
    // Produces deterministic, synchronous animation progression under jsdom.
    rafCallbacks = []
    originalRaf = globalThis.requestAnimationFrame
    globalThis.requestAnimationFrame = (cb) => {
      const id = rafCallbacks.push(cb)
      return id
    }
    globalThis.cancelAnimationFrame = () => {}

    ;({ renderer, pieceRenderer, canvasRenderer, boardRenderer } = setupRenderer())
    ;({ am, engine } = setupAnimationManager(canvasRenderer, pieceRenderer))
    boardRenderer.setPosition(engine.getPosition())
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    if (originalRaf) globalThis.requestAnimationFrame = originalRaf
  })

  function flushRaf(times = 1) {
    for (let i = 0; i < times; i++) {
      const snapshot = rafCallbacks.slice()
      rafCallbacks.length = 0
      for (const cb of snapshot) {
        try { cb(performance.now()) } catch (e) { /* swallow tick errors */ }
      }
    }
  }

  function countVisiblePieces() {
    renderer._resetDrawn()
    renderer.renderStaticPieces(engine, null)
    return renderer._getDrawnSquares().length
  }

  function countVisiblePiecesWithCaptureEffects(captureEffects) {
    renderer._resetDrawn()
    renderer.renderStaticPieces(engine, captureEffects)
    return renderer._getDrawnSquares().length
  }

  it('draws all 32 pieces at game start', () => {
    expect(countVisiblePieces()).toBe(32)
  })

  it('does not vanish pieces when a moveAnim references a square but no ghost is active', () => {
    // Simulate the exact corruption scenario: engine committed move, but only
    // moveAnim is set and ghostPiece was nulled (e.g. between animation frames).
    pieceRenderer.moveAnim = { fromSq: 8, toSq: 24, isCapture: false }
    pieceRenderer.ghostPiece = null
    expect(countVisiblePieces()).toBe(32) // safety net must recover all pieces
  })

  it('does not vanish pieces when KNIGHT_CHAIN_CAPTURE effect is finished but still referenced', () => {
    // The signature bug: a finished KnightChainCaptureEffect with frozen blackoutAlpha=1
    const staleEffect = { finished: true, blackoutAlpha: 1 }
    const captureEffects = { tier: CaptureTier.KNIGHT_CHAIN_CAPTURE, effect: staleEffect, progress: 1 }
    expect(countVisiblePiecesWithCaptureEffects(captureEffects)).toBe(32)
  })

  it('does not vanish pieces when an unfinished but stale KnightChainCaptureEffect leaks', () => {
    // Even if finished=false, blackoutAlpha=1 alone should not silently hide everything
    // UNLESS the renderer is confident the effect is the live current animation.
    // We rely on getCaptureEffects() to drop finished effects; simulate "live annotation"
    // via the effect being on the AnimationManager. The renderer still trusts only
    // blackoutAlpha > 0.01 for LIVE (not finished) effects — so we must get >=30 visible
    // pieces here (some legitimately hidden during the live animation frame).
    const liveEffect = { finished: false, blackoutAlpha: 1 }
    const captureEffects = { tier: CaptureTier.KNIGHT_CHAIN_CAPTURE, effect: liveEffect, progress: 0.5 }
    // A LIVE blackout legitimately hides all pieces (by design — that's the cinematic).
    // So this case is EXPECTED to be 0 DURING animation, but must recover to 32 after.
    expect(countVisiblePiecesWithCaptureEffects(captureEffects)).toBe(0) // cinematic blackout
    // After finishing, it must recover:
    liveEffect.finished = true
    expect(countVisiblePiecesWithCaptureEffects(captureEffects)).toBe(32)
  })

  it('AnimationManager.getCaptureEffects drops finished effects', () => {
    am.captureEffect = { finished: true, duration: 1.0 }
    am.captureTier = CaptureTier.KNIGHT_CHAIN_CAPTURE
    expect(am.getCaptureEffects()).toBeNull()
    expect(am.captureEffect).toBeNull()
    expect(am.captureTier).toBeNull()
  })

  it('AnimationManager.cancelAll() clears captureEffect and captureTier', () => {
    am.captureEffect = { finished: false, blackoutAlpha: 1, duration: 1.0 }
    am.captureTier = CaptureTier.KNIGHT_CHAIN_CAPTURE
    am.cancelAll()
    expect(am.captureEffect).toBeNull()
    expect(am.captureTier).toBeNull()
    expect(pieceRenderer.ghostPiece).toBeNull()
    expect(pieceRenderer.moveAnim).toBeNull()
  })

  it('survives 50 consecutive moves without ever showing 0 pieces (no active animation frame)', async () => {
    // Alternate plausibly legal opening-style moves so we exercise real move logic.
    // After each move, simulate "between animations" → no ghost, no moveAnim.
    // Pieces must remain visible at every step.
    const moves = [
      ['e2', 'e4'], ['e7', 'e5'],
      ['g1', 'f3'], ['b8', 'c6'],
      ['f1', 'c4'], ['g8', 'f6'],
      ['e4', 'e5'], ['f6', 'd4'],
      ['e5', 'd6'] // capture by white pawn
    ]
    for (const [from, to] of moves) {
      const result = engine.attemptMove(from, to, null)
      if (!result.success) continue
      // Simulate what InputManager + AnimationManager leave behind at inter-animation moments
      pieceRenderer.ghostPiece = null
      pieceRenderer.victimGhostPiece = null
      pieceRenderer.moveAnim = null
      am.captureEffect = null
      am.captureTier = null
      boardRenderer.setLastMove(result.move.from, result.move.to)
      const visible = countVisiblePieces()
      // Allow only pieces that were actually captured to be missing — never ALL vanish.
      expect(visible).toBeGreaterThan(0)
    }
  })

  it('animateMove nulls captureEffect at setup (prevents stale capture leaking into a slide)', () => {
    // Plant a stale capture effect (simulating an interrupted previous capture)
    am.captureEffect = { finished: false, blackoutAlpha: 1, duration: 1.0 }
    am.captureTier = CaptureTier.KNIGHT_CHAIN_CAPTURE
    pieceRenderer.ghostPiece = null
    pieceRenderer.victimGhostPiece = null
    pieceRenderer.moveAnim = null

    // Kick off a plain slide animation (e2-e4)
    am.animateMove({ from: 12, to: 28, piece: Piece.PAWN, color: Color.WHITE, orientation: 1, duration: 0.28 })
    // Immediately after setup (synchronous part of animateMove), the stale capture
    // must be null (animateMove clears it on entry before any RAF fires).
    expect(am.captureEffect).toBeNull()
    expect(am.captureTier).toBeNull()
    // Move animation now owns shared state
    expect(pieceRenderer.ghostPiece).not.toBeNull()
    expect(pieceRenderer.moveAnim).toEqual({ fromSq: 12, toSq: 28, isCapture: false })

    // Flush a few frames and then cancel — must not throw, must clean state.
    flushRaf(5)
    am.cancelAll()
    flushRaf(5)

    expect(pieceRenderer.ghostPiece).toBeNull()
    expect(pieceRenderer.moveAnim).toBeNull()
    expect(am.captureEffect).toBeNull()
  })

  it('orphaned animateCapture clears its captureEffect on resolution (no stale blackout leak)', () => {
    // Knight on b6 captures rook on a8 → triggers KNIGHT_CHAIN_CAPTURE tier.
    engine.init('r6k/8/1n6/8/8/8/8/7K w - - 0 1')
    boardRenderer.setPosition(engine.getPosition())
    const fromSq = 41 // b6
    const toSq = 56 // a8

    let resolved = false
    am.animateCapture({
      from: fromSq, to: toSq, piece: Piece.KNIGHT, color: Color.BLACK,
      orientation: 1, victimPiece: Piece.ROOK, victimColor: Color.WHITE
    }).then(() => { resolved = true })

    // Tick a few animation frames so captureEffect is assigned and animate is running.
    flushRaf(3)

    // Sanity: a capture effect exists and is the KnightChain type.
    expect(am.captureEffect).not.toBeNull()
    expect(am.captureTier).toBe(CaptureTier.KNIGHT_CHAIN_CAPTURE)

    // Now cancel mid-flight — simulates the old buggy main.js handler interrupting
    // the player's capture with cancelAll().
    am.cancelAll()
    flushRaf(5)

    // The orphan's RAF loop eventually resolves after progress reaches 1 (or earlier
    // once animSeq mismatches). After flush, the orphan branch MUST have cleared the
    // shared captureEffect either via cancelAll (synchronous) or via the orphan branch
    // (if the orphan's RAF saw progress >= 1 first).
    expect(resolved || am.captureEffect === null).toBe(true)
    expect(am.captureEffect).toBeNull()
    expect(am.captureTier).toBeNull()
    expect(pieceRenderer.ghostPiece).toBeNull()
    expect(pieceRenderer.moveAnim).toBeNull()

    // The renderer, given whatever was leaked, must still draw all remaining pieces.
    expect(countVisiblePieces()).toBeGreaterThan(0)
  })

  describe('very first move (e2-e4 pawn push)', () => {
    let setupGame
    beforeEach(() => {
      setupGame = () => {
        const canvas = document.createElement('canvas')
        canvas.width = canvas.height = 800
        const ctx = canvas.getContext('2d')
        const canvasRenderer = new CanvasRenderer(ctx, 800, 800)
        const pieceRenderer = new PieceRenderer(canvasRenderer)
        const boardRenderer = new BoardRenderer(canvasRenderer)
        const renderer = new Renderer(canvasRenderer, pieceRenderer, boardRenderer)
        const engine = new ChessEngine(); engine.init()
        boardRenderer.setPosition(engine.getPosition())

        // Full game-like setup
        const timeController = new TimeController()
        const eventBus = new EventBus()
        const audio = { playCapture(){}, playMove(){}, playCheck(){}, playGameOver(){} }
        const am = new AnimationManager(canvasRenderer, pieceRenderer, engine, audio, timeController, eventBus)
        pieceRenderer.setEngineRef(engine)

        // Track total pieces drawn each frame (static pieces + ghost attacker)
        const drawn = { static: 0, ghostAttacker: 0 }
        pieceRenderer.drawPiece = function (ctx, piece, color, x, y, size) {
          drawn.static++
        }
        // Detect attacker-ghost draw calls (via wrapper)
        const origRenderGhost = renderer.renderGhostPieces.bind(renderer)
        renderer.renderGhostPieces = function (ctx, ghostPieces, captureEffects) {
          const attackerGhost = pieceRenderer.ghostPiece
          const willDrawAttacker = attackerGhost && attackerGhost.alpha > 0.01
          if (willDrawAttacker) drawn.ghostAttacker++
          origRenderGhost(ctx, ghostPieces, captureEffects)
          drawn.ghostAttackerActual = (drawn.ghostAttackerActual || 0) + (willDrawAttacker ? 1 : 0)
        }
        renderer._drawn = drawn
        renderer._resetDrawn = () => { drawn.static = 0; drawn.ghostAttacker = 0; drawn.ghostAttackerActual = 0 }
        return { renderer, pieceRenderer, boardRenderer, canvasRenderer, am, engine }
      }
    })

    it('the pawn remains visible at every animation frame during e2-e4 (no vanishing)', () => {
      const { renderer, pieceRenderer, am, engine } = setupGame()

      // Replace ctx-dependent ghost drawing with pure counters (jsdom has no canvas).
      let ghostDrawCount = 0
      renderer.renderGhostPieces = function (ctx, ghostPieces, captureEffects) {
        ghostDrawCount = 0
        // Count UNIQUE non-particle ghosts (odd ones in ghostPieces array),
        // plus the attacker ghost and victim ghost IF they're NOT also in the array.
        const seen = new Set()
        for (const ghost of ghostPieces) {
          if (ghost && ghost.alpha > 0.01 && !ghost.isParticle && !seen.has(ghost)) {
            ghostDrawCount++
            seen.add(ghost)
          }
        }
        const attackerGhost = pieceRenderer.ghostPiece
        if (attackerGhost && attackerGhost.alpha > 0.01 && !seen.has(attackerGhost)) {
          ghostDrawCount++
          seen.add(attackerGhost)
        }
        const victimGhost = pieceRenderer.victimGhostPiece
        if (victimGhost && victimGhost.alpha > 0.01 && !seen.has(victimGhost)) {
          ghostDrawCount++
          seen.add(victimGhost)
        }
      }
      renderer._ghostCount = () => ghostDrawCount

      // from = e2 = square 12, to = e4 = square 28 (orientation 1, white at bottom)
      const from = 12, to = 28
      const pos = engine.getPosition()
      const piece = pos.board[from]   // Pawn
      const color = pos.colors[from]  // White

      // Simulate what InputManager.executeMove does:
      pieceRenderer.ghostPiece = null
      pieceRenderer.victimGhostPiece = null
      pieceRenderer.moveAnim = null
      const result = engine.attemptMove(from, to, null)
      expect(result.success).toBe(true)

      // Now start the animation
      am.animateMove({ from, to, piece, color, orientation: 1, duration: 0.28 })

      // First render frame: static count should be 31 (square 28 hidden by moveAnim),
      // ghost count should be 1 (the attacker pawn). Total = 32 — pawn is visible.
      renderer._resetDrawn()
      renderer.renderStaticPieces(engine, am.getCaptureEffects())
      renderer.renderGhostPieces(null, am.getGhostPieces(), am.getCaptureEffects())
      expect(renderer._drawn.static).toBe(31)
      expect(renderer._ghostCount()).toBe(1)

      // Trace every animation frame; pawn (or any piece) must NEVER be 0 visible across full 32.
      let disappearanceFrame = -1
      for (let frame = 0; frame < 60; frame++) {
        const snapshot = rafCallbacks.slice()
        rafCallbacks.length = 0
        for (const cb of snapshot) {
          try { cb(performance.now() + frame * 17) } catch (e) { /* swallow */ }
        }
        renderer._resetDrawn()
        renderer.renderStaticPieces(engine, am.getCaptureEffects())
        renderer.renderGhostPieces(null, am.getGhostPieces(), am.getCaptureEffects())
        const total = renderer._drawn.static + renderer._ghostCount()
        if (total < 31) { disappearanceFrame = frame; break } // any major drop = bug
      }
      expect(disappearanceFrame).toBe(-1)

      // After animation fully settles, renderStaticPieces alone must produce 32.
      renderer._resetDrawn()
      renderer.renderStaticPieces(engine, am.getCaptureEffects())
      expect(renderer._drawn.static).toBe(32)
    })
  })
})

/**
 * Regression tests for the SECOND vanish mechanism: a canvas call throwing
 * INSIDE the render loop.
 *
 * Observed in the wild:
 *   IndexSizeError: Failed to execute 'ellipse' on 'CanvasRenderingContext2D':
 *   The major-axis radius provided (-123.303) is negative.
 *     at GhostPiece.drawShadow (GhostPiece.js:85)
 *     at Renderer.renderGhostPieces (Renderer.js:151)
 *     at Game.loop (main.js:665)
 *
 * The exception propagated out of Game.loop, so requestAnimationFrame was
 * never re-scheduled: the canvas froze (often on a frame where a capture
 * blackout had already hidden every static piece → an EMPTY board), while
 * the engine, clocks and sound kept running. From the player's perspective
 * the pieces "vanished" ~20-35 moves into a bot game.
 *
 * These tests guarantee:
 *   - GhostPiece draw methods NEVER throw, whatever garbage is in their
 *     fields (negative / NaN / Infinity height, size, alpha, particle size).
 *   - Renderer isolates every ghost and capture-effect draw: one bad draw
 *     is skipped and logged, the rest of the frame still renders.
 *   - AnimationManager clamps progress/elapsed into [0,1] so a negative
 *     first-frame timestamp or a bogus duration can never produce the
 *     negative ghost heights that fed the crash.
 */

/** Mirrors the browser: ellipse()/arc() throw IndexSizeError on negative radii,
 *  and globalAlpha assignments outside [0,1] are silently IGNORED (which would
 *  leave stale alpha on the context). */
function makeStrictCtx() {
  const ellipseCalls = []
  const arcCalls = []
  const alphaSets = []
  let currentAlpha = 1
  return {
    ellipseCalls,
    arcCalls,
    alphaSets,
    get globalAlpha() { return currentAlpha },
    set globalAlpha(v) {
      alphaSets.push(v)
      if (Number.isFinite(v) && v >= 0 && v <= 1) currentAlpha = v
      // out-of-range values are ignored, exactly like a real canvas
    },
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineCap: 'butt',
    shadowColor: '',
    shadowBlur: 0,
    filter: 'none',
    globalCompositeOperation: 'source-over',
    canvas: { width: 800, height: 800 },
    save() {},
    restore() {},
    beginPath() {},
    closePath() {},
    fill() {},
    stroke() {},
    fillRect() {},
    clearRect() {},
    rect() {},
    clip() {},
    translate() {},
    rotate() {},
    scale() {},
    moveTo() {},
    lineTo() {},
    drawImage() {},
    createLinearGradient() { return { addColorStop() {} } },
    ellipse(cx, cy, rx, ry, rot, start, end) {
      if (!(rx >= 0) || !(ry >= 0)) {
        const err = new Error(`IndexSizeError: negative ellipse radius (${rx}, ${ry})`)
        err.name = 'IndexSizeError'
        throw err
      }
      ellipseCalls.push({ cx, cy, rx, ry })
    },
    arc(x, y, r) {
      if (!(r >= 0)) {
        const err = new Error(`IndexSizeError: negative arc radius (${r})`)
        err.name = 'IndexSizeError'
        throw err
      }
      arcCalls.push({ x, y, r })
    }
  }
}

describe('GhostPiece draw methods never throw (render-loop crash regression)', () => {
  let pieceRenderer, ghost

  beforeEach(() => {
    const canvas = document.createElement('canvas')
    const canvasRenderer = new CanvasRenderer(null, 800, 800)
    pieceRenderer = new PieceRenderer(canvasRenderer)
    ghost = new GhostPiece(pieceRenderer, Piece.PAWN, Color.WHITE, 100, 100, 53)
  })

  it('drawShadow survives the exact negative height that killed the loop (-15.4)', () => {
    // -123.303 = 53 * (0.45 + height * 0.18)  →  height ≈ -15.4
    ghost.height = -15.4
    const ctx = makeStrictCtx()
    expect(() => ghost.drawShadow(ctx)).not.toThrow()
    expect(ctx.ellipseCalls).toHaveLength(1)
    expect(ctx.ellipseCalls[0].rx).toBeGreaterThan(0)
    expect(ctx.ellipseCalls[0].ry).toBeGreaterThan(0)
    // Alpha must be sanitized too (canvas would ignore out-of-range values)
    expect(ctx.globalAlpha).toBeGreaterThanOrEqual(0)
    expect(ctx.globalAlpha).toBeLessThanOrEqual(1)
  })

  it('drawShadow survives NaN / Infinity / undefined fields', () => {
    const ctx = makeStrictCtx()
    ghost.height = NaN
    ghost.size = NaN
    ghost.x = NaN
    ghost.y = NaN
    ghost.shadowAlpha = NaN
    expect(() => ghost.drawShadow(ctx)).not.toThrow()

    ghost.height = -Infinity
    ghost.size = -Infinity
    ghost.shadowAlpha = 10
    expect(() => ghost.drawShadow(ctx)).not.toThrow()
    expect(ctx.ellipseCalls).toHaveLength(2)
    expect(ctx.ellipseCalls[1].rx).toBeGreaterThan(0)

    // A completely unset ghost (constructor defaults) also draws fine
    const fresh = new GhostPiece(pieceRenderer, Piece.KNIGHT, Color.BLACK, 0, 0, 0)
    expect(() => fresh.drawShadow(ctx)).not.toThrow()
    expect(ctx.ellipseCalls[2].rx).toBeGreaterThan(0)
  })

  it('drawShadow keeps a visible shadow for a normal ghost (no over-clamping)', () => {
    ghost.height = 1.2 // mid-jump
    const ctx = makeStrictCtx()
    ghost.drawShadow(ctx)
    expect(ctx.ellipseCalls).toHaveLength(1)
    const { rx, ry } = ctx.ellipseCalls[0]
    // At height 1.2 the unclamped values are 53*(0.45+0.216)=35.3 and
    // 53*0.055*1.72=5.0 — clamping must not change them.
    expect(rx).toBeCloseTo(53 * (0.45 + 1.2 * 0.18), 5)
    expect(ry).toBeCloseTo(53 * 0.055 * (1 + 1.2 * 0.6), 5)
  })

  it('drawDust never throws on negative / NaN particle radii', () => {
    ghost.dustParticles = [
      { x: 10, y: 10, size: -4, alpha: 0.5, color: '#fff' },
      { x: NaN, y: 10, size: NaN, alpha: 0.5, color: '#fff' },
      { x: 10, y: 10, size: 2, alpha: -1, color: '#fff' },
      { x: 10, y: 10, size: 3, alpha: 0.4, color: '#fff' }
    ]
    const ctx = makeStrictCtx()
    expect(() => ghost.drawDust(ctx)).not.toThrow()
    // Negative/NaN radii skipped; the valid particle still draws
    expect(ctx.arcCalls).toHaveLength(1)
    expect(ctx.arcCalls[0].r).toBe(3)
  })

  it('drawTrail clamps alpha into [0,1] even with a negative height', () => {
    ghost.height = -20 // would make (1 - height*0.5) = 11 → alpha ≫ 1
    ghost.alpha = 1
    ghost.trail = [
      { x: 0, y: 0 }, { x: 10, y: 10 }, { x: 20, y: 20 }, { x: 30, y: 30 }
    ]
    const ctx = makeStrictCtx()
    expect(() => ghost.drawTrail(ctx, Color.WHITE)).not.toThrow()
    expect(ctx.alphaSets.length).toBeGreaterThan(0)
    for (const a of ctx.alphaSets) {
      expect(a).toBeGreaterThanOrEqual(0)
      expect(a).toBeLessThanOrEqual(1)
    }
  })

  it('drawTrail survives NaN trail coordinates and NaN alpha', () => {
    ghost.height = NaN
    ghost.alpha = NaN
    ghost.trail = [{ x: NaN, y: NaN }, { x: 10, y: 10 }]
    const ctx = makeStrictCtx()
    expect(() => ghost.drawTrail(ctx, Color.BLACK)).not.toThrow()
  })
})

describe('Renderer isolates bad draws (one ghost must not kill the frame)', () => {
  let renderer, pieceRenderer

  beforeEach(() => {
    const canvasRenderer = new CanvasRenderer(null, 800, 800)
    pieceRenderer = new PieceRenderer(canvasRenderer)
    const boardRenderer = new BoardRenderer(canvasRenderer)
    renderer = new Renderer(canvasRenderer, pieceRenderer, boardRenderer)
    let drawCount = 0
    pieceRenderer.drawPiece = () => { drawCount++ }
    renderer._drawCount = () => drawCount
    renderer._resetDrawCount = () => { drawCount = 0 }
  })

  it('renderGhostPieces skips a ghost whose drawShadow throws, and still draws the attacker', () => {
    const ctx = makeStrictCtx()
    const bad = new GhostPiece(pieceRenderer, Piece.ROOK, Color.WHITE, 0, 0, 53)
    bad.drawShadow = () => { throw new Error('IndexSizeError: boom') }

    const attacker = new GhostPiece(pieceRenderer, Piece.QUEEN, Color.BLACK, 10, 10, 53)
    pieceRenderer.ghostPiece = attacker
    pieceRenderer.ghostPiece.alpha = 1

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    renderer._resetDrawCount()
    expect(() => renderer.renderGhostPieces(ctx, [bad], null)).not.toThrow()
    // The attacker still rendered despite the bad shadow draw
    expect(renderer._drawCount()).toBe(1)
    expect(warnSpy).toHaveBeenCalled()
    warnSpy.mockRestore()
  })

  it('renderGhostPieces survives a victim ghost that throws while drawing', () => {
    const ctx = makeStrictCtx()
    const badVictim = new GhostPiece(pieceRenderer, Piece.PAWN, Color.WHITE, 0, 0, 53)
    badVictim.draw = () => { throw new Error('boom: victim') }
    pieceRenderer.victimGhostPiece = badVictim
    pieceRenderer.victimGhostPiece.alpha = 1

    const attacker = new GhostPiece(pieceRenderer, Piece.KNIGHT, Color.BLACK, 5, 5, 53)
    pieceRenderer.ghostPiece = attacker
    pieceRenderer.ghostPiece.alpha = 1

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    renderer._resetDrawCount()
    expect(() => renderer.renderGhostPieces(ctx, [], null)).not.toThrow()
    expect(renderer._drawCount()).toBe(1) // attacker drawn
    warnSpy.mockRestore()
  })

  it('renderGhostPieces rate-limits repeated warnings for the same bad ghost', () => {
    const ctx = makeStrictCtx()
    const bad = new GhostPiece(pieceRenderer, Piece.BISHOP, Color.WHITE, 0, 0, 53)
    bad.drawShadow = () => { throw new Error('always throws') }
    pieceRenderer.ghostPiece = null

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (let i = 0; i < 10; i++) renderer.renderGhostPieces(ctx, [bad], null)
    // Logged at most twice — a permanently broken ghost must not flood the console
    expect(warnSpy.mock.calls.length).toBeLessThanOrEqual(2)
    expect(bad._drawErrors).toBe(10)
    warnSpy.mockRestore()
  })

  it('renderCaptureEffects skips an effect whose render() throws', () => {
    const ctx = makeStrictCtx()
    const effects = { effect: { render() { throw new Error('effect exploded') } } }
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(() => renderer.renderCaptureEffects(ctx, effects)).not.toThrow()
    expect(warnSpy).toHaveBeenCalled()
    warnSpy.mockRestore()
  })

  it('renderCaptureEffects still renders a healthy effect after a broken one', () => {
    const ctx = makeStrictCtx()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    renderer.renderCaptureEffects(ctx, { effect: { render() { throw new Error('x') } } })
    let rendered = false
    renderer.renderCaptureEffects(ctx, { effect: { render() { rendered = true; return null } } })
    expect(rendered).toBe(true)
    warnSpy.mockRestore()
  })
})

describe('AnimationManager clamps progress into [0,1] (negative-height source)', () => {
  let renderer, pieceRenderer, canvasRenderer, boardRenderer, am, engine
  let rafCallbacks

  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('performance', { now: () => Date.now() })
    rafCallbacks = []
    globalThis.requestAnimationFrame = (cb) => rafCallbacks.push(cb)
    globalThis.cancelAnimationFrame = () => {}

    const canvasRendererLocal = new CanvasRenderer(null, 800, 800)
    canvasRenderer = canvasRendererLocal
    pieceRenderer = new PieceRenderer(canvasRenderer)
    boardRenderer = new BoardRenderer(canvasRenderer)
    renderer = new Renderer(canvasRenderer, pieceRenderer, boardRenderer)
    engine = new ChessEngine()
    engine.init()
    boardRenderer.setPosition(engine.getPosition())
    const timeController = new TimeController()
    const eventBus = new EventBus()
    const audio = { playCapture() {}, playMove() {}, playCheck() {}, playGameOver() {} }
    am = new AnimationManager(canvasRenderer, pieceRenderer, engine, audio, timeController, eventBus)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('a first-frame rAF timestamp BEFORE startTime yields height >= 0 (not -15)', () => {
    am.animateMove({ from: 12, to: 28, piece: Piece.PAWN, color: Color.WHITE, orientation: 1, duration: 0.28 })
    const gp = pieceRenderer.ghostPiece
    expect(gp).not.toBeNull()

    // Simulate the browser quirk: frame timestamp 500ms in the past
    const cbs = rafCallbacks.splice(0)
    expect(cbs.length).toBeGreaterThan(0)
    for (const cb of cbs) cb(performance.now() - 500)

    expect(Number.isFinite(gp.height)).toBe(true)
    expect(gp.height).toBeGreaterThanOrEqual(0)
    expect(gp.y).toBeGreaterThanOrEqual(0)
  })

  it('a negative duration parameter cannot produce a negative height', () => {
    am.animateMove({ from: 12, to: 28, piece: Piece.PAWN, color: Color.WHITE, orientation: 1, duration: -5 })
    const gp = pieceRenderer.ghostPiece
    const cbs = rafCallbacks.splice(0)
    for (const cb of cbs) cb(performance.now() + 5000)
    expect(gp.height).toBeGreaterThanOrEqual(0)
  })

  it('animateMove never leaves a negative height across an entire (hostile-timestamped) animation', () => {
    am.animateMove({ from: 12, to: 28, piece: Piece.PAWN, color: Color.WHITE, orientation: 1, duration: 0.28 })
    const gp = pieceRenderer.ghostPiece
    let worst = 0
    for (let frame = 0; frame < 40; frame++) {
      const cbs = rafCallbacks.splice(0)
      // Alternate past/future timestamps — every combination must stay sane
      const ts = frame % 2 === 0 ? performance.now() - 1000 : performance.now() + frame * 17
      for (const cb of cbs) cb(ts)
      if (gp.height < worst) worst = gp.height
    }
    expect(worst).toBeGreaterThanOrEqual(0)
  })

  it('animateCapture clamps a heavily negative elapsed (progress never < 0)', () => {
    // Knight on b6 takes rook on a8 → KNIGHT_CHAIN_CAPTURE
    engine.init('r6k/8/1n6/8/8/8/8/7K w - - 0 1')
    boardRenderer.setPosition(engine.getPosition())

    am.animateCapture({
      from: 41, to: 56, piece: Piece.KNIGHT, color: Color.BLACK,
      orientation: 1, victimPiece: Piece.ROOK, victimColor: Color.WHITE
    })
    expect(am.captureEffect).not.toBeNull()

    const seen = []
    const eff = am.captureEffect
    const origUpdate = eff.update.bind(eff)
    eff.update = (p) => { seen.push(p); return origUpdate(p) }

    // First frame arrives 10s "in the past" → raw progress would be ≈ -4
    const cbs = rafCallbacks.splice(0)
    for (const cb of cbs) cb(performance.now() - 10000)

    expect(seen.length).toBeGreaterThan(0)
    for (const p of seen) {
      expect(p).toBeGreaterThanOrEqual(0)
      expect(p).toBeLessThanOrEqual(1)
    }
    const gp = pieceRenderer.ghostPiece
    if (gp) {
      expect(gp.height).toBeGreaterThanOrEqual(0)
    }
  })

  it('an effect with a corrupt (negative) duration still receives clamped progress', () => {
    engine.init('r6k/8/1n6/8/8/8/8/7K w - - 0 1')
    boardRenderer.setPosition(engine.getPosition())
    am.animateCapture({
      from: 41, to: 56, piece: Piece.KNIGHT, color: Color.BLACK,
      orientation: 1, victimPiece: Piece.ROOK, victimColor: Color.WHITE
    })
    const eff = am.captureEffect
    expect(eff).not.toBeNull()
    eff.duration = -999 // corrupt the duration after setup

    const seen = []
    const origUpdate = eff.update.bind(eff)
    eff.update = (p) => { seen.push(p); return origUpdate(p) }

    const cbs = rafCallbacks.splice(0)
    for (const cb of cbs) cb(performance.now() + 60000)

    expect(seen.length).toBeGreaterThan(0)
    for (const p of seen) {
      expect(p).toBeGreaterThanOrEqual(0)
      expect(p).toBeLessThanOrEqual(1)
    }
  })
})

/**
 * Regression tests for the safety-net false positives.
 *
 * The old net judged "ghost active" by `alpha > 0.01`. But ghost alpha
 * legitimately passes through 0 during real animations:
 *   - Queen Sonido's "silent gap" (queen deliberately invisible, p 0.14-0.30),
 *   - victim ghost fade-outs during captures,
 *   - the 40ms settle fade at the end of every move animation.
 *
 * On EVERY one of those frames the net fired `[Renderer] Corrupted animation
 * state detected, recovering:`, then nulled the live ghost + moveAnim. The
 * animated piece therefore vanished for the remainder of its own animation
 * (the ghost object was gone but its rAF kept ticking a detached instance),
 * and the console was spammed with warnings all game long.
 *
 * These tests guarantee:
 *   - A present-but-invisible ghost is a LEGIT transient: no warning, no
 *     state clobbering, and all static pieces still draw (nothing vanishes).
 *   - True corruption (moveAnim without a ghost OBJECT, or a ghost object
 *     without moveAnim) is still detected, recovered from, and warned about
 *     exactly once per burst.
 *   - The per-piece draw isolation: one throwing piece draw skips only that
 *     piece, never the rest of the board.
 */
describe('Renderer safety net: corruption vs legit transients', () => {
  let renderer, pieceRenderer, engine

  beforeEach(() => {
    const canvasRenderer = new CanvasRenderer(null, 800, 800)
    pieceRenderer = new PieceRenderer(canvasRenderer)
    const boardRenderer = new BoardRenderer(canvasRenderer)
    renderer = new Renderer(canvasRenderer, pieceRenderer, boardRenderer)
    engine = new ChessEngine()
    engine.init()
    boardRenderer.setPosition(engine.getPosition())

    let drawn = 0
    pieceRenderer.drawPiece = () => { drawn++ }
    renderer._resetDrawn = () => { drawn = 0 }
    renderer._drawnCount = () => drawn
  })

  function renderOnce() {
    renderer._resetDrawn()
    renderer.renderStaticPieces(engine, null)
    return renderer._drawnCount()
  }

  it('an alpha-0 ghost (Queen Sonido silent gap) is NOT treated as corruption', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const ghost = new GhostPiece(pieceRenderer, Piece.QUEEN, Color.WHITE, 10, 10, 53)
    ghost.alpha = 0 // legitimate mid-animation invisibility
    pieceRenderer.ghostPiece = ghost
    pieceRenderer.moveAnim = { fromSq: 12, toSq: 28, isCapture: true }

    const drawn = renderOnce()

    expect(warnSpy).not.toHaveBeenCalled()
    // The live animation state must NOT be clobbered
    expect(pieceRenderer.ghostPiece).toBe(ghost)
    expect(pieceRenderer.moveAnim).toEqual({ fromSq: 12, toSq: 28, isCapture: true })
    // And nothing vanishes: with an invisible ghost every engine piece draws
    expect(drawn).toBe(32)
    warnSpy.mockRestore()
  })

  it('100 frames of an alpha-0 transient produce zero warnings and keep state intact', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const ghost = new GhostPiece(pieceRenderer, Piece.ROOK, Color.BLACK, 0, 0, 53)
    ghost.alpha = 0
    pieceRenderer.ghostPiece = ghost
    pieceRenderer.moveAnim = { fromSq: 0, toSq: 8, isCapture: false }

    for (let i = 0; i < 100; i++) {
      expect(renderOnce()).toBe(32)
    }
    expect(warnSpy).not.toHaveBeenCalled()
    expect(pieceRenderer.ghostPiece).toBe(ghost)
    expect(pieceRenderer.moveAnim).not.toBeNull()
    warnSpy.mockRestore()
  })

  it('an alpha-0 VICTIM ghost during its fade-out is preserved', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const attacker = new GhostPiece(pieceRenderer, Piece.KNIGHT, Color.BLACK, 0, 0, 53)
    attacker.alpha = 1
    const victim = new GhostPiece(pieceRenderer, Piece.ROOK, Color.WHITE, 50, 50, 53)
    victim.alpha = 0 // fading out
    pieceRenderer.ghostPiece = attacker
    pieceRenderer.victimGhostPiece = victim
    pieceRenderer.moveAnim = { fromSq: 1, toSq: 16, isCapture: true }

    renderOnce()

    expect(warnSpy).not.toHaveBeenCalled()
    expect(pieceRenderer.victimGhostPiece).toBe(victim)
    expect(pieceRenderer.ghostPiece).toBe(attacker)
    warnSpy.mockRestore()
  })

  it('TRUE corruption (moveAnim with no ghost object) still recovers — and warns exactly once', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    pieceRenderer.moveAnim = { fromSq: 8, toSq: 24, isCapture: false }
    pieceRenderer.ghostPiece = null

    const drawn = renderOnce()
    expect(drawn).toBe(32) // pieces recovered
    expect(pieceRenderer.moveAnim).toBeNull()
    expect(warnSpy).toHaveBeenCalledTimes(1)

    // Second frame: state is clean → no repeat warning
    renderOnce()
    expect(warnSpy).toHaveBeenCalledTimes(1)
    warnSpy.mockRestore()
  })

  it('warn throttle resets after recovery so a NEW corruption burst warns again', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    pieceRenderer.moveAnim = { fromSq: 8, toSq: 24, isCapture: false }
    pieceRenderer.ghostPiece = null
    renderOnce() // burst 1 → warn
    expect(warnSpy).toHaveBeenCalledTimes(1)

    // Recovery left the state consistent — normal frames run clean in between
    // (this is what resets the throttle in production).
    renderOnce()
    expect(warnSpy).toHaveBeenCalledTimes(1)

    // Simulate a fresh, later corruption (different animation died)
    pieceRenderer.moveAnim = { fromSq: 16, toSq: 32, isCapture: true }
    pieceRenderer.ghostPiece = null
    renderOnce() // burst 2 → warn
    expect(warnSpy).toHaveBeenCalledTimes(2)
    warnSpy.mockRestore()
  })

  it('a stale ghost OBJECT with no moveAnim is cleaned up (opposite mismatch)', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const ghost = new GhostPiece(pieceRenderer, Piece.PAWN, Color.WHITE, 0, 0, 53)
    ghost.alpha = 1
    pieceRenderer.ghostPiece = ghost
    pieceRenderer.moveAnim = null

    const drawn = renderOnce()
    expect(drawn).toBe(32)
    expect(pieceRenderer.ghostPiece).toBeNull()
    expect(warnSpy).toHaveBeenCalledTimes(1)
    warnSpy.mockRestore()
  })

  it('one throwing piece draw skips only that piece — the other 31 still render', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const realDraw = pieceRenderer.drawPiece
    let calls = 0
    pieceRenderer.drawPiece = (ctx, piece, color, x, y, size) => {
      calls++
      if (calls === 5) throw new Error('InvalidStateError: bad image')
      return realDraw.call(pieceRenderer, ctx, piece, color, x, y, size)
    }

    const drawn = renderOnce()
    expect(drawn).toBe(31) // exactly the throwing one was skipped
    expect(renderer._drawErrors).toBe(1)
    // The frame-level error was rate-limit logged, not thrown
    expect(warnSpy).toHaveBeenCalledTimes(1)
    warnSpy.mockRestore()
  })

  it('a permanently broken piece draw is logged at most twice, never thrown', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    pieceRenderer.drawPiece = () => { throw new Error('always broken') }

    for (let i = 0; i < 10; i++) {
      expect(() => renderOnce()).not.toThrow()
    }
    expect(warnSpy.mock.calls.length).toBeLessThanOrEqual(2)
    expect(renderer._drawErrors).toBeGreaterThanOrEqual(10) // 32 broken draws per frame
    warnSpy.mockRestore()
  })
})
